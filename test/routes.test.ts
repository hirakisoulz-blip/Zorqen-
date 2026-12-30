// Route-level tests for the identity gate on `/chat` and `/agents/*`.
//
// These call the real Worker entry point (`routeRequest`) with the real cookie
// and agent-name code. Only the Durable Object namespace and the agents router
// are replaced, so the checks run without the Workers runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSION_COOKIE, createSessionToken } from "../src/auth.ts";
import {
  routeRequest,
  type AgentRouteHooks,
  type RouteDeps
} from "../src/routes.ts";

// ── Helpers ───────────────────────────────────────────────────────────

const CHAT_SESSION_SECRET = "test-chat-session-secret-0123456789abcdef";

function testEnv(overrides: Partial<Record<keyof Env, string>> = {}): Env {
  return {
    CLERK_SECRET_KEY: "sk_test_placeholder",
    CHAT_SESSION_SECRET,
    ...overrides
  } as unknown as Env;
}

async function cookieFor(
  userId: string,
  secret = CHAT_SESSION_SECRET
): Promise<string> {
  const token = await createSessionToken(userId, secret);
  return `${SESSION_COOKIE}=${token}`;
}

interface CallOptions {
  method?: string;
  cookie?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

/** A fake Worker setup that records which agent each request reached. */
function harness() {
  // Agent names passed to the namespace (`getAgentByName`).
  const namespaces: string[] = [];
  // Agent names the router let through, after the identity guard.
  const routed: string[] = [];
  let hooks: AgentRouteHooks | null = null;

  const deps: RouteDeps = {
    async getAgent(_env, agentName) {
      namespaces.push(agentName);
      return {
        async fetch() {
          return new Response(`agent:${agentName}`);
        }
      };
    },
    async routeAgentRequest(request, _env, routeHooks) {
      hooks = routeHooks;
      const parts = new URL(request.url).pathname.split("/").filter(Boolean);
      // /agents/<className>/<name>/...
      if (parts[0] !== "agents" || !parts[1] || !parts[2]) return null;
      const route = { className: parts[1], name: parts[2] };
      const guard = request.headers.get("upgrade")
        ? routeHooks.onBeforeConnect
        : routeHooks.onBeforeRequest;
      const blocked = await guard(request, route);
      if (blocked) return blocked;
      routed.push(route.name);
      return new Response(`routed:${route.name}`);
    }
  };

  return {
    deps,
    namespaces,
    routed,
    hooks: () => {
      assert.ok(hooks, "expected the router to receive the identity guards");
      return hooks;
    }
  };
}

async function call(
  path: string,
  env: Env,
  deps: RouteDeps,
  options: CallOptions = {}
): Promise<{ response: Response; body: string }> {
  const headers: Record<string, string> = {
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    ...(options.body === undefined
      ? {}
      : { "content-type": "application/json" }),
    ...options.headers
  };
  const request = new Request(`https://zorqen.example${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "manual"
  });
  const response = await routeRequest(request, env, deps);
  return { response, body: await response.text() };
}

// ── /chat: missing or invalid identity ────────────────────────────────

test("the chat route refuses a request with no session", async () => {
  const { deps, namespaces } = harness();
  const { response } = await call("/chat", testEnv(), deps, { cookie: "" });
  assert.equal(response.status, 401);
  assert.deepEqual(namespaces, []);
});

test("the chat route refuses a request with no cookie header", async () => {
  const { deps, namespaces } = harness();
  const { response } = await call("/chat", testEnv(), deps);
  assert.equal(response.status, 401);
  assert.deepEqual(namespaces, []);
});

test("the chat route refuses a forged session cookie", async () => {
  const { deps, namespaces } = harness();
  const forged = await cookieFor("user_one", "another-secret-value-1234");
  const { response } = await call("/chat", testEnv(), deps, { cookie: forged });
  assert.equal(response.status, 401);
  assert.deepEqual(namespaces, []);
});

test("the chat route refuses a malformed session cookie", async () => {
  const { deps, namespaces } = harness();
  for (const cookie of [
    `${SESSION_COOKIE}=`,
    `${SESSION_COOKIE}=not-a-token`,
    `${SESSION_COOKIE}=a.b.c`,
    `${SESSION_COOKIE}=..`
  ]) {
    const { response } = await call("/chat", testEnv(), deps, { cookie });
    assert.equal(response.status, 401, cookie);
  }
  assert.deepEqual(namespaces, []);
});

test("the chat route refuses a verified ID that cannot name an agent", async () => {
  // The session is genuine, but the ID has a character the mapping refuses.
  const { deps, namespaces } = harness();
  for (const userId of [
    "user.a",
    "user/1",
    "",
    "user_1 x",
    "user\u20141",
    `${"a".repeat(192)}`
  ]) {
    const { response } = await call("/chat", testEnv(), deps, {
      cookie: await cookieFor(userId)
    });
    assert.equal(response.status, 401, JSON.stringify(userId));
  }
  assert.deepEqual(namespaces, []);
});

test("the nested chat path uses the same gate", async () => {
  const { deps, namespaces } = harness();
  for (const path of ["/chat/", "/chat/messages", "/chat/socket/abc"]) {
    const { response } = await call(path, testEnv(), deps, { cookie: "" });
    assert.equal(response.status, 401, path);
  }
  assert.deepEqual(namespaces, []);
});

test("a browser-supplied user ID is not identity", async () => {
  const { deps, namespaces } = harness();
  const { response } = await call("/chat", testEnv(), deps, {
    method: "POST",
    cookie: "",
    headers: { "x-user-id": "user_victim", "x-clerk-user-id": "user_victim" },
    body: { userId: "user_victim", agentName: "clerk_user_victim" }
  });
  assert.equal(response.status, 401);
  assert.deepEqual(namespaces, []);
});

test("a header claim cannot move a signed-in user to another agent", async () => {
  const { deps, namespaces } = harness();
  const { response } = await call("/chat", testEnv(), deps, {
    method: "POST",
    cookie: await cookieFor("user_a"),
    headers: { "x-user-id": "user_victim" },
    body: { userId: "user_victim" }
  });
  assert.equal(response.status, 200);
  assert.deepEqual(namespaces, ["clerk_user_a"]);
  assert.ok(!namespaces.includes("clerk_user_victim"));
});

test("missing Worker secrets refuse the chat route", async () => {
  const { deps, namespaces } = harness();
  const { response } = await call(
    "/chat",
    testEnv({ CHAT_SESSION_SECRET: "" }),
    deps,
    { cookie: await cookieFor("user_a") }
  );
  assert.equal(response.status, 503);
  assert.deepEqual(namespaces, []);
});

// ── /chat: valid identity reaches the right agent ─────────────────────

test("a verified user reaches their own agent", async () => {
  const { deps, namespaces } = harness();
  const { response, body } = await call("/chat", testEnv(), deps, {
    cookie: await cookieFor("user_a")
  });
  assert.equal(response.status, 200);
  assert.equal(body, "agent:clerk_user_a");
  assert.deepEqual(namespaces, ["clerk_user_a"]);
});

test("a hyphenated Clerk ID reaches its own agent", async () => {
  const { deps, namespaces } = harness();
  const { response, body } = await call("/chat", testEnv(), deps, {
    cookie: await cookieFor("user-2ab-cd")
  });
  assert.equal(response.status, 200);
  assert.equal(body, "agent:clerk_user-2ab-cd");
  assert.deepEqual(namespaces, ["clerk_user-2ab-cd"]);
});

test("hyphen and underscore IDs reach different agents", async () => {
  const { deps, namespaces } = harness();
  for (const userId of ["user-a", "user_a"]) {
    const { response } = await call("/chat", testEnv(), deps, {
      cookie: await cookieFor(userId)
    });
    assert.equal(response.status, 200, userId);
  }
  assert.deepEqual(namespaces, ["clerk_user-a", "clerk_user_a"]);
});

test("two users reach two different agents", async () => {
  const { deps, namespaces } = harness();
  for (const userId of ["user_a", "user_b", "user_a1"]) {
    const { response, body } = await call("/chat", testEnv(), deps, {
      cookie: await cookieFor(userId)
    });
    assert.equal(response.status, 200);
    assert.equal(body, `agent:clerk_${userId}`);
  }
  assert.deepEqual(namespaces, [
    "clerk_user_a",
    "clerk_user_b",
    "clerk_user_a1"
  ]);
  assert.equal(new Set(namespaces).size, namespaces.length);
});

test("a saved conversation is routed only through its signed-in account", async () => {
  const { deps } = harness();
  const id = "11111111-1111-4111-8111-111111111111";
  deps.getConversationTarget = async (_env, agentName, conversationId) =>
    agentName === "clerk_user_a" && conversationId === id
      ? "opaque-chat-a"
      : null;
  deps.getConversationAgent = async (_env, physicalName, userId) => ({
    async fetch() {
      return new Response(`conversation:${userId}:${physicalName}`);
    }
  });
  const { response, body } = await call(`/chat/${id}`, testEnv(), deps, {
    cookie: await cookieFor("user_a")
  });
  assert.equal(response.status, 200);
  assert.equal(body, "conversation:user_a:opaque-chat-a");
});

test("a user cannot resolve another account's saved conversation", async () => {
  const { deps } = harness();
  const id = "11111111-1111-4111-8111-111111111111";
  deps.getConversationTarget = async (_env, agentName) =>
    agentName === "clerk_user_a" ? "opaque-chat-a" : null;
  deps.getConversationAgent = async () => ({
    fetch: async () => new Response("unexpected")
  });
  const { response } = await call(`/chat/${id}`, testEnv(), deps, {
    cookie: await cookieFor("user_b")
  });
  assert.equal(response.status, 404);
});

test("an unknown saved conversation is not routed to the account chat", async () => {
  const { deps, namespaces } = harness();
  const { response } = await call(
    "/chat/11111111-1111-4111-8111-111111111111",
    testEnv(),
    deps,
    {
      cookie: await cookieFor("user_a")
    }
  );
  assert.equal(response.status, 404);
  assert.deepEqual(namespaces, []);
});

// ── /agents/*: missing or invalid identity ────────────────────────────

test("the agent route refuses a request with no session", async () => {
  const { deps, routed } = harness();
  for (const name of ["clerk_user_a", "clerk_user_victim", "anything"]) {
    const { response } = await call(
      `/agents/ChatAgent/${name}`,
      testEnv(),
      deps,
      { cookie: "" }
    );
    assert.equal(response.status, 401, name);
  }
  assert.deepEqual(routed, []);
});

test("the agent route refuses a forged session cookie", async () => {
  const { deps, routed } = harness();
  const forged = await cookieFor("user_a", "another-secret-value-1234");
  const { response } = await call(
    "/agents/ChatAgent/clerk_user_a",
    testEnv(),
    deps,
    { cookie: forged }
  );
  assert.equal(response.status, 401);
  assert.deepEqual(routed, []);
});

test("the agent route refuses a verified ID that cannot name an agent", async () => {
  const { deps, routed } = harness();
  const { response } = await call(
    "/agents/ChatAgent/clerk_user.a",
    testEnv(),
    deps,
    { cookie: await cookieFor("user.a") }
  );
  assert.equal(response.status, 401);
  assert.deepEqual(routed, []);
});

test("the agent route refuses another user's agent", async () => {
  const { deps, routed } = harness();
  for (const name of [
    "clerk_user_b",
    "clerk_user_victim",
    "clerk_clerk_user_a",
    "clerk_user_a1"
  ]) {
    const { response } = await call(
      `/agents/ChatAgent/${name}`,
      testEnv(),
      deps,
      {
        cookie: await cookieFor("user_a")
      }
    );
    assert.equal(response.status, 403, name);
  }
  assert.deepEqual(routed, []);
});

test("the agent route refuses unknown agent classes", async () => {
  const { deps, routed } = harness();
  const { response } = await call(
    "/agents/OtherAgent/clerk_user_a",
    testEnv(),
    deps,
    { cookie: await cookieFor("user_a") }
  );
  assert.equal(response.status, 404);
  assert.deepEqual(routed, []);
});

test("the agent route refuses the MCP callback for another agent", async () => {
  const { deps, routed } = harness();
  const { response } = await call(
    "/agents/ChatAgent/clerk_user_victim/callback",
    testEnv(),
    deps,
    { cookie: await cookieFor("user_a") }
  );
  assert.equal(response.status, 403);
  assert.deepEqual(routed, []);
});

// ── /agents/*: valid identity reaches the right agent ─────────────────

test("a verified user reaches their own agent route", async () => {
  const { deps, routed } = harness();
  const { response, body } = await call(
    "/agents/ChatAgent/clerk_user_a",
    testEnv(),
    deps,
    { cookie: await cookieFor("user_a") }
  );
  assert.equal(response.status, 200);
  assert.equal(body, "routed:clerk_user_a");
  assert.deepEqual(routed, ["clerk_user_a"]);
});

test("the socket guard and the HTTP guard use the same rule", async () => {
  const { deps, hooks } = harness();
  // Let the router install its guards, then call them directly.
  await call("/agents/ChatAgent/clerk_user_a", testEnv(), deps, {
    cookie: await cookieFor("user_a")
  });
  const { onBeforeConnect, onBeforeRequest } = hooks();

  const mine = { className: "ChatAgent", name: "clerk_user_a" };
  const other = { className: "ChatAgent", name: "clerk_user_victim" };
  const signedIn = new Request("https://zorqen.example/agents/ChatAgent/x", {
    headers: { cookie: await cookieFor("user_a") }
  });
  const anonymous = new Request("https://zorqen.example/agents/ChatAgent/x");

  // Own agent: both hooks pass.
  assert.equal(await onBeforeConnect(signedIn, mine), undefined);
  assert.equal(await onBeforeRequest(signedIn, mine), undefined);

  // Another agent or no session: both hooks block.
  for (const hook of [onBeforeConnect, onBeforeRequest]) {
    const blocked = await hook(signedIn, other);
    assert.ok(blocked instanceof Response);
    assert.equal(blocked.status, 403);
    const refused = await hook(anonymous, mine);
    assert.ok(refused instanceof Response);
    assert.equal(refused.status, 401);
  }
});

test("a signed-in user cannot create another user's agent", async () => {
  const { deps, namespaces, routed } = harness();
  // Try to open a new conversation as another user, on both route families.
  for (const path of [
    "/agents/ChatAgent/clerk_user_victim",
    "/agents/ChatAgent/clerk_user_victim/",
    "/chat"
  ]) {
    const { response } = await call(path, testEnv(), deps, {
      cookie: await cookieFor("user_victim", "another-secret-value-1234")
    });
    assert.equal(response.status, 401, path);
  }
  assert.deepEqual(namespaces, []);
  assert.deepEqual(routed, []);
});

test("a session for a valid ID cannot open another user's agent", async () => {
  const { deps, namespaces, routed } = harness();
  // The session is real, but it names user_victim, not the agent it asks for.
  for (const path of [
    "/agents/ChatAgent/clerk_user_a",
    "/agents/ChatAgent/clerk_user_victim"
  ]) {
    const { response } = await call(path, testEnv(), deps, {
      cookie: await cookieFor("user_b")
    });
    assert.equal(response.status, 403, path);
  }
  assert.deepEqual(namespaces, []);
  assert.deepEqual(routed, []);
});

// ── Existing behaviour stays the same ─────────────────────────────────

test("the session route still needs a verified Clerk token", async () => {
  const { deps } = harness();
  const env = testEnv();
  for (const method of ["GET", "POST"]) {
    const { response, body } = await call("/api/session", env, deps, {
      method,
      cookie: await cookieFor("user_a")
    });
    assert.equal(response.status, 401, method);
    assert.ok(!body.includes("zorqen_session"));
  }
  const { response } = await call("/api/session", env, deps, {
    method: "PUT"
  });
  assert.equal(response.status, 405);
});

test("sign out still drops the session cookie", async () => {
  const { deps } = harness();
  const { response } = await call("/api/session", testEnv(), deps, {
    method: "DELETE"
  });
  assert.equal(response.status, 204);
  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.ok(setCookie.startsWith(`${SESSION_COOKIE}=;`));
  assert.ok(setCookie.includes("Max-Age=0"));
});

test("the me route still echoes only the signed-in user", async () => {
  const { deps } = harness();
  const env = testEnv();
  const signedIn = await call("/api/me", env, deps, {
    cookie: await cookieFor("user_a")
  });
  assert.equal(signedIn.response.status, 200);
  assert.deepEqual(JSON.parse(signedIn.body), { userId: "user_a" });

  const anonymous = await call("/api/me", env, deps, {
    headers: { "x-user-id": "user_victim" }
  });
  assert.equal(anonymous.response.status, 401);
});

test("the session route answers 503 without Worker secrets", async () => {
  const { deps } = harness();
  const { response } = await call(
    "/api/session",
    testEnv({ CLERK_SECRET_KEY: "" }),
    deps,
    { method: "POST" }
  );
  assert.equal(response.status, 503);
});

test("the apps routes keep their own authentication", async () => {
  const { deps } = harness();
  const anonymous = await call("/api/apps", testEnv(), deps);
  assert.equal(anonymous.response.status, 401);

  const unknown = await call("/api/apps/nope/nope/nope", testEnv(), deps);
  assert.equal(unknown.response.status, 404);
});

test("unknown paths still fall through to the router, then 404", async () => {
  const { deps } = harness();
  const api = await call("/api/other", testEnv(), deps);
  assert.equal(api.response.status, 404);
  const page = await call("/", testEnv(), deps);
  assert.equal(page.response.status, 404);
});
