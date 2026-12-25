import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSION_COOKIE, createSessionToken } from "../src/auth.ts";
import { handleAppsRequest, type AppsDeps } from "../src/apps.ts";
import {
  createFakeClient,
  type FakeAccount,
  type FakeOptions
} from "./fake-composio.ts";

// ── Helpers ───────────────────────────────────────────────────────────

const CHAT_SESSION_SECRET = "test-chat-session-secret-0123456789abcdef";
const COMPOSIO_API_KEY = "ak_test_secret_key_value";
const VERIFIER = "https://zorqen.example/api/apps/callback";

function testEnv(overrides: Partial<Record<keyof Env, string>> = {}): Env {
  return {
    CLERK_SECRET_KEY: "sk_test_placeholder",
    CHAT_SESSION_SECRET,
    COMPOSIO_API_KEY,
    COMPOSIO_TOOLKITS: "gmail,slack",
    COMPOSIO_OAUTH_VERIFIER_URL: VERIFIER,
    ...overrides
  } as unknown as Env;
}

async function cookieFor(userId: string): Promise<string> {
  const token = await createSessionToken(userId, CHAT_SESSION_SECRET);
  return `${SESSION_COOKIE}=${token}`;
}

interface CallOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  /** Use the real client factory, so configuration checks run. */
  realClient?: boolean;
}

