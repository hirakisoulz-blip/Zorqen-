import { createWorkersAI } from "workers-ai-provider";
import {
  callable,
  getAgentByName,
  routeAgentRequest,
  type Schedule
} from "agents";
import { getSchedulePrompt, scheduleSchema } from "agents/schedule";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  type UIMessage,
  tool
} from "ai";
import { z } from "zod";
import { routeRequest, type RouteDeps } from "./routes";
import {
  agentNameForUser,
  clerkUserIdFromAgentName,
  isVerifiedClerkUserId
} from "./auth";
import { DiscoveryRegistry, type DiscoveredTool } from "./discovery";
import {
  ComposioSetupError,
  allowlistFromEnv,
  createComposioClient,
  describeComposioError,
  resolveActiveAccount,
  type ComposioSessionStore
} from "./composio";
import { executeDiscoveredActionPlan } from "./execution-core/session-adapter";
import {
  automationStatusFromPlan,
  claimWorkflowExecution,
  validateScheduledActions,
  validateScheduledWorkflow
} from "./automation-workflow";
import {
  createScheduleGrant,
  scheduleRequestFingerprint,
  verifyScheduleGrantForRequest,
  type ScheduleGrantEnvelope,
  type ScheduleWhenInput
} from "./schedule-grants";
import {
  DISCOVERY_SYSTEM_PROMPT,
  createDiscoveryTools,
  isDiscoveryConfigured
} from "./discovery-tools";
import { ExecutionLimiter } from "./execution";
import {
  parseFutureScheduleDate,
  toAutomationView,
  type AutomationView
} from "./automations";
import {
  type PendingApprovalRecord,
  createExecutionTools,
  executionSystemPrompt,
  isExecutionConfigured,
  usableToolApprovalSecret
} from "./execution-tools";
import {
  type ComposioContinuationStore,
  type ComposioInputContinuation
} from "./execution-continuations";
import { CHAT_MODEL_ID, CHAT_MODEL_OPTIONS } from "./model-config";

interface AutomationHistoryRecord {
  id: string;
  schedule_id: string;
  description: string;
  status:
    | "scheduled"
    | "triggered"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "skipped"
    | "input_required"
    | "approval_required"
    | "partially_completed";
  executed_at: number;
  kind?: "automation" | "execution";
  app?: string;
  approval_status?: string;
}

interface ExecutionHistoryRecord {
  id: string;
  conversation_id: string | null;
  description: string;
  app: string;
  action: string;
  account_ref: string;
  status: string;
  approval_status: string;
  result_summary: string;
  failure_reason: string;
  created_at: number;
}

interface AccountAgentRpc {
  listAutomations(): Promise<AutomationView[]>;
  cancelAutomation(scheduleId: string): Promise<boolean>;
  listAutomationHistory(): Promise<AutomationHistoryRecord[]>;
  recordExecution(record: {
    conversationId?: string;
    toolSlug: string;
    status: string;
    approvalStatus: string;
    failureCode?: string;
    accountRef?: string;
  }): Promise<boolean>;
  scheduleReminder(
    input: string | number,
    description: string
  ): Promise<boolean>;
  receiveVerifiedAppWorkflow(envelope: ScheduleGrantEnvelope): Promise<boolean>;
}

export class ChatAgent extends AIChatAgent<
  Env,
  unknown,
  { userId?: string; conversationId?: string }
