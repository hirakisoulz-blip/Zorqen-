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
import { handleAppsRequest } from "./apps";
import {
  SESSION_TTL_SECONDS,
  agentNameForUser,
  createSessionToken,
  getSessionUserId,
  sessionCookie,
  verifyClerkRequest
} from "./auth";

/** Build the agent name for a verified user, or null when the ID is invalid. */
function safeAgentNameForUser(userId: string): string | null {
  try {
    return agentNameForUser(userId);
  } catch {
    return null;
  }
}

export class ChatAgent extends AIChatAgent<Env> {
  maxPersistedMessages = 100;
  chatRecovery = true;
  // Wait for MCP connections to be re-established after hibernation before
  // processing a message, so MCP tools aren't intermittently missing.
  waitForMcpConnections = true;

  onStart() {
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

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    const mcpTools = this.mcp.getAITools();
    const workersai = createWorkersAI({ binding: this.env.AI });

    const result = streamText({
      model: workersai("@cf/google/gemma-4-26b-a4b-it", {
        sessionAffinity: this.sessionAffinity
      }),
      system: `You are a helpful assistant that can understand images. You can check the weather, get the user's timezone, run calculations, and schedule tasks. When users share images, describe what you see and answer questions about them.

${getSchedulePrompt({ date: new Date() })}

If the user asks to schedule a task, use the schedule tool to schedule the task.`,
      // Prune old tool calls and reasoning to save tokens on long conversations
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools: {
        // MCP tools from connected servers
        ...mcpTools,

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
            const input =
              when.type === "scheduled"
                ? when.date
                : when.type === "delayed"
                  ? when.delayInSeconds
                  : when.type === "cron"
                    ? when.cron
                    : null;
            if (!input) return "Invalid schedule type";
            try {
              this.schedule(input, "executeTask", description, {
                idempotent: true
              });
              return `Task scheduled: "${description}" (${when.type}: ${input})`;
            } catch (error) {
              return `Error scheduling task: ${error}`;
            }
          }
        }),

        getScheduledTasks: tool({
          description: "List all tasks that have been scheduled",
          inputSchema: z.object({}),
          execute: async () => {
            const tasks = this.getSchedules();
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
              this.cancelSchedule(taskId);
              return `Task ${taskId} cancelled.`;
            } catch (error) {
              return `Error cancelling task: ${error}`;
            }
          }
        })
      },
      stopWhen: stepCountIs(20),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  async executeTask(description: string, _task: Schedule<string>) {
    // Do the actual work here (send email, call API, etc.)
    console.log(`Executing scheduled task: ${description}`);

    // Notify connected clients via a broadcast event.
    // We use broadcast() instead of saveMessages() to avoid injecting
    // into chat history — that would cause the AI to see the notification
    // as new context and potentially loop.
    this.broadcast(
      JSON.stringify({
        type: "scheduled-task",
        description,
        timestamp: new Date().toISOString()
      })
    );
  }
}

// ── Auth routes ───────────────────────────────────────────────────────

function json(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function missingSecrets(env: Env): Response | null {
  if (!env.CLERK_SECRET_KEY || !env.CHAT_SESSION_SECRET) {
    return json(
      {
        error: "server_not_configured",
        message:
          "Set CLERK_SECRET_KEY and CHAT_SESSION_SECRET on the Worker. See README.md."
      },
      503
    );
  }
  return null;
}

async function handleSession(request: Request, env: Env, url: URL) {
  const missing = missingSecrets(env);
  if (missing) return missing;

  // Sign out: drop the signed chat session cookie.
  if (request.method === "DELETE") {
    return new Response(null, {
      status: 204,
      headers: {
        "set-cookie": sessionCookie("", url, 0)
      }
    });
  }

  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }

  // The Clerk session token comes from the browser, never a user ID.
  const userId = await verifyClerkRequest(request, env);
  if (!userId) return json({ error: "unauthorized" }, 401);

  const token = await createSessionToken(userId, env.CHAT_SESSION_SECRET);
  return json({ userId, expiresIn: SESSION_TTL_SECONDS }, 200, {
    "set-cookie": sessionCookie(token, url, SESSION_TTL_SECONDS)
  });
}

/** Protected example endpoint: returns the verified user only. */
async function handleMe(request: Request, env: Env) {
  const missing = missingSecrets(env);
  if (missing) return missing;
  const userId =
    (await verifyClerkRequest(request, env)) ??
    (await getSessionUserId(request, env));
  if (!userId) return json({ error: "unauthorized" }, 401);
  return json({ userId });
}

/**
 * Route the chat socket and HTTP calls to the agent that belongs to the
 * signed-in user. The agent name comes from the verified session only.
 */
async function handleChat(request: Request, env: Env) {
  const missing = missingSecrets(env);
  if (missing) return missing;
  const userId = await getSessionUserId(request, env);
  if (!userId) return new Response("Unauthorized", { status: 401 });
  const agentName = safeAgentNameForUser(userId);
  if (!agentName) return new Response("Unauthorized", { status: 401 });
  const agent = await getAgentByName(env.ChatAgent, agentName);
  return agent.fetch(request);
}

/**
 * Gate `/agents/*` too, so the browser cannot reach another user's agent by
 * guessing its name. The MCP OAuth callback (`.../callback`) is allowed for the
 * signed-in user's own agent.
 */
async function authorizeAgentRequest(
  env: Env,
  request: Request,
  route: { className: string; name: string }
): Promise<Response | void> {
  if (route.className !== "ChatAgent") {
    return new Response("Not found", { status: 404 });
  }
  if (missingSecrets(env)) {
    return new Response("Unauthorized", { status: 401 });
  }
  const userId = await getSessionUserId(request, env);
  if (!userId) return new Response("Unauthorized", { status: 401 });
  const agentName = safeAgentNameForUser(userId);
  if (!agentName) return new Response("Unauthorized", { status: 401 });
  if (route.name !== agentName) {
    return new Response("Forbidden", { status: 403 });
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/session") {
      return handleSession(request, env, url);
    }
    if (url.pathname === "/api/me") {
      return handleMe(request, env);
    }
    if (url.pathname === "/api/apps" || url.pathname.startsWith("/api/apps/")) {
      const appsResponse = await handleAppsRequest(request, env, url);
      if (appsResponse) return appsResponse;
      return new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/chat" || url.pathname.startsWith("/chat/")) {
      return handleChat(request, env);
    }

    return (
      (await routeAgentRequest(request, env, {
        onBeforeConnect: (req, route) => authorizeAgentRequest(env, req, route),
        onBeforeRequest: (req, route) => authorizeAgentRequest(env, req, route)
      })) || new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