async function call(
  path: string,
  env: Env,
  options: FakeOptions = {},
  init: CallOptions = {}
): Promise<{
  response: Response;
  body: string;
  calls: ReturnType<typeof createFakeClient>["calls"];
}> {
  const { client, calls } = createFakeClient(options);
  const deps = init.realClient
    ? undefined
    : ({ createClient: () => client } as AppsDeps);
  const headers: Record<string, string> = {
    cookie: init.cookie ?? (await cookieFor("user_one")),
    ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    ...init.headers
  };
  const request = new Request(`https://zorqen.example${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  });
  const response = await handleAppsRequest(
    request,
    env,
    new URL(request.url),
    deps as AppsDeps
  );
  assert.ok(response, `expected a response for ${path}`);
  return { response, body: await response.text(), calls };
}

const account = (
  id: string,
  userId: string,
  toolkit: string,
  status: string
): FakeAccount => ({ id, userId, toolkit, status });

// ── Authentication ────────────────────────────────────────────────────

test("the app list needs a verified session", async () => {
  const { response } = await call("/api/apps", testEnv(), {}, { cookie: "" });
  assert.equal(response.status, 401);
});

test("a forged session cookie is rejected", async () => {
  const forged = await createSessionToken(
    "user_one",
    "another-secret-value-1234"
  );
  const { response, calls } = await call(
    "/api/apps",
    testEnv(),
    {},
    {
      cookie: `${SESSION_COOKIE}=${forged}`
    }
  );
  assert.equal(response.status, 401);
  assert.equal(calls.getMany.length, 0);
});

test("a browser user ID is never used as identity", async () => {
  // Only the cookie names a user. A body and header claim is ignored.
  const { body, calls } = await call(
    "/api/apps/gmail/connect",
    testEnv(),
    {},
    {
      method: "POST",
      body: { userId: "user_attacker", composioUserId: "zorqen_user_attacker" },
      headers: { "x-user-id": "user_attacker" }
    }
  );
  assert.ok(body.includes("connect.composio.dev"));
  assert.equal(calls.create[0]?.userId, "zorqen_user_one");
  assert.ok(!JSON.stringify(calls).includes("user_attacker"));
});

// ── Configuration is server-side ──────────────────────────────────────

test("a missing API key returns a safe 503", async () => {
  const { response, body, calls } = await call(
    "/api/apps",
    testEnv({ COMPOSIO_API_KEY: "" }),
    {},
    { realClient: true }
  );
  assert.equal(response.status, 503);
  assert.ok(body.includes("not_configured"));
  assert.ok(!body.includes(COMPOSIO_API_KEY));
  assert.equal(calls.getMany.length, 0);
});

test("a missing toolkit allowlist returns a safe 503", async () => {
  const { response, body } = await call(
    "/api/apps",
    testEnv({ COMPOSIO_TOOLKITS: "" })
  );
  assert.equal(response.status, 503);
  assert.ok(!body.includes("gmail,slack"));
});

test("an invalid toolkit allowlist returns a safe 503", async () => {
  const { response, calls } = await call(
    "/api/apps",
    testEnv({ COMPOSIO_TOOLKITS: "gmail,,slack" })
  );
  assert.equal(response.status, 503);
  assert.equal(calls.getMany.length, 0);
});

// ── The catalogue is the allowlist ────────────────────────────────────

test("the app list returns only allowlisted apps", async () => {
  const { response, body } = await call("/api/apps", testEnv(), {
    catalogue: ["gmail", "slack", "github", "zendesk"]
  });
  assert.equal(response.status, 200);
  const data = JSON.parse(body) as {
    apps: Array<{ slug: string }>;
    connectEnabled: boolean;
  };
  assert.deepEqual(
    data.apps.map((app) => app.slug),
    ["gmail", "slack"]
  );
  assert.equal(data.connectEnabled, true);
});

test("connecting is reported closed when the verifier is missing", async () => {
  const { response, body } = await call(
    "/api/apps",
    testEnv({ COMPOSIO_OAUTH_VERIFIER_URL: "" })
  );
  assert.equal(response.status, 200);
  const data = JSON.parse(body) as { connectEnabled: boolean };
  assert.equal(data.connectEnabled, false);
});

test("a browser cannot connect an app outside the allowlist", async () => {
  const { response, body, calls } = await call(
    "/api/apps/github/connect",
    testEnv(),
    {},
    { method: "POST" }
  );
  assert.equal(response.status, 400);
  assert.ok(body.includes("unsupported_toolkit"));
  assert.equal(calls.list.length, 0);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.authorize.length, 0);
});

test("connecting is refused when verified completion is not configured", async () => {
  const { response, body, calls } = await call(
    "/api/apps/gmail/connect",
    testEnv({ COMPOSIO_OAUTH_VERIFIER_URL: "" }),
    {},
    { method: "POST" }
  );
  assert.equal(response.status, 503);
  assert.ok(body.includes("verifier_not_configured"));
  assert.equal(calls.create.length, 0);
  assert.equal(calls.authorize.length, 0);
});

test("a browser cannot disconnect an app outside the allowlist", async () => {
  const { response, calls } = await call(
    "/api/apps/github/disconnect",
    testEnv(),
    {
      accounts: [account("ca_gh", "zorqen_user_one", "github", "ACTIVE")]
    },
    { method: "POST" }
  );
  assert.equal(response.status, 400);
  assert.equal(calls.list.length, 0);
  assert.deepEqual(calls.deleted, []);
});

test("a connect request returns only the redirect URL", async () => {
  const { response, body } = await call(
    "/api/apps/gmail/connect",
    testEnv(),
    {},
    { method: "POST" }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(body), {
    slug: "gmail",
    redirectUrl: "https://connect.composio.dev/link/lk_test"
  });
  assert.ok(!body.includes(COMPOSIO_API_KEY));
  assert.ok(!body.includes("ca_"));
});

test("the provider callback URL is the configured verifier", async () => {
  const { calls } = await call(
    "/api/apps/gmail/connect",
    testEnv(),
    {},
    {
      method: "POST",
      body: { callbackUrl: "https://attacker.example/cb" }
    }
  );
  assert.equal(calls.authorize[0]?.callbackUrl, VERIFIER);
});

// ── User isolation and ownership ──────────────────────────────────────

test("two users see their own connection state", async () => {
  const options: FakeOptions = {
    accounts: [account("ca_a", "zorqen_user_a", "gmail", "ACTIVE")]
  };

  const first = await call("/api/apps", testEnv(), options, {
    cookie: await cookieFor("user_a")
  });
  const second = await call("/api/apps", testEnv(), options, {
    cookie: await cookieFor("user_b")
  });

  const read = (body: string) =>
    (JSON.parse(body) as { apps: Array<{ slug: string; state: string }> }).apps;
  assert.equal(
    read(first.body).find((app) => app.slug === "gmail")?.state,
    "connected"
  );
  assert.equal(
    read(second.body).find((app) => app.slug === "gmail")?.state,
    "not_connected"
  );
  assert.ok(!second.body.includes("ca_a"));
});

test("a pending connection is never reported as connected", async () => {
  const { body } = await call("/api/apps", testEnv(), {
    accounts: [account("ca_pending", "zorqen_user_one", "gmail", "INITIATED")]
  });
  const apps = (
    JSON.parse(body) as { apps: Array<{ slug: string; state: string }> }
  ).apps;
  assert.equal(apps.find((app) => app.slug === "gmail")?.state, "pending");
  assert.ok(!body.includes("ca_pending"));
});

test("a user cannot disconnect another user's account", async () => {
  const { response, calls, body } = await call(
    "/api/apps/gmail/disconnect",
    testEnv(),
    {
      accounts: [account("ca_victim", "zorqen_user_victim", "gmail", "ACTIVE")]
    },
    {
      method: "POST",
      body: { accountId: "ca_victim", userId: "user_victim" }
    }
  );

  assert.equal(response.status, 404);
  assert.ok(body.includes("not_connected"));
  assert.deepEqual(calls.list[0]?.userIds, ["zorqen_user_one"]);
  assert.deepEqual(calls.deleted, []);
});

test("a user can disconnect their own account", async () => {
  const { response, calls } = await call(
    "/api/apps/gmail/disconnect",
    testEnv(),
    {
      accounts: [account("ca_mine", "zorqen_user_one", "gmail", "ACTIVE")]
    },
    { method: "DELETE" }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(calls.deleted, ["ca_mine"]);
});

test("a user can cancel their own pending connection", async () => {
  const { response, calls } = await call(
    "/api/apps/gmail/disconnect",
    testEnv(),
    {
      accounts: [account("ca_pending", "zorqen_user_one", "gmail", "INITIATED")]
    },
    { method: "POST" }
  );

  assert.equal(response.status, 200);
  assert.deepEqual(calls.deleted, ["ca_pending"]);
});

// ── Safe failures ─────────────────────────────────────────────────────

test("a provider failure returns a safe error body", async () => {
  const { response, body } = await call("/api/apps", testEnv(), {
    fail: { list: "ak_live_leak upstream 500 stack" }
  });
  assert.equal(response.status, 502);
  assert.ok(body.includes("apps_failed"));
  for (const leak of ["ak_live_leak", "stack", "500"]) {
    assert.ok(!body.includes(leak), `leaked ${leak}`);
  }
});

test("a malformed slug encoding returns a controlled 400", async () => {
  const { response, body } = await call(
    "/api/apps/%E0%A4%A/connect",
    testEnv(),
    {},
    { method: "POST" }
  );
  assert.equal(response.status, 400);
  assert.ok(body.includes("invalid_request"));
});

test("unsupported methods are refused", async () => {
  const env = testEnv();
  for (const [path, method] of [
    ["/api/apps", "POST"],
    ["/api/apps/gmail/connect", "GET"],
    ["/api/apps/gmail/disconnect", "PUT"]
  ] as const) {
    const { response } = await call(path, env, {}, { method });
    assert.equal(response.status, 405, `${method} ${path}`);
  }
});

test("unknown paths are left to the rest of the Worker", async () => {
  const env = testEnv();
  const { client } = createFakeClient();
  for (const path of [
    "/api/apps/gmail",
    "/api/apps/a/b/c",
    "/api/applications"
  ]) {
    const request = new Request(`https://zorqen.example${path}`, {
      headers: { cookie: await cookieFor("user_one") }
    });
    const response = await handleAppsRequest(
      request,
      env,
      new URL(request.url),
      {
        createClient: () => client
      }
    );
    assert.equal(response, null, path);
  }
});

