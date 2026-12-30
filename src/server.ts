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
  tool
} from "ai";
import { z } from "zod";
import { routeRequest, type RouteDeps } from "./routes";
import { clerkUserIdFromAgentName } from "./auth";
import { DiscoveryRegistry } from "./discovery";
import type { ComposioSessionStore } from "./composio";
import { DurableWriteApprovalStore } from "./approval-store";
import {
  DISCOVERY_SYSTEM_PROMPT,
  createDiscoveryTools,
  isDiscoveryConfigured
} from "./discovery-tools";
import { ExecutionLimiter } from "./execution";
import { parseFutureScheduleDate, toAutomationView } from "./automations";
import {
  createExecutionTools,
  executionSystemPrompt,
  isExecutionConfigured,
  usableToolApprovalSecret
} from "./execution-tools";

export class ChatAgent extends AIChatAgent<Env> {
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

  // Durable one-use write approvals for this agent's user. They live in this
  // agent's own storage, so a pending approval survives separate requests and
  // hibernation. One agent instance belongs to one verified user.
  #approvalStore: DurableWriteApprovalStore | null = null;
  #approvalStoreUserId: string | null = null;

  onStart() {
    // Keep a bounded, per-user record of scheduled reminder triggers.
    this.sql`CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('triggered', 'failed')),
      executed_at INTEGER NOT NULL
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

  /** List only this user's scheduled reminder callbacks. */
  @callable()
  async listAutomations() {
    if (!clerkUserIdFromAgentName(this.name)) {
      throw new Error("Not authenticated");
    }

    const schedules = await this.listSchedules();
    return schedules
      .map((schedule) => toAutomationView(schedule))
      .filter((schedule) => schedule !== null)
      .sort((a, b) => a.time - b.time);
  }

  /** Cancel only a reminder schedule owned by this user's Agent instance. */
  @callable()
  async cancelAutomation(scheduleId: string) {
    if (!clerkUserIdFromAgentName(this.name)) {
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
  async listAutomationHistory() {
    if (!clerkUserIdFromAgentName(this.name)) {
      throw new Error("Not authenticated");
    }

    const rows = this.sql<{
      id: string;
      schedule_id: string;
      description: string;
      status: "triggered" | "failed";
      executed_at: number;
    }>`SELECT id, schedule_id, description, status, executed_at
      FROM automation_runs
      ORDER BY executed_at DESC
      LIMIT 100`;

    // Materialize SQLite cursor rows before returning them over Agent RPC.
    return Array.from(rows);
  }

  /**
   * The verified user and this agent's discovery memory, or null.
   *
   * The user ID comes from this agent's own verified name. It is never read
   * from the browser, the message or a model argument. An invalid name fails
   * closed, and chat keeps working without app tools.
   */
  #appUser(): { userId: string; registry: DiscoveryRegistry } | null {
    const userId = clerkUserIdFromAgentName(this.name);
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

  /** Durable write approvals for this agent's verified user. */
  #writeApprovals(userId: string): DurableWriteApprovalStore {
    if (!this.#approvalStore || this.#approvalStoreUserId !== userId) {
      this.#approvalStore = new DurableWriteApprovalStore({
        storage: this.ctx.storage,
        userId
      });
      this.#approvalStoreUserId = userId;
    }
    return this.#approvalStore;
  }

  /**
   * The server-only AI SDK approval signing secret, or undefined.
   *
   * The value never leaves the server. It is not logged, not sent to the
   * model and not part of any tool result. It must have at least 32
   * non-whitespace characters. When it is missing, empty, whitespace-only or
   * too short, the execution tool denies every write and reads keep working.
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
      approvalStore: this.#writeApprovals(user.userId),
      toolApprovalSecret: this.#toolApprovalSecret()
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
      model: workersai("@cf/google/gemma-4-26b-a4b-it", {
        sessionAffinity: this.sessionAffinity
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
              await this.schedule(input, "executeTask", safeDescription);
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
            const tasks = await this.listSchedules();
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
              const cancelled = await this.cancelSchedule(taskId);
              return cancelled
                ? `Task ${taskId} cancelled.`
                : `Task ${taskId} was not found.`;
            } catch (error) {
              return `Error cancelling task: ${error}`;
            }
          }
        })
      },
      // Sign each approval over its ID, tool call ID, tool name and input
      // hash, and verify the signature before a tool can run. Without this
      // secret the SDK cannot verify signatures, so the execution tool also
      // denies every write on its own.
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

// ── Worker entry point ────────────────────────────────────────────────

const defaultRouteDeps: RouteDeps = {
  getAgent: (env, agentName) => getAgentByName(env.ChatAgent, agentName),
  routeAgentRequest: (request, env, hooks) =>
    routeAgentRequest(request, env, hooks)
};

export default {
  async fetch(request: Request, env: Env) {
    return routeRequest(request, env, defaultRouteDeps);
  }
} satisfies ExportedHandler<Env>;
