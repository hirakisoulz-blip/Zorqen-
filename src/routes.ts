// Worker request routing for Zorqen.
//
// Every protected route starts from one verified identity: the signed Zorqen
// session cookie, which the Worker issues only after `@clerk/backend` verified
// a Clerk session token. A user ID in a body, a header, a query string or a
// path is never identity.
//
// The agent namespace and router are passed in, so these routes can run in a
// test without the Workers runtime. `src/server.ts` supplies the real ones.
import { handleAppsRequest } from "./apps";
import {
  SESSION_TTL_SECONDS,
  agentNameForUser,
  createSessionToken,
  getSessionUserId,
  sessionCookie,
  verifyClerkRequest
} from "./auth";

// ── Dependencies ──────────────────────────────────────────────────────

/** The part of a Durable Object stub that routing needs. */
export interface AgentStub {
  fetch(request: Request): Promise<Response>;
}

/** One agent route, as the router reports it. */
export interface AgentRoute {
  className: string;
  name: string;
}

export interface AgentRouteHooks {
  onBeforeConnect: (
    request: Request,
    route: AgentRoute
  ) => Response | void | Promise<Response | void>;
  onBeforeRequest: (
    request: Request,
    route: AgentRoute
  ) => Response | void | Promise<Response | void>;
}

export interface RouteDeps {
  /** Resolve the named ChatAgent instance. */
  getAgent: (env: Env, agentName: string) => Promise<AgentStub>;
  /** Resolve a public conversation ID through the verified account agent. */
  getConversationTarget?: (
    env: Env,
    agentName: string,
    conversationId: string
  ) => Promise<string | null>;
  /** Resolve the private conversation object with verified owner props. */
  getConversationAgent?: (
    env: Env,
    physicalName: string,
    userId: string,
    conversationId: string
  ) => Promise<AgentStub>;
  /** Hand `/agents/*` to the agents router, with the identity guards. */
  routeAgentRequest: (
    request: Request,
    env: Env,
    hooks: AgentRouteHooks
  ) => Promise<Response | null>;
}

// ── Responses ─────────────────────────────────────────────────────────

function json(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function unauthorized() {
  return new Response("Unauthorized", { status: 401 });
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

/** Build the agent name for a verified user, or null when the ID is invalid. */
export function safeAgentNameForUser(userId: string): string | null {
  try {
    return agentNameForUser(userId);
  } catch {
    return null;
  }
}

// ── Auth routes ───────────────────────────────────────────────────────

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
async function handleChat(request: Request, env: Env, deps: RouteDeps) {
  const missing = missingSecrets(env);
  if (missing) return missing;
  const userId = await getSessionUserId(request, env);
  if (!userId) return unauthorized();
  const agentName = safeAgentNameForUser(userId);
  if (!agentName) return unauthorized();
  const agent = await deps.getAgent(env, agentName);
  return agent.fetch(request);
}

/** Route a public conversation ID through the signed-in user's account directory. */
async function handleConversationChat(
  request: Request,
  env: Env,
  deps: RouteDeps,
  conversationId: string
) {
  const missing = missingSecrets(env);
  if (missing) return missing;
  const userId = await getSessionUserId(request, env);
  if (!userId) return unauthorized();
  const agentName = safeAgentNameForUser(userId);
  if (!agentName || !deps.getConversationTarget || !deps.getConversationAgent) {
    return new Response("Not found", { status: 404 });
  }
  const physicalName = await deps.getConversationTarget(
    env,
    agentName,
    conversationId
  );
  if (!physicalName) return new Response("Not found", { status: 404 });
  const conversation = await deps.getConversationAgent(
    env,
    physicalName,
    userId,
    conversationId
  );
  return conversation.fetch(request);
}
/**
 * Gate `/agents/*` too, so the browser cannot reach another user's agent by
 * guessing its name. The MCP OAuth callback (`.../callback`) is allowed for the
 * signed-in user's own agent.
 */
async function authorizeAgentRequest(
  env: Env,
  request: Request,
  route: AgentRoute
): Promise<Response | void> {
  if (route.className !== "ChatAgent") {
    return new Response("Not found", { status: 404 });
  }
  if (missingSecrets(env)) {
    return unauthorized();
  }
  const userId = await getSessionUserId(request, env);
  if (!userId) return unauthorized();
  const agentName = safeAgentNameForUser(userId);
  if (!agentName) return unauthorized();
  if (route.name !== agentName) {
    return new Response("Forbidden", { status: 403 });
  }
}

// ── Entry point ───────────────────────────────────────────────────────

/** Route one Worker request. Returns the response for every path. */
export async function routeRequest(
  request: Request,
  env: Env,
  deps: RouteDeps
): Promise<Response> {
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
  if (url.pathname === "/chat") {
    return handleChat(request, env, deps);
  }
  if (url.pathname.startsWith("/chat/")) {
    const conversationId =
      url.pathname.slice("/chat/".length).split("/")[0] ?? "";
    return handleConversationChat(request, env, deps, conversationId);
  }

  return (
    (await deps.routeAgentRequest(request, env, {
      onBeforeConnect: (req, route) => authorizeAgentRequest(env, req, route),
      onBeforeRequest: (req, route) => authorizeAgentRequest(env, req, route)
    })) || new Response("Not found", { status: 404 })
  );
}