// ── Callback ──────────────────────────────────────────────────────────

function callbackLocation(response: Response): URLSearchParams {
  assert.equal(response.status, 303);
  const location = response.headers.get("location") ?? "";
  assert.ok(location.startsWith("/?"), `unexpected location ${location}`);
  return new URLSearchParams(location.slice(2));
}

const SESSION_URI = "https%3A%2F%2Fbackend.composio.dev%2Fsession%2Fabc";

test("the callback needs a verified session", async () => {
  const { response } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv(),
    {},
    { cookie: "" }
  );
  assert.equal(callbackLocation(response).get("result"), "signin");
});

test("a valid verifier URI connects the signed-in user", async () => {
  const { response, calls } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv(),
    {
      completedToolkit: "gmail",
      accounts: [account("ca_new", "zorqen_user_one", "gmail", "INITIALIZING")]
    }
  );

  const params = callbackLocation(response);
  assert.equal(params.get("result"), "connected");
  assert.equal(params.get("app"), "gmail");
  assert.deepEqual(calls.completed[0]?.userId, "zorqen_user_one");
});

test("the callback is refused when the verifier is not configured", async () => {
  const { response, calls } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv({ COMPOSIO_OAUTH_VERIFIER_URL: "" }),
    {
      completedToolkit: "gmail",
      accounts: [account("ca_new", "zorqen_user_one", "gmail", "INITIALIZING")]
    }
  );
  assert.equal(callbackLocation(response).get("result"), "error");
  assert.equal(calls.completed.length, 0);
});