> {
  maxPersistedMessages = 100;
  chatRecovery = true;
  // Wait for MCP connections to be re-established after hibernation before
  // processing a message, so MCP tools aren't intermittently missing.
  waitForMcpConnections = true;

  // Read-only discovery memory for this agent's own user. One agent instance
  // belongs to one verified Clerk user, so entries never cross users.
  #discovery: DiscoveryRegistry | null = null;
  #discoveryUserId: string | null = null;

  // Best-effort limit on app actions. It lives in memory with this agent and
  // resets after hibernation, so it is not a security boundary.
  #executionLimiter = new ExecutionLimiter();
  #composioSessionLocks = new Map<string, Promise<void>>();
  #composioContinuationLocks = new Map<string, Promise<void>>();
  #composioApprovalLocks = new Map<string, Promise<void>>();

  #ownerUserId: string | null = null;
  #conversationId: string | null = null;

  async onStart(props?: { userId?: string; conversationId?: string }) {
    const namedUserId = clerkUserIdFromAgentName(this.name);
    const storedUserId = await this.ctx.storage.get<string>(
      "zorqen:owner-user-id"
    );
    const candidateUserId = namedUserId ?? props?.userId ?? storedUserId;
    if (!candidateUserId || !isVerifiedClerkUserId(candidateUserId)) {
      throw new Error("Conversation owner is not authenticated.");
    }
    if (storedUserId && storedUserId !== candidateUserId) {
      throw new Error("Conversation owner cannot be changed.");
    }
    this.#ownerUserId = candidateUserId;
    if (!storedUserId) {
      await this.ctx.storage.put("zorqen:owner-user-id", candidateUserId);
    }
    const storedConversationId = await this.ctx.storage.get<string>(
      "zorqen:conversation-id"
    );
    const candidateConversationId =
      props?.conversationId ?? storedConversationId;
    if (
      candidateConversationId &&
      /^[0-9a-f-]{36}$/i.test(candidateConversationId)
    ) {
      this.#conversationId = candidateConversationId;
      if (!storedConversationId) {
        await this.ctx.storage.put(
          "zorqen:conversation-id",
          candidateConversationId
        );
      }
    }
    this.sql`CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      physical_name TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      legacy_migrated INTEGER NOT NULL DEFAULT 1
    )`;
    // Keep a bounded, per-account record of scheduled reminder triggers.
    this.sql`CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('triggered', 'failed')),
      executed_at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS automation_workflows (
      schedule_id TEXT PRIMARY KEY,
      plan_json TEXT NOT NULL,
      approved_write INTEGER NOT NULL,
      one_time INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER
    )`;
    // Server-only schedule approvals and workflows. Each approval nonce is
    // single-use and is consumed before the schedule is created.
    this.sql`CREATE TABLE IF NOT EXISTS schedule_approvals (
      nonce TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      approved_write INTEGER NOT NULL,
      one_time INTEGER NOT NULL,
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS scheduled_workflows (
      schedule_id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      when_json TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      approved_write INTEGER NOT NULL,
      one_time INTEGER NOT NULL,
      approval_fingerprint TEXT NOT NULL,
      approval_nonce TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      consumed_at INTEGER
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS automation_run_history (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'triggered', 'running', 'completed', 'partially_completed', 'failed', 'cancelled', 'skipped')),
      executed_at INTEGER NOT NULL,
      failure_reason TEXT NOT NULL DEFAULT ''
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS execution_history (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      description TEXT NOT NULL,
      app TEXT NOT NULL,
      action TEXT NOT NULL,
      account_ref TEXT NOT NULL,
      status TEXT NOT NULL,
      approval_status TEXT NOT NULL,
      result_summary TEXT NOT NULL,
      failure_reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;

    // Configure OAuth popup behavior for MCP servers that require authentication
    this.mcp.configureOAuthCallback({
      customHandler: (result) => {
        if (result.authSuccess) {
          return new Response("<script>window.close();</script>", {
            headers: { "content-type": "text/html" },
            status: 200
          });
        }
        return new Response(
          `Authentication Failed: ${result.authError || "Unknown error"}`,
          { headers: { "content-type": "text/plain" }, status: 400 }
        );
      }
    });
  }

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  @callable()
  async scheduleReminder(
    input: string | number,
    description: string
  ): Promise<boolean> {
    if (!this.#isAccountAgent() || !this.#accountUserId()) {
      throw new Error("Not authenticated");
    }
    if (
      (typeof input !== "string" && typeof input !== "number") ||
      (typeof input === "number" && (!Number.isFinite(input) || input <= 0)) ||
      (typeof input === "string" && (!input.trim() || input.length > 100))
    ) {
      throw new Error("Invalid reminder schedule");
    }
    if (typeof description !== "string") {
      throw new Error("A reminder description is required.");
    }
    const safeDescription = description.trim().slice(0, 500);
    if (!safeDescription)
      throw new Error("A reminder description is required.");
    const parsedDate =
      typeof input === "string" ? parseFutureScheduleDate(input) : null;
    await this.schedule(parsedDate ?? input, "executeTask", safeDescription);
    return true;
  }

  /**
   * Server-only scheduling boundary.
   *
   * This method is intentionally not @callable. Only the conversation server
   * tool can reach it, and only with a signed, short-lived, user-bound grant
   * that it verifies before storing or scheduling anything.
   */
  async receiveVerifiedAppWorkflow(
    envelope: ScheduleGrantEnvelope
  ): Promise<boolean> {
    if (!this.#isAccountAgent()) {
      return (await this.#accountAgent()).receiveVerifiedAppWorkflow(envelope);
    }
    const userId = this.#accountUserId();
    if (!userId) throw new Error("Not authenticated");
    const secret = this.env.CHAT_SESSION_SECRET;
    if (typeof secret !== "string" || !secret) {
      throw new ComposioSetupError(
        "approval_required",
        "The scheduled workflow approval could not be verified. Nothing was scheduled."
      );
    }
    if (
      !envelope ||
      typeof envelope !== "object" ||
      typeof envelope.token !== "string" ||
      typeof envelope.description !== "string" ||
      typeof envelope.approvedWrite !== "boolean" ||
      !Array.isArray(envelope.actions)
    ) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "The workflow is not valid. Nothing was scheduled."
      );
    }
    const grant = await verifyScheduleGrantForRequest(
      envelope.token,
      secret,
      userId,
      {
        description: envelope.description,
        when: envelope.when,
        actions: envelope.actions,
        approvedWrite: envelope.approvedWrite
      }
    );
    if (!grant) {
      throw new ComposioSetupError(
        "approval_required",
        "The scheduled workflow approval could not be verified. Nothing was scheduled."
      );
    }
    const now = Date.now();
    // Atomically consume the single-use approval nonce before any scheduling
    // attempt. A later validation or scheduling failure cannot make it reusable.
    const existing = Array.from(
      this.sql<{ nonce: string }>`SELECT nonce FROM schedule_approvals
        WHERE nonce = ${grant.nonce}
        LIMIT 1`
    );
    if (existing.length > 0) {
      throw new ComposioSetupError(
        "approval_required",
        "This workflow approval was already used. Nothing was scheduled."
      );
    }
    try {
      this.sql`INSERT INTO schedule_approvals
        (nonce, user_id, fingerprint, approved_write, one_time, issued_at, expires_at, consumed_at)
        VALUES (${grant.nonce}, ${userId}, ${grant.fingerprint}, ${grant.approvedWrite ? 1 : 0}, 0, ${now}, ${grant.expiresAt}, ${now})`;
    } catch {
      throw new ComposioSetupError(
        "approval_required",
        "This workflow approval was already used. Nothing was scheduled."
      );
    }
    let client;
    try {
      client = createComposioClient(this.env);
    } catch {
      throw new ComposioSetupError(
        "execution_failed",
        "Could not check the app connection. Nothing was scheduled."
      );
    }
    let validated;
    try {
      validated = await validateScheduledWorkflow({
        description: envelope.description,
        when: envelope.when,
        actions: envelope.actions,
        allowlist: allowlistFromEnv(this.env),
        approvedWrite: grant.approvedWrite,
        resolveAccount: (toolkit, accountRef) =>
          resolveActiveAccount(client, userId, toolkit, accountRef)
      });
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      throw new ComposioSetupError(
        "execution_failed",
        "The workflow could not be checked. Nothing was scheduled."
      );
    }
    if (validated.fingerprint !== grant.fingerprint) {
      throw new ComposioSetupError(
        "approval_required",
        "This workflow approval is modified or does not match the workflow. Nothing was scheduled."
      );
    }
    this.sql`UPDATE schedule_approvals
      SET one_time = ${validated.oneTime ? 1 : 0}
      WHERE nonce = ${grant.nonce}`;
    let scheduleId: string | null = null;
    try {
      const scheduled = await this.schedule(
        validated.scheduleInput,
        "executeTask",
        validated.description
      );
      const id = (scheduled as { id?: unknown }).id;
      if (typeof id !== "string" || !id || id.length > 128) {
        throw new Error("Missing schedule id");
      }
      scheduleId = id;
      this.sql`INSERT INTO scheduled_workflows
        (schedule_id, description, when_json, plan_json, approved_write, one_time, approval_fingerprint, approval_nonce, created_at, consumed_at)
        VALUES (${id}, ${validated.description}, ${JSON.stringify(validated.when)}, ${JSON.stringify(validated.actions)}, ${validated.approvedWrite ? 1 : 0}, ${validated.oneTime ? 1 : 0}, ${validated.fingerprint}, ${grant.nonce}, ${now}, NULL)`;
      this.sql`INSERT INTO automation_run_history
        (id, schedule_id, description, status, executed_at, failure_reason)
        VALUES (${crypto.randomUUID()}, ${id}, ${validated.description}, 'scheduled', ${now}, '')`;
    } catch (error) {
      if (scheduleId) {
        try {
          await this.cancelSchedule(scheduleId);
        } catch {
          // The approval is already consumed; a retry needs a new approval.
        }
        this
          .sql`DELETE FROM scheduled_workflows WHERE schedule_id = ${scheduleId}`;
      }
      if (error instanceof ComposioSetupError) throw error;
      throw new ComposioSetupError(
        "execution_failed",
        "The workflow could not be scheduled. Nothing was run."
      );
    }
    return true;
  }
  /** List only this user's scheduled reminder callbacks. */
  @callable()
  async listAutomations(): Promise<AutomationView[]> {
    if (!this.#isAccountAgent()) {
      return (await this.#accountAgent()).listAutomations();
    }
    if (!this.#accountUserId()) {
      throw new Error("Not authenticated");
    }

    const schedules = await this.listSchedules();
    return schedules
      .map((schedule) => toAutomationView(schedule))
      .filter((schedule): schedule is AutomationView => schedule !== null)
      .sort((a, b) => a.time - b.time);
  }

  /** Cancel only a reminder schedule owned by this user's Agent instance. */
  @callable()
  async cancelAutomation(scheduleId: string): Promise<boolean> {
    if (!this.#isAccountAgent()) {
      return (await this.#accountAgent()).cancelAutomation(scheduleId);
    }
    if (!this.#accountUserId()) {
      throw new Error("Not authenticated");
    }
    if (
      typeof scheduleId !== "string" ||
      scheduleId.length < 1 ||
      scheduleId.length > 128
    ) {
      return false;
    }

    const schedules = await this.listSchedules();
    const ownedReminder = schedules.some(
      (schedule) =>
        schedule.id === scheduleId && schedule.callback === "executeTask"
    );
    if (!ownedReminder) return false;

    const cancelled = await this.cancelSchedule(scheduleId);
    if (cancelled) {
      this
        .sql`DELETE FROM automation_workflows WHERE schedule_id = ${scheduleId}`;
      this
        .sql`DELETE FROM scheduled_workflows WHERE schedule_id = ${scheduleId}`;
    }
    return cancelled;
  }

  /** Return a bounded history from this user's private Durable Object database. */
  @callable()
  async listAutomationHistory(): Promise<AutomationHistoryRecord[]> {
    if (!this.#isAccountAgent()) {
      return (await this.#accountAgent()).listAutomationHistory();
    }
    if (!this.#accountUserId()) {
      throw new Error("Not authenticated");
    }

    const historyRows = this
      .sql<AutomationHistoryRecord>`SELECT id, schedule_id, description, status, executed_at
        FROM automation_run_history
        ORDER BY executed_at DESC
        LIMIT 100`;
    const legacyRows = this
      .sql<AutomationHistoryRecord>`SELECT id, schedule_id, description, status, executed_at
        FROM automation_runs
        ORDER BY executed_at DESC
        LIMIT 100`;
    const executionRows = this
      .sql<ExecutionHistoryRecord>`SELECT id, conversation_id, description, app, action, account_ref, status, approval_status, result_summary, failure_reason, created_at
      FROM execution_history
      ORDER BY created_at DESC
      LIMIT 100`;

    const history: AutomationHistoryRecord[] = [
      ...Array.from(historyRows).map((row) => ({
        ...row,
        kind: "automation" as const
      })),
      ...Array.from(legacyRows).map((row) => ({
        ...row,
        kind: "automation" as const
      })),
      ...Array.from(executionRows).map((row) => {
        const status = row.status;
        const known = [
          "failed",
          "cancelled",
          "input_required",
          "approval_required",
          "partially_completed"
        ].includes(status)
          ? (status as AutomationHistoryRecord["status"])
          : "completed";
        const summary = row.result_summary || row.failure_reason;
        return {
          id: row.id,
          schedule_id: `execution:${row.app}`,
          description: `${row.description}: ${summary || known.replace(/_/g, " ")}`,
          status: known,
          executed_at: row.created_at,
          kind: "execution" as const,
          app: row.app,
          approval_status: row.approval_status
        };
      })
    ]
      .sort((a, b) => b.executed_at - a.executed_at)
      .slice(0, 100);

    // Materialize SQLite cursor rows before returning them over Agent RPC.
    return history;
  }

  /** Record one sanitized app execution for the History panel. */
  @callable()
  async recordExecution(record: {
    conversationId?: string;
    toolSlug: string;
    status: string;
    approvalStatus: string;
    failureCode?: string;
    accountRef?: string;
  }): Promise<boolean> {
    if (!this.#isAccountAgent()) {
      return (await this.#accountAgent()).recordExecution(record);
    }
    if (!this.#accountUserId()) throw new Error("Not authenticated");
    if (!record || typeof record.toolSlug !== "string") return false;
    const slug = record.toolSlug.slice(0, 128);
    const appRaw = slug.split("_")[0] ?? "app";
    const app = appRaw.charAt(0).toUpperCase() + appRaw.slice(1).toLowerCase();
    const allowedStatuses = [
      "approval_required",
      "input_required",
      "completed",
      "failed",
      "cancelled",
      "partially_completed"
    ];
    const status = allowedStatuses.includes(record.status)
      ? record.status
      : "failed";
    const approvalAllowed = ["not_required", "required", "approved"];
    const approvalStatus = approvalAllowed.includes(record.approvalStatus)
      ? record.approvalStatus
      : "not_required";
    const failure =
      typeof record.failureCode === "string"
        ? record.failureCode.slice(0, 64)
        : "";
    const conversationId =
      typeof record.conversationId === "string" &&
      /^[0-9a-f-]{36}$/i.test(record.conversationId)
        ? record.conversationId
        : null;
    const summary =
      status === "completed"
        ? "Completed"
        : status === "input_required"
          ? "Waiting for your answer"
          : status === "approval_required"
            ? "Waiting for approval"
            : status === "cancelled"
              ? "Cancelled"
              : status === "partially_completed"
                ? "Partially completed"
                : "Did not complete";
    const accountRef =
      typeof record.accountRef === "string" &&
      /^acct_[0-9a-f]{16}$/.test(record.accountRef)
        ? record.accountRef
        : approvalStatus === "approved"
          ? "approved account"
          : "connected account";
    const now = Date.now();
    const id = crypto.randomUUID();
    this.sql`INSERT INTO execution_history
      (id, conversation_id, description, app, action, account_ref, status, approval_status, result_summary, failure_reason, created_at)
      VALUES (${id}, ${conversationId}, ${app}, ${app}, ${slug.slice(0, 80)}, ${accountRef}, ${status}, ${approvalStatus}, ${summary}, ${failure}, ${now})`;
    this.sql`DELETE FROM execution_history
      WHERE id NOT IN (
        SELECT id FROM execution_history
        ORDER BY created_at DESC
        LIMIT 500
      )`;
    return true;
  }

  @callable()
  async ensureConversations() {
    if (!this.#isAccountAgent() || !this.#accountUserId()) {
      throw new Error("Not authenticated");
    }
    const existing = this.sql<{
      id: string;
      physical_name: string;
      title: string;
      created_at: number;
      updated_at: number;
      legacy_migrated: number;
    }>`SELECT id, physical_name, title, created_at, updated_at, legacy_migrated
      FROM conversations
      ORDER BY updated_at DESC
      LIMIT 100`;
    let rows = Array.from(existing);
    if (rows.length === 0) {
      rows = [await this.#createConversationRecord("New chat", false)];
    }
    const legacy = rows.find((row) => row.legacy_migrated === 0);
    if (legacy) {
      const userId = this.#accountUserId()!;
      const child = await getAgentByName(
        this.env.ConversationAgent,
        legacy.physical_name,
        { props: { userId, conversationId: legacy.id } }
      );
      await child.importLegacyMessages(this.messages.slice(-100));
      this.sql`UPDATE conversations
        SET legacy_migrated = 1, updated_at = ${Date.now()}
        WHERE id = ${legacy.id}`;
    }
    return this.listConversations();
  }

  @callable()
  async listConversations() {
    if (!this.#isAccountAgent() || !this.#accountUserId()) {
      throw new Error("Not authenticated");
    }
    const rows = this.sql<{
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
    }>`SELECT id, title, created_at, updated_at
      FROM conversations
      ORDER BY updated_at DESC
      LIMIT 100`;
    return Array.from(rows).map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  @callable()
  async createConversation(title = "New chat") {
    if (!this.#isAccountAgent() || !this.#accountUserId()) {
      throw new Error("Not authenticated");
    }
    if (typeof title !== "string" || title.length > 500) {
      throw new Error("Invalid conversation title");
    }
    const row = await this.#createConversationRecord(title, true);
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async #createConversationRecord(title: string, migrated: boolean) {
    const id = crypto.randomUUID();
    const physicalName = crypto.randomUUID();
    const now = Date.now();
    const safeTitle = title.trim().slice(0, 80) || "New chat";
    this.sql`INSERT INTO conversations (
      id, physical_name, title, created_at, updated_at, legacy_migrated
    ) VALUES (
      ${id}, ${physicalName}, ${safeTitle}, ${now}, ${now}, ${migrated ? 1 : 0}
    )`;
    const userId = this.#accountUserId();
    if (!userId) throw new Error("Not authenticated");
    try {
      await getAgentByName(this.env.ConversationAgent, physicalName, {
        props: { userId, conversationId: id }
      });
    } catch (error) {
      this.sql`DELETE FROM conversations WHERE id = ${id}`;
      throw error;
    }
    return {
      id,
      physical_name: physicalName,
      title: safeTitle,
      created_at: now,
      updated_at: now,
      legacy_migrated: migrated ? 1 : 0
    };
  }

  @callable()
  async resolveConversationTarget(id: string) {
    if (!this.#isAccountAgent() || !this.#accountUserId()) return null;
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    const rows = this.sql<{ physical_name: string }>`SELECT physical_name
      FROM conversations
      WHERE id = ${id}
      LIMIT 1`;
    return Array.from(rows)[0]?.physical_name ?? null;
  }

  @callable()
  async setConversationTitleFromMessage(id: string, text: string) {
    if (!this.#isAccountAgent() || !this.#accountUserId()) return false;
    if (
      typeof id !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(id) ||
      typeof text !== "string"
    ) {
      return false;
    }
    const title = text.trim().replace(/\s+/g, " ").slice(0, 64);
    if (!title) return false;
    const current = this.sql<{ title: string }>`SELECT title
      FROM conversations
      WHERE id = ${id}
      LIMIT 1`;
    const row = Array.from(current)[0];
    if (!row) return false;
    const nextTitle = row.title === "New chat" ? title : row.title;
    this.sql`UPDATE conversations
      SET title = ${nextTitle}, updated_at = ${Date.now()}
      WHERE id = ${id}`;
    return true;
  }

  @callable()
  async importLegacyMessages(messages: UIMessage[]) {
    if (
      this.#isAccountAgent() ||
      !this.#accountUserId() ||
      !this.#conversationId
    ) {
      throw new Error("Not a conversation agent");
    }
    const imported = await this.ctx.storage.get<boolean>(
      "zorqen:legacy-imported"
    );
    if (imported) return false;
    if (!Array.isArray(messages) || messages.length > 100) {
      throw new Error("Invalid legacy conversation");
    }
    if (this.messages.length === 0 && messages.length > 0) {
      const safeMessages = messages.filter(
        (message) =>
          message && (message.role === "user" || message.role === "assistant")
      );
      await this.persistMessages(safeMessages);
    }
    await this.ctx.storage.put("zorqen:legacy-imported", true);
    return true;
  }
  /**
   * The verified user and this agent's discovery memory, or null.
   *
   * The user ID comes from this agent's own verified name. It is never read
   * from the browser, the message or a model argument. An invalid name fails
   * closed, and chat keeps working without app tools.
   */
  #accountUserId(): string | null {
    return this.#ownerUserId ?? clerkUserIdFromAgentName(this.name);
  }

  #isAccountAgent(): boolean {
    return clerkUserIdFromAgentName(this.name) !== null;
  }

  async #accountAgent(): Promise<AccountAgentRpc> {
    const userId = this.#accountUserId();
    if (!userId) throw new Error("Not authenticated");
    return getAgentByName(this.env.ChatAgent, agentNameForUser(userId));
  }

  #appUser(): { userId: string; registry: DiscoveryRegistry } | null {
    const userId = this.#accountUserId();
    if (!userId) return null;

    if (!this.#discovery || this.#discoveryUserId !== userId) {
      this.#discovery = new DiscoveryRegistry(userId);
      this.#discoveryUserId = userId;
    }
    return { userId, registry: this.#discovery };
  }

  /** Durable Composio session IDs for this user's Agent instance. */
  #composioSessionStore(): ComposioSessionStore {
    return {
      get: async (key) => this.ctx.storage.get<string>(key),
      put: async (key, sessionId) => {
        await this.ctx.storage.put(key, sessionId);
      },
      delete: async (key) => {
        await this.ctx.storage.delete(key);
      },
      withLock: async <T>(key: string, operation: () => Promise<T>) => {
        const previous = this.#composioSessionLocks.get(key);
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.#composioSessionLocks.set(key, current);
        await previous;
        try {
          return await operation();
        } finally {
          release();
          if (this.#composioSessionLocks.get(key) === current) {
            this.#composioSessionLocks.delete(key);
          }
        }
      }
    };
  }

  /**
   * Durable per-user write-approval proofs, scoped to this user's Agent.
   * The key includes the verified user ID, and the stored record repeats it,
   * so one user or conversation cannot reuse another user's approval.
   */
  #composioApprovalStore() {
    return {
      get: async (key: string) =>
        this.ctx.storage.get<PendingApprovalRecord>(key),
      put: async (key: string, value: PendingApprovalRecord) => {
        await this.ctx.storage.put(key, value);
      },
      delete: async (key: string) => {
        await this.ctx.storage.delete(key);
      },
      withLock: async <T>(key: string, operation: () => Promise<T>) => {
        const previous = this.#composioApprovalLocks.get(key);
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.#composioApprovalLocks.set(key, current);
        await previous;
        try {
          return await operation();
        } finally {
          release();
          if (this.#composioApprovalLocks.get(key) === current) {
            this.#composioApprovalLocks.delete(key);
          }
        }
      }
    };
  }

  /** Private durable input continuations, scoped to this user's Agent. */
  #composioContinuationStore(): ComposioContinuationStore {
    return {
      get: async (key) => this.ctx.storage.get<ComposioInputContinuation>(key),
      put: async (key, value) => {
        await this.ctx.storage.put(key, value);
      },
      delete: async (key) => {
        await this.ctx.storage.delete(key);
      },
      withLock: async <T>(key: string, operation: () => Promise<T>) => {
        const previous = this.#composioContinuationLocks.get(key);
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.#composioContinuationLocks.set(key, current);
        await previous;
        try {
          return await operation();
        } finally {
          release();
          if (this.#composioContinuationLocks.get(key) === current) {
            this.#composioContinuationLocks.delete(key);
          }
        }
      }
    };
  }

  /**
   * The server-only AI SDK approval signing secret, or undefined.
   *
   * The value never leaves the server. It is not logged, not sent to the
   * model and not part of any tool result. It must have at least 32
   * non-whitespace characters. When it is missing, empty, whitespace-only or
   * too short, AI SDK approval signatures cannot be verified. This secret
   * is retained only for unrelated AI SDK tools that explicitly request approval.
   */
  #toolApprovalSecret(): string | undefined {
    return usableToolApprovalSecret(this.env.TOOL_APPROVAL_SECRET);
  }

  /** The discovery tools for this agent's user, or an empty set. */
  #discoveryTools() {
    if (!isDiscoveryConfigured(this.env)) return {};
    const user = this.#appUser();
    if (!user) return {};

    return createDiscoveryTools({
      env: this.env,
      clerkUserId: user.userId,
      registry: user.registry,
      sessionStore: this.#composioSessionStore()
    });
  }

  /**
   * The one policy-approved app execution tool, or an empty set.
   *
   * It shares the discovery registry, so only a tool this user already found
   * can run. The identity is the same server-derived value as discovery. The
   * server policy table decides which apps and actions can run.
   */
  #executionTools() {
    if (!isExecutionConfigured(this.env)) return {};
    const user = this.#appUser();
    if (!user) return {};

    return createExecutionTools({
      env: this.env,
      clerkUserId: user.userId,
      registry: user.registry,
      limiter: this.#executionLimiter,
      sessionStore: this.#composioSessionStore(),
      continuationStore: this.#composioContinuationStore(),
      approvalStore: this.#composioApprovalStore(),
      scheduleWorkflow: async (input) => {
        const userId = this.#accountUserId();
        if (!userId) throw new Error("Not authenticated");
        const secret = this.env.CHAT_SESSION_SECRET;
        if (typeof secret !== "string" || !secret) {
          throw new ComposioSetupError(
            "approval_required",
            "The scheduled workflow approval could not be verified. Nothing was scheduled."
          );
        }
        const grant = await createScheduleGrant(secret, {
          userId,
          description: input.description,
          when: input.when,
          actions: input.actions,
          approvedWrite: input.approvedWrite
        });
        const target = this.#isAccountAgent()
          ? this
          : await this.#accountAgent();
        return target.receiveVerifiedAppWorkflow({
          token: grant.token,
          description: input.description,
          when: input.when,
          actions: input.actions,
          approvedWrite: input.approvedWrite
        });
      },
      onExecution: async (event) => {
        const target = this.#isAccountAgent()
          ? this
          : await this.#accountAgent();
        await target.recordExecution({
          ...(this.#conversationId
            ? { conversationId: this.#conversationId }
            : {}),
          toolSlug: event.toolSlug,
          status: event.status,
          approvalStatus: event.approvalStatus,
          ...(event.failureCode ? { failureCode: event.failureCode } : {}),
          ...(event.accountRef ? { accountRef: event.accountRef } : {})
        });
      }
    });
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const mcpTools = this.mcp.getAITools();
    const workersai = createWorkersAI({ binding: this.env.AI });
    const discoveryTools = this.#discoveryTools();
    const executionTools = this.#executionTools();
    const hasDiscovery = Object.keys(discoveryTools).length > 0;
    const hasExecution = Object.keys(executionTools).length > 0;

    const result = streamText({
      model: workersai(CHAT_MODEL_ID, {
        sessionAffinity: this.sessionAffinity,
        ...CHAT_MODEL_OPTIONS
      }),
      system: `You are a helpful assistant that can understand images. You can check the weather, get the user's timezone, run calculations, and schedule tasks. When users share images, describe what you see and answer questions about them.

${getSchedulePrompt({ date: new Date() })}

If the user asks to schedule a reminder, use the schedule tool. For a local clock time, first use getUserTimezone, then provide an ISO 8601 date-time with the user's explicit UTC offset. Never pass an ambiguous date-time without a timezone. Cron expressions run in UTC. Do not silently treat a cron expression as the user's local timezone; only use cron for UTC schedules or when the user has accepted a fixed UTC offset. If the user wants a local recurring clock time, explain this limitation and ask whether a UTC schedule is acceptable.${hasDiscovery ? `\n\n${DISCOVERY_SYSTEM_PROMPT}` : ""}${hasExecution ? `\n\n${executionSystemPrompt(this.env)}` : ""}`,
      // Prune old tool calls and reasoning to save tokens on long conversations
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools: {
        // MCP tools from connected servers
        ...mcpTools,

        // Read-only app discovery. Two narrow wrappers, never a raw meta-tool.
        ...discoveryTools,

        // Policy-approved app execution. One narrow wrapper, no app in it.
        ...executionTools,

        // Server-side tool: runs automatically on the server
        getWeather: tool({
          description: "Get the current weather for a city",
          inputSchema: z.object({
            city: z.string().describe("City name")
          }),
          execute: async ({ city }) => {
            // Replace with a real weather API in production
            const conditions = ["sunny", "cloudy", "rainy", "snowy"];
            const temp = Math.floor(Math.random() * 30) + 5;
            return {
              city,
              temperature: temp,
              condition:
                conditions[Math.floor(Math.random() * conditions.length)],
              unit: "celsius"
            };
          }
        }),

        // Client-side tool: no execute function — the browser handles it
        getUserTimezone: tool({
          description:
            "Get the user's timezone from their browser. Use this when you need to know the user's local time.",
          inputSchema: z.object({})
        }),

        // Approval tool: requires user confirmation before executing
        calculate: tool({
          description:
            "Perform a math calculation with two numbers. Requires user approval for large numbers.",
          inputSchema: z.object({
            a: z.number().describe("First number"),
            b: z.number().describe("Second number"),
            operator: z
              .enum(["+", "-", "*", "/", "%"])
              .describe("Arithmetic operator")
          }),
          needsApproval: async ({ a, b }) =>
            Math.abs(a) > 1000 || Math.abs(b) > 1000,
          execute: async ({ a, b, operator }) => {
            const ops: Record<string, (x: number, y: number) => number> = {
              "+": (x, y) => x + y,
              "-": (x, y) => x - y,
              "*": (x, y) => x * y,
              "/": (x, y) => x / y,
              "%": (x, y) => x % y
            };
            if (operator === "/" && b === 0) {
              return { error: "Division by zero" };
            }
            return {
              expression: `${a} ${operator} ${b}`,
              result: ops[operator](a, b)
            };
          }
        }),

        scheduleTask: tool({
          description:
            "Schedule a task to be executed at a later time. Use this when the user asks to be reminded or wants something done later.",
          inputSchema: scheduleSchema,
          execute: async ({ when, description }) => {
            if (when.type === "no-schedule") {
              return "Not a valid schedule input";
            }
            const safeDescription = description.trim().slice(0, 500);
            if (!safeDescription)
              return "Please provide a reminder description.";

            let input: Date | number | string;
            if (when.type === "scheduled") {
              const date = parseFutureScheduleDate(when.date);
              if (!date) {
                return "Please provide a future date and time with an explicit timezone.";
              }
              input = date;
            } else if (when.type === "delayed") {
              if (
                !Number.isFinite(when.delayInSeconds) ||
                when.delayInSeconds <= 0
              ) {
                return "Please provide a positive reminder delay.";
              }
              input = when.delayInSeconds;
            } else {
              const cron = when.cron.trim();
              if (!cron || cron.length > 100)
                return "Please provide a valid recurring schedule.";
              input = cron;
            }

            try {
              // Explicit user requests may intentionally create identical
              // one-time reminders, so do not deduplicate delayed/date schedules.
              // Cron schedules retain the SDK's default idempotency behavior.
              const scheduler = this.#isAccountAgent()
                ? this
                : await this.#accountAgent();
              await scheduler.scheduleReminder(
                input instanceof Date ? input.toISOString() : input,
                safeDescription
              );
              return `Reminder scheduled: "${safeDescription}" (${when.type})`;
            } catch (error) {
              return `Error scheduling task: ${error}`;
            }
          }
        }),

        getScheduledTasks: tool({
          description: "List all tasks that have been scheduled",
          inputSchema: z.object({}),
          execute: async () => {
            const tasks = await this.listAutomations();
            return tasks.length > 0 ? tasks : "No scheduled tasks found.";
          }
        }),

        cancelScheduledTask: tool({
          description: "Cancel a scheduled task by its ID",
          inputSchema: z.object({
            taskId: z.string().describe("The ID of the task to cancel")
          }),
          execute: async ({ taskId }) => {
            try {
              const cancelled = await this.cancelAutomation(taskId);
              return cancelled
                ? `Task ${taskId} cancelled.`
                : `Task ${taskId} was not found.`;
            } catch (error) {
              return `Error cancelling task: ${error}`;
            }
          }
        })
      },
      // Sign and verify only AI SDK tools that explicitly request approval
      // through `needsApproval` (currently the sample calculator). The
      // Composio app-action tool does not define `needsApproval`, so this
      // setting does not gate app reads or permitted writes.
      experimental_toolApprovalSecret: this.#toolApprovalSecret(),
      stopWhen: stepCountIs(20),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  async executeTask(description: string, task: Schedule<string>) {
    const executedAt = Date.now();
    const safeDescription =
      typeof description === "string" ? description.slice(0, 500) : "";

    // A scheduled app workflow runs through the same secure execution engine
    // as chat. A one-time write is claimed before any provider call, so a
    // duplicate trigger cannot perform the same side effect twice. Its final
    // History status always reflects the actual action outcomes.
    const workflowRow = Array.from(
      this.sql<{
        description: string;
        when_json: string;
        plan_json: string;
        approved_write: number;
        one_time: number;
        consumed_at: number | null;
        approval_fingerprint: string;
        approval_nonce: string;
      }>`SELECT description, when_json, plan_json, approved_write, one_time, consumed_at, approval_fingerprint, approval_nonce
        FROM scheduled_workflows
        WHERE schedule_id = ${task.id}
        LIMIT 1`
    )[0];
    if (!workflowRow) {
      const runId = crypto.randomUUID();
      this.#insertAutomationRun(
        runId,
        task.id,
        safeDescription,
        "triggered",
        executedAt,
        ""
      );
      this.#pruneAutomationHistory();
      this.broadcast(
        JSON.stringify({
          type: "scheduled-task",
          description: safeDescription,
          timestamp: new Date(executedAt).toISOString()
        })
      );
      return;
    }

    const workflowDescription = workflowRow.description.slice(0, 500);
    const oneTime = workflowRow.one_time === 1;
    const approved = workflowRow.approved_write === 1;
    const claim = claimWorkflowExecution(
      {
        consumed_at: workflowRow.consumed_at,
        one_time: oneTime,
        approved_write: approved
      },
      executedAt,
      (at) => {
        this.sql`UPDATE scheduled_workflows
          SET consumed_at = ${at}
          WHERE schedule_id = ${task.id} AND consumed_at IS NULL`;
        return (
          Array.from(
            this.sql<{ consumed_at: number | null }>`SELECT consumed_at
              FROM scheduled_workflows
              WHERE schedule_id = ${task.id}
              LIMIT 1`
          )[0]?.consumed_at ?? null
        );
      }
    );
    if (claim === "duplicate") {
      this.#insertAutomationRun(
        crypto.randomUUID(),
        task.id,
        workflowDescription,
        "skipped",
        executedAt,
        "duplicate_trigger"
      );
      this.#pruneAutomationHistory();
      return;
    }

    const runId = crypto.randomUUID();
    this.#insertAutomationRun(
      runId,
      task.id,
      workflowDescription,
      "triggered",
      executedAt,
      ""
    );
    this.sql`UPDATE automation_run_history
      SET status = 'running'
      WHERE id = ${runId}`;
    let outcome: { status: string; failureCode: string };
    try {
      outcome = await this.#runScheduledWorkflow(workflowRow);
    } catch (error) {
      outcome = {
        status: "failed",
        failureCode: describeComposioError(error).code
      };
    }
    const finalStatus = [
      "completed",
      "partially_completed",
      "failed",
      "cancelled",
      "skipped"
    ].includes(outcome.status)
      ? outcome.status
      : "failed";
    this.sql`UPDATE automation_run_history
      SET status = ${finalStatus}, failure_reason = ${outcome.failureCode.slice(0, 64)}
      WHERE id = ${runId}`;
    this.#pruneAutomationHistory();
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description: workflowDescription || safeDescription,
        status: finalStatus,
        timestamp: new Date(executedAt).toISOString()
      })
    );
  }

  #insertAutomationRun(
    id: string,
    scheduleId: string,
    description: string,
    status:
      | "scheduled"
      | "triggered"
      | "running"
      | "completed"
      | "partially_completed"
      | "failed"
      | "cancelled"
      | "skipped",
    executedAt: number,
    failureReason: string
  ) {
    this.sql`INSERT INTO automation_run_history
      (id, schedule_id, description, status, executed_at, failure_reason)
      VALUES (${id}, ${scheduleId}, ${description.slice(0, 500)}, ${status}, ${executedAt}, ${failureReason.slice(0, 64)})`;
  }

  #pruneAutomationHistory() {
    this.sql`DELETE FROM automation_run_history
      WHERE id NOT IN (
        SELECT id FROM automation_run_history
        ORDER BY executed_at DESC
        LIMIT 500
      )`;
  }

  /** Revalidate one stored workflow at trigger time and run it safely. */
  async #runScheduledWorkflow(row: {
    description: string;
    when_json: string;
    plan_json: string;
    approved_write: number;
    one_time: number;
    approval_fingerprint: string;
    approval_nonce: string;
  }): Promise<{ status: string; failureCode: string }> {
    const userId = this.#accountUserId();
    if (!userId || !this.#isAccountAgent()) {
      return { status: "failed", failureCode: "not_authenticated" };
    }
    const approved = row.approved_write === 1;
    const approvalStatus = approved ? "approved" : "not_required";
    let parsedActions: unknown = null;
    let firstSlug = "workflow";
    let firstAccountRef: string | undefined;
    try {
      const parsed: unknown = JSON.parse(row.plan_json);
      if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === "object") {
        const first = parsed[0] as Record<string, unknown>;
        if (
          typeof first.toolSlug === "string" &&
          /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(first.toolSlug)
        ) {
          firstSlug = first.toolSlug;
        }
        if (
          typeof first.accountRef === "string" &&
          /^acct_[0-9a-f]{16}$/.test(first.accountRef)
        ) {
          firstAccountRef = first.accountRef;
        }
      }
      parsedActions = parsed;
    } catch {
      parsedActions = null;
    }
    const failWorkflow = async (code: string) => {
      await this.recordExecution({
        toolSlug: firstSlug,
        status: "failed",
        approvalStatus,
        failureCode: code,
        ...(firstAccountRef ? { accountRef: firstAccountRef } : {})
      });
      return { status: "failed", failureCode: code };
    };

    let when: unknown;
    try {
      when = JSON.parse(row.when_json);
    } catch {
      return failWorkflow("invalid_workflow");
    }
    if (
      !when ||
      typeof when !== "object" ||
      Array.isArray(when) ||
      !["scheduled", "delayed", "cron"].includes(
        (when as { type?: unknown }).type as string
      )
    ) {
      return failWorkflow("invalid_workflow");
    }
    const approval = Array.from(
      this.sql<{ nonce: string }>`SELECT nonce FROM schedule_approvals
        WHERE nonce = ${row.approval_nonce}
          AND user_id = ${userId}
          AND fingerprint = ${row.approval_fingerprint}
          AND consumed_at IS NOT NULL
        LIMIT 1`
    )[0];
    if (!approval) return failWorkflow("approval_unverified");

    let client;
    try {
      client = createComposioClient(this.env);
    } catch {
      return failWorkflow("not_connected");
    }
    try {
      const validated = await validateScheduledActions({
        actions: parsedActions,
        allowlist: allowlistFromEnv(this.env),
        approvedWrite: approved,
        oneTime: row.one_time === 1,
        resolveAccount: (toolkit, accountRef) =>
          resolveActiveAccount(client, userId, toolkit, accountRef)
      });
      const fingerprint = scheduleRequestFingerprint({
        description: row.description,
        when: when as ScheduleWhenInput,
        actions: validated.actions
      });
      if (
        fingerprint !== row.approval_fingerprint ||
        validated.anyWrite !== approved
      ) {
        return failWorkflow("approval_unverified");
      }
      const registry = new DiscoveryRegistry(userId);
      const planActions = [];
      for (const record of validated.actions) {
        const tool: DiscoveredTool = {
          slug: record.toolSlug,
          toolkit: record.toolkit,
          description: "",
          inputSchema: record.inputSchema,
          knownPitfalls: [],
          schemaAvailable: true
        };
        registry.setWorkflowSessionId(record.workflowSessionId);
        registry.remember([tool], record.workflowSessionId);
        planActions.push({
          id: record.id,
          toolSlug: record.toolSlug,
          arguments: record.arguments,
          accountRef: record.accountRef,
          dependsOn: record.dependsOn
        });
      }
      const result = await executeDiscoveredActionPlan(
        {
          client,
          clerkUserId: userId,
          env: this.env,
          registry,
          limiter: new ExecutionLimiter()
        },
        planActions,
        { approvedWrite: approved }
      );
      for (const outcome of result.results) {
        const actionStatus =
          outcome.status === "completed"
            ? "completed"
            : outcome.status === "cancelled"
              ? "cancelled"
              : "failed";
        await this.recordExecution({
          toolSlug: outcome.toolSlug,
          status: actionStatus,
          approvalStatus,
          ...(outcome.status === "failed" ||
          outcome.status === "skipped" ||
          outcome.status === "input_required" ||
          outcome.status === "cancelled"
            ? { failureCode: outcome.error ?? outcome.status }
            : {}),
          accountRef: outcome.accountRef
        });
      }
      const historyStatus = automationStatusFromPlan(result.status);
      const firstFailure = result.results.find(
        (item) => item.status !== "completed"
      );
      return {
        status: historyStatus,
        failureCode:
          historyStatus === "completed"
            ? ""
            : (firstFailure?.error ??
              firstFailure?.status ??
              (historyStatus === "cancelled"
                ? "cancelled"
                : "execution_failed"))
      };
    } catch (error) {
      const code = describeComposioError(error).code;
      await this.recordExecution({
        toolSlug: firstSlug,
        status: code === "cancelled" ? "cancelled" : "failed",
        approvalStatus,
        failureCode: code,
        ...(firstAccountRef ? { accountRef: firstAccountRef } : {})
      });
      return {
        status: code === "cancelled" ? "cancelled" : "failed",
        failureCode: code
      };
    }
  }
}

/**
 * Each saved conversation has an isolated AIChatAgent transcript.
 * The account agent remains the owner of shared identity and reminders.
 */
export class ConversationAgent extends ChatAgent {}

// ── Worker entry point ────────────────────────────────────────────────

const defaultRouteDeps: RouteDeps = {
  getAgent: (env, agentName) => getAgentByName(env.ChatAgent, agentName),
  getConversationTarget: async (env, agentName, conversationId) => {
    const account = await getAgentByName(env.ChatAgent, agentName);
    return account.resolveConversationTarget(conversationId);
  },
  getConversationAgent: (env, physicalName, userId, conversationId) =>
    getAgentByName(env.ConversationAgent, physicalName, {
      props: { userId, conversationId }
    }),
  routeAgentRequest: (request, env, hooks) =>
    routeAgentRequest(request, env, hooks)
};

export default {
  async fetch(request: Request, env: Env) {
    return routeRequest(request, env, defaultRouteDeps);
  }
} satisfies ExportedHandler<Env>;
