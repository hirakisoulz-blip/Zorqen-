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
import { DiscoveryRegistry } from "./discovery";
import type { ComposioSessionStore } from "./composio";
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
    | "triggered"
    | "failed"
    | "completed"
    | "cancelled"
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
  }): Promise<boolean>;
  scheduleReminder(
    input: string | number,
    description: string
  ): Promise<boolean>;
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

    return await this.cancelSchedule(scheduleId);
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

    const automationRows = this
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
      ...Array.from(automationRows).map((row) => ({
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
    const now = Date.now();
    const id = crypto.randomUUID();
    this.sql`INSERT INTO execution_history
      (id, conversation_id, description, app, action, account_ref, status, approval_status, result_summary, failure_reason, created_at)
      VALUES (${id}, ${conversationId}, ${app}, ${app}, ${slug.slice(0, 80)}, ${approvalStatus === "approved" ? "approved account" : "connected account"}, ${status}, ${approvalStatus}, ${summary}, ${failure}, ${now})`;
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
          ...(event.failureCode ? { failureCode: event.failureCode } : {})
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
    // Stage 4 currently supports scheduled reminders/notifications. It does
    // not silently execute arbitrary app actions from a free-form description.
    const executedAt = Date.now();
    const runId = crypto.randomUUID();

    this.sql`INSERT INTO automation_runs
      (id, schedule_id, description, status, executed_at)
      VALUES (${runId}, ${task.id}, ${description.slice(0, 500)}, 'triggered', ${executedAt})`;

    // Keep history bounded for privacy and predictable per-user storage.
    this.sql`DELETE FROM automation_runs
      WHERE id NOT IN (
        SELECT id FROM automation_runs
        ORDER BY executed_at DESC
        LIMIT 500
      )`;

    // Notify connected clients without injecting a new chat message.
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description: description.slice(0, 500),
        timestamp: new Date(executedAt).toISOString()
      })
    );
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