test("a missing verifier URI creates nothing", async () => {
  const { response, calls } = await call(
    "/api/apps/callback?status=success&connected_account_id=ca_guess&user_id=user_x",
    testEnv(),
    {
      completedToolkit: "gmail",
      accounts: [account("ca_new", "zorqen_user_one", "gmail", "INITIALIZING")]
    }
  );
  assert.equal(callbackLocation(response).get("result"), "error");
  assert.equal(calls.completed.length, 0);
  assert.equal(calls.deleted.length, 0);
});

test("a replayed callback is refused", async () => {
  const uri = "https://backend.composio.dev/session/abc";
  const { response } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv(),
    {
      completedToolkit: "gmail",
      accounts: [account("ca_new", "zorqen_user_one", "gmail", "INITIALIZING")],
      usedSessionUris: [uri]
    }
  );
  assert.equal(callbackLocation(response).get("result"), "error");
});

test("an expired verifier URI reports an error without detail", async () => {
  const { response } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv(),
    { fail: { completeAuth: "404 expired for zorqen_user_victim" } }
  );
  const params = callbackLocation(response);
  assert.equal(params.get("result"), "error");
  assert.ok(!params.toString().includes("victim"));
});

test("a callback identity mismatch never reports success", async () => {
  // No pending connection for this user: the provider refuses the redemption.
  const { response, calls } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv(),
    { completedToolkit: "gmail" }
  );
  assert.equal(callbackLocation(response).get("result"), "error");
  assert.equal(calls.completed[0]?.userId, "zorqen_user_one");
});

test("a callback for an app outside the allowlist is refused", async () => {
  const { response } = await call(
    `/api/apps/callback?session_uri=${SESSION_URI}`,
    testEnv(),
    {
      completedToolkit: "github",
      accounts: [account("ca_gh", "zorqen_user_one", "github", "INITIALIZING")]
    }
  );
  assert.equal(callbackLocation(response).get("result"), "unsupported");
});
