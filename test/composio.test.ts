import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALLOWED_META_TOOLS,
  ComposioSetupError,
  EXCLUDED_META_TOOLS,
  allowlistFromEnv,
  appStateFor,
  assertAllowedToolkit,
  completeAppAuth,
  composioUserId,
  createComposioClient,
  createUserSession,
  disconnectApp,
  filterAllowedMetaTools,
  isVerifierConfigured,
  listAppsForUser,
  loadMetaToolsForUser,
  parseToolkitAllowlist,
  requireVerifierUrl,
  sessionConfig,
  startAppConnection
} from "../src/composio.ts";
import { isVerifiedClerkUserId } from "../src/auth.ts";
import { createFakeClient, defaultMetaTools } from "./fake-composio.ts";

// ── Helpers ───────────────────────────────────────────────────────────

type EnvLike = Pick<
  Env,
  "COMPOSIO_API_KEY" | "COMPOSIO_TOOLKITS" | "COMPOSIO_OAUTH_VERIFIER_URL"
>;

const ORIGIN = "https://zorqen.example";
const VERIFIER = `${ORIGIN}/api/apps/callback`;

const env = (toolkits?: string, overrides: Partial<EnvLike> = {}): EnvLike => ({
  COMPOSIO_API_KEY: "ak_test_key",
  COMPOSIO_TOOLKITS: toolkits,
  COMPOSIO_OAUTH_VERIFIER_URL: VERIFIER,
  ...overrides
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(
      error instanceof ComposioSetupError,
      "expected ComposioSetupError"
    );
    return error.code;
  }
  assert.fail("expected a thrown error");
}

async function asyncCodeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    assert.ok(
      error instanceof ComposioSetupError,
      "expected ComposioSetupError"
    );
    return error.code;
  }
  assert.fail("expected a thrown error");
}

// ── Allowlist ─────────────────────────────────────────────────────────

test("parses a valid allowlist", () => {
  assert.deepEqual(parseToolkitAllowlist("gmail,slack,github"), [
    "gmail",
    "slack",
    "github"
  ]);
});

test("trims whitespace, lowercases and removes duplicates", () => {
  assert.deepEqual(parseToolkitAllowlist("  Gmail , slack , GITHUB , gmail "), [
    "gmail",
    "slack",
    "github"
  ]);
});

test("rejects malformed slugs and fails closed", () => {
  for (const bad of [
    "gmail,slack!",
    "gmail,,slack",
    "gmail,../etc",
    "gmail, sl ack",
    "9mail",
    "gmail,<script>"
  ]) {
    assert.equal(
      codeOf(() => parseToolkitAllowlist(bad)),
      "invalid_allowlist",
      `expected rejection for ${JSON.stringify(bad)}`
    );
  }
});

test("rejects an empty or missing allowlist", () => {
  for (const empty of [undefined, "", "   ", ",", " , "]) {
    const code = codeOf(() => parseToolkitAllowlist(empty));
    assert.ok(
      code === "not_configured" || code === "invalid_allowlist",
      `unexpected code ${code}`
    );
  }
  assert.equal(
    codeOf(() => allowlistFromEnv({ COMPOSIO_TOOLKITS: undefined })),
    "not_configured"
  );
  assert.deepEqual(allowlistFromEnv({ COMPOSIO_TOOLKITS: "github" }), [
    "github"
  ]);
});

test("a toolkit must be in the current allowlist", () => {
  assert.equal(assertAllowedToolkit(env("gmail,slack"), " Gmail "), "gmail");
  for (const bad of ["github", "", "gmail/slack", 42, null, undefined]) {
    assert.equal(
      codeOf(() => assertAllowedToolkit(env("gmail,slack"), bad)),
      "unsupported_toolkit",
      `expected rejection for ${JSON.stringify(bad)}`
    );
  }
  assert.equal(
    codeOf(() => assertAllowedToolkit(env(undefined), "gmail")),
    "not_configured"
  );
});

// ── Verifier configuration ────────────────────────────────────────────

test("a configured verifier must be this Worker's callback URL", () => {
  assert.equal(requireVerifierUrl(env("gmail"), ORIGIN), VERIFIER);
  assert.equal(isVerifierConfigured(env("gmail"), ORIGIN), true);
});

test("a missing or wrong verifier fails closed", () => {
  const bad: Array<string | undefined> = [
    undefined,
    "",
    "   ",
    "http://zorqen.example/api/apps/callback",
    "https://zorqen.example/api/apps/callback?x=1",
    "https://zorqen.example/api/apps/other",
    "https://other.example/api/apps/callback",
    "not a url"
  ];
  for (const value of bad) {
    const candidate = env("gmail", { COMPOSIO_OAUTH_VERIFIER_URL: value });
    assert.equal(
      codeOf(() => requireVerifierUrl(candidate, ORIGIN)),
      "verifier_not_configured",
      `expected rejection for ${JSON.stringify(value)}`
    );
    assert.equal(isVerifierConfigured(candidate, ORIGIN), false);
  }
});

// ── API key and client ────────────────────────────────────────────────

test("missing API key fails closed", () => {
  assert.equal(
    codeOf(() =>
      createComposioClient({
        COMPOSIO_API_KEY: undefined as unknown as string
      })
    ),
    "not_configured"
  );
  assert.equal(
    codeOf(() => createComposioClient({ COMPOSIO_API_KEY: "   " })),
    "not_configured"
  );
});

// ── Identity ──────────────────────────────────────────────────────────

test("derives a namespaced Composio identity from the Clerk user", () => {
  assert.equal(composioUserId("user_2abcDEF123"), "zorqen_user_2abcDEF123");
});

test("keeps a hyphenated Clerk identity unchanged", () => {
  assert.equal(composioUserId("user-1"), "zorqen_user-1");
  assert.equal(composioUserId("user_2ab-cd_9-X"), "zorqen_user_2ab-cd_9-X");
});

test("rejects an invalid or empty Clerk identity", () => {
  for (const bad of [
    "",
    "   ",
    " user_one",
    "user_one ",
    "user 1",
    "user$1",
    "user.1",
    "user/1",
    "user:1",
    "user\u20141",
    "a".repeat(200),
    "a".repeat(192)
  ]) {
    assert.equal(
      codeOf(() => composioUserId(bad)),
      "invalid_identity"
    );
  }
});

test("accepts exactly the IDs the chat mapping accepts", () => {
  // One canonical rule: the two layers must agree on every case, and the
  // accepted value must reach Composio unchanged.
  const cases = [
    "user_1",
    "user-1",
    "user_a-b_C",
    "-",
    "_",
    "a".repeat(191),
    "a".repeat(192),
    "",
    " ",
    " user_1",
    "user_1 ",
    "user_1\n",
    "user.1",
    "user/1",
    "user:1",
    "user\u20141",
    "user\u00e91",
    "user\u00001"
  ];
  for (const value of cases) {
    const chatAccepts = isVerifiedClerkUserId(value);
    let composioAccepts = true;
    try {
      composioUserId(value);
    } catch {
      composioAccepts = false;
    }
    assert.equal(composioAccepts, chatAccepts, JSON.stringify(value));
    if (chatAccepts) {
      assert.equal(composioUserId(value), `zorqen_${value}`);
    }
  }
});

test("hyphen and underscore never collapse in Composio identities", () => {
  const ids = ["user-a", "user_a", "user-a_b", "user_a-b", "userab"];
  const names = ids.map((id) => composioUserId(id));
  assert.equal(new Set(names).size, ids.length);
  for (const [index, id] of ids.entries()) {
    assert.equal(names[index], `zorqen_${id}`);
  }
});

test("two Clerk users produce two different Composio identities", () => {
  const first = composioUserId("user_alpha");
  const second = composioUserId("user_beta");
  assert.notEqual(first, second);
  assert.equal(first, "zorqen_user_alpha");
  assert.equal(second, "zorqen_user_beta");
});

// ── Session scope and isolation ───────────────────────────────────────

test("session config uses the allowlist and disables the sandbox", () => {
  const config = sessionConfig(["gmail", "slack"]);
  assert.deepEqual(config.toolkits, ["gmail", "slack"]);
  assert.deepEqual(config.sandbox, { enable: false });
  assert.equal(config.preload, undefined);
  assert.deepEqual(config.manageConnections, {
    enable: true,
    waitForConnections: false
  });
});

test("a permitted write session exposes only its exact action and does not add a Composio approval gate", () => {
  const config = sessionConfig(["gmail"], {
    toolkits: ["gmail"],
    tools: { gmail: { enable: ["GMAIL_SEND_EMAIL"] } }
  });

  assert.deepEqual(config.toolkits, ["gmail"]);
  assert.deepEqual(config.tools, {
    gmail: { enable: ["GMAIL_SEND_EMAIL"] }
  });
  assert.equal(JSON.stringify(config).includes("requireApproval"), false);
  assert.equal(JSON.stringify(config).includes("require_approval"), false);
  assert.deepEqual(config.sandbox, { enable: false });
});

test("each user gets a session under their own identity only", async () => {
  const { client, calls } = createFakeClient();
  await createUserSession(client, "user_one", env("gmail"));
  await createUserSession(client, "user_two", env("gmail"));

  assert.equal(calls.create.length, 2);
  assert.equal(calls.create[0]?.userId, "zorqen_user_one");
  assert.equal(calls.create[1]?.userId, "zorqen_user_two");
  assert.notEqual(calls.create[0]?.userId, calls.create[1]?.userId);
  // The allowlist comes from the environment, never from a caller argument.
  assert.deepEqual(calls.create[0]?.config.toolkits, ["gmail"]);
});

test("a missing allowlist stops session creation before any API call", async () => {
  const { client, calls } = createFakeClient();
  assert.equal(
    await asyncCodeOf(() => createUserSession(client, "user_one", env())),
    "not_configured"
  );
  assert.equal(calls.create.length, 0);
});

test("an invalid identity never reaches the API", async () => {
  const { client, calls } = createFakeClient();
  assert.equal(
    await asyncCodeOf(() => createUserSession(client, "bad id", env("gmail"))),
    "invalid_identity"
  );
  assert.equal(calls.create.length, 0);
});

test("reuses a session for the same user and scope", async () => {
  const { client, calls } = createFakeClient();
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    },
    delete: async (key: string) => {
      values.delete(key);
    }
  };

  const first = await createUserSession(
    client,
    "user_one",
    env("gmail"),
    {},
    store
  );
  const second = await createUserSession(
    client,
    "user_one",
    env("gmail"),
    {},
    store
  );

  assert.equal(calls.create.length, 1);
  assert.deepEqual(calls.use, ["session_test"]);
  assert.equal(first.session, second.session);
});

test("concurrent requests create only one session for the same scope", async () => {
  const { client, calls } = createFakeClient();
  const values = new Map<string, string>();
  const locks = new Map<string, Promise<void>>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
    withLock: async <T>(key: string, operation: () => Promise<T>) => {
      const previous = locks.get(key);
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      locks.set(key, current);
      await previous;
      try {
        return await operation();
      } finally {
        release();
        if (locks.get(key) === current) locks.delete(key);
      }
    }
  };

  const results = await Promise.all([
    createUserSession(client, "user_one", env("gmail"), {}, store),
    createUserSession(client, "user_one", env("gmail"), {}, store)
  ]);

  assert.equal(calls.create.length, 1);
  assert.deepEqual(calls.use, ["session_test"]);
  assert.equal(results[0]?.session, results[1]?.session);
});

test("isolates sessions by action scope", async () => {
  const { client, calls } = createFakeClient();
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    },
    delete: async (key: string) => {
      values.delete(key);
    }
  };

  await createUserSession(
    client,
    "user_one",
    env("gmail,github"),
    {
      toolkits: ["gmail"],
      tools: { gmail: { enable: ["GMAIL_FETCH_EMAILS"] } }
    },
    store
  );
  await createUserSession(
    client,
    "user_one",
    env("gmail,github"),
    {
      toolkits: ["github"],
      tools: { github: { enable: ["GITHUB_LIST_BRANCHES"] } }
    },
    store
  );

  assert.equal(calls.create.length, 2);
  assert.equal(calls.use.length, 0);
});

test("isolates sessions after allowlist changes", async () => {
  const { client, calls } = createFakeClient();
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    },
    delete: async (key: string) => {
      values.delete(key);
    }
  };
  const access = {
    toolkits: ["gmail"],
    tools: { gmail: { enable: ["GMAIL_FETCH_EMAILS"] } }
  };

  await createUserSession(
    client,
    "user_one",
    env("gmail,github"),
    access,
    store
  );
  await createUserSession(client, "user_one", env("github"), access, store);

  assert.equal(calls.create.length, 2);
  assert.equal(calls.use.length, 0);
});

test("replaces a stored session when Composio reports it missing", async () => {
  const { client, calls } = createFakeClient({
    missingSessionIds: ["session_gone"]
  });
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    },
    delete: async (key: string) => {
      values.delete(key);
    }
  };

  const first = await createUserSession(
    client,
    "user_one",
    env("gmail"),
    {},
    store
  );
  assert.equal(first.session.sessionId, "session_test");
  const key = [...values.keys()][0];
  assert.ok(key);
  values.set(key, "session_gone");

  const recovered = await createUserSession(
    client,
    "user_one",
    env("gmail"),
    {},
    store
  );

  assert.deepEqual(calls.use, ["session_gone"]);
  assert.equal(calls.create.length, 2);
  assert.equal(recovered.session.sessionId, "session_test");
  assert.equal(values.get(key), "session_test");
});

test("does not replace a stored session for non-404 provider failures", async () => {
  const { client, calls } = createFakeClient({
    missingSessionIds: ["session_unavailable"],
    missingSessionStatus: 503
  });
  const values = new Map<string, string>();
  const store = {
    get: async (key: string) => values.get(key),
    put: async (key: string, sessionId: string) => {
      values.set(key, sessionId);
    },
    delete: async (key: string) => {
      values.delete(key);
    }
  };
  await createUserSession(client, "user_one", env("gmail"), {}, store);
  const key = [...values.keys()][0];
  assert.ok(key);
  values.set(key, "session_unavailable");

  await assert.rejects(
    () => createUserSession(client, "user_one", env("gmail"), {}, store),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "session_failed"
  );

  assert.equal(calls.create.length, 1);
  assert.equal(values.get(key), "session_unavailable");
});

test("session creation failures are safe and typed", async () => {
  const { client } = createFakeClient({
    fail: { create: "upstream 500 detail" }
  });
  try {
    await createUserSession(client, "user_one", env("gmail"));
    assert.fail("expected a thrown error");
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    assert.equal(error.code, "session_failed");
    assert.ok(!error.message.includes("upstream"));
    assert.ok(!error.message.includes("500"));
  }
});

// ── Meta-tool filtering ───────────────────────────────────────────────

test("keeps the four permitted meta-tools", () => {
  const filtered = filterAllowedMetaTools(defaultMetaTools());
  assert.deepEqual(Object.keys(filtered), [...ALLOWED_META_TOOLS]);
});

test("drops the remote shell and workbench tools", () => {
  const filtered = filterAllowedMetaTools(
    defaultMetaTools({
      [EXCLUDED_META_TOOLS[0]]: { description: "remote bash" },
      [EXCLUDED_META_TOOLS[1]]: { description: "remote workbench" }
    })
  );

  for (const excluded of EXCLUDED_META_TOOLS) {
    assert.equal(Object.hasOwn(filtered, excluded), false, excluded);
  }
  assert.equal(Object.keys(filtered).length, 4);
});

test("drops unknown tools instead of passing them through", () => {
  const filtered = filterAllowedMetaTools(
    defaultMetaTools({ COMPOSIO_UNKNOWN_TOOL: { description: "unknown" } })
  );
  assert.equal(Object.hasOwn(filtered, "COMPOSIO_UNKNOWN_TOOL"), false);
  assert.equal(Object.keys(filtered).length, 4);
});

test("fails closed when a permitted meta-tool is missing", () => {
  const partial = defaultMetaTools();
  delete (partial as Record<string, unknown>).COMPOSIO_MULTI_EXECUTE_TOOL;
  assert.equal(
    codeOf(() => filterAllowedMetaTools(partial)),
    "tools_unavailable"
  );
});

test("fails closed when the tool list is empty", () => {
  assert.equal(
    codeOf(() => filterAllowedMetaTools({})),
    "tools_unavailable"
  );
});

test("loads tools for one user and returns only approved names", async () => {
  const { client, calls } = createFakeClient({
    metaTools: defaultMetaTools({
      COMPOSIO_REMOTE_BASH_TOOL: { description: "remote bash" }
    })
  });

  const result = await loadMetaToolsForUser(client, "user_one", env("gmail"));
  assert.equal(result.userId, "zorqen_user_one");
  assert.deepEqual(Object.keys(result.tools), [...ALLOWED_META_TOOLS]);
  assert.equal(calls.create[0]?.userId, "zorqen_user_one");
});

// ── Connection state mapping ──────────────────────────────────────────

test("maps every provider status to an honest card state", () => {
  assert.equal(appStateFor("ACTIVE", false), "connected");
  assert.equal(appStateFor("INITIATED", false), "pending");
  assert.equal(appStateFor("INITIALIZING", false), "pending");
  assert.equal(appStateFor("FAILED", false), "attention");
  assert.equal(appStateFor("EXPIRED", false), "attention");
  assert.equal(appStateFor("REVOKED", false), "attention");
  assert.equal(appStateFor(undefined, false), "not_connected");
  assert.equal(appStateFor(undefined, true), "no_auth");
});

// ── Apps catalogue ────────────────────────────────────────────────────

test("lists allowlisted apps with real connection state only", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_1",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      },
      {
        id: "ca_2",
        userId: "zorqen_user_one",
        toolkit: "slack",
        status: "INITIATED"
      }
    ]
  });

  const apps = await listAppsForUser(
    client,
    "user_one",
    env("gmail,slack,github")
  );
  assert.deepEqual(
    apps.map((app) => [app.slug, app.state]),
    [
      ["gmail", "connected"],
      ["slack", "pending"],
      ["github", "not_connected"]
    ]
  );
  assert.equal(apps[0]?.authRequired, true);
  assert.ok(apps[0]?.description.includes("test app"));
  // The status lookup is scoped to the server-derived user.
  assert.deepEqual(calls.list[0]?.userIds, ["zorqen_user_one"]);
  assert.deepEqual(calls.list[0]?.toolkitSlugs, ["gmail", "slack", "github"]);
});

test("two Clerk users get isolated connection lists", async () => {
  const { client } = createFakeClient({
    accounts: [
      {
        id: "ca_a",
        userId: "zorqen_user_a",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });

  const first = await listAppsForUser(client, "user_a", env("gmail"));
  const second = await listAppsForUser(client, "user_b", env("gmail"));
  assert.equal(first[0]?.state, "connected");
  assert.equal(second[0]?.state, "not_connected");
});

test("an account for a toolkit outside the allowlist is ignored", async () => {
  const { client } = createFakeClient({
    accounts: [
      {
        id: "ca_gh",
        userId: "zorqen_user_one",
        toolkit: "github",
        status: "ACTIVE"
      }
    ]
  });

  const apps = await listAppsForUser(client, "user_one", env("gmail"));
  assert.deepEqual(
    apps.map((app) => app.slug),
    ["gmail"]
  );
  assert.equal(apps[0]?.state, "not_connected");
});

test("the strongest state wins when one app has several accounts", async () => {
  const { client } = createFakeClient({
    accounts: [
      {
        id: "ca_1",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "FAILED"
      },
      {
        id: "ca_2",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });

  const apps = await listAppsForUser(client, "user_one", env("gmail"));
  assert.equal(apps[0]?.state, "connected");
});

test("no-auth apps are listed as ready to use", async () => {
  const { client } = createFakeClient({ noAuth: ["gmail"] });
  const apps = await listAppsForUser(client, "user_one", env("gmail"));
  assert.equal(apps[0]?.state, "no_auth");
  assert.equal(apps[0]?.authRequired, false);
});

test("the app list fails closed without an allowlist or key", async () => {
  const { client, calls } = createFakeClient();
  assert.equal(
    await asyncCodeOf(() => listAppsForUser(client, "user_one", env())),
    "not_configured"
  );
  assert.equal(
    await asyncCodeOf(() => listAppsForUser(client, "bad id", env("gmail"))),
    "invalid_identity"
  );
  assert.equal(calls.getMany.length, 0);
  assert.equal(calls.list.length, 0);
});

test("an allowlisted app missing from the catalogue fails closed", async () => {
  const { client } = createFakeClient({ catalogue: ["gmail"] });
  assert.equal(
    await asyncCodeOf(() =>
      listAppsForUser(client, "user_one", env("gmailzendesk"))
    ),
    "unsupported_toolkit"
  );
});

test("a provider failure in the app list is safe and typed", async () => {
  const { client } = createFakeClient({ fail: { list: "upstream 500 leak" } });
  try {
    await listAppsForUser(client, "user_one", env("gmail"));
    assert.fail("expected a thrown error");
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    assert.equal(error.code, "apps_failed");
    assert.ok(!error.message.includes("upstream"));
  }
});

test("the app list carries no identifiers or tokens", async () => {
  const { client } = createFakeClient({
    accounts: [
      {
        id: "ca_secret",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });

  const apps = await listAppsForUser(client, "user_one", env("gmail"));
  const text = JSON.stringify(apps);
  for (const leak of [
    "ca_secret",
    "auth_config_internal",
    "secret_token",
    "zorqen_user_one",
    "ak_test_key"
  ]) {
    assert.equal(text.includes(leak), false, `leaked ${leak}`);
  }
  assert.deepEqual(Object.keys(apps[0] ?? {}).sort(), [
    "authRequired",
    "description",
    "name",
    "slug",
    "state"
  ]);
});

// ── Connect ───────────────────────────────────────────────────────────

test("starts a hosted sign-in for an allowlisted app", async () => {
  const { client, calls } = createFakeClient();
  const result = await startAppConnection(
    client,
    "user_one",
    "gmail",
    env("gmail"),
    ORIGIN
  );

  assert.equal(result.slug, "gmail");
  assert.equal(result.redirectUrl, "https://connect.composio.dev/link/lk_test");
  assert.equal(calls.create[0]?.userId, "zorqen_user_one");
  assert.deepEqual(calls.authorize, [
    {
      toolkit: "gmail",
      callbackUrl: "https://zorqen.example/api/apps/callback"
    }
  ]);
});

test("an app outside the allowlist never starts a sign-in", async () => {
  const { client, calls } = createFakeClient();
  assert.equal(
    await asyncCodeOf(() =>
      startAppConnection(client, "user_one", "github", env("gmail"), ORIGIN)
    ),
    "unsupported_toolkit"
  );
  assert.equal(calls.create.length, 0);
  assert.equal(calls.authorize.length, 0);
});

test("the session itself refuses an app outside the allowlist", async () => {
  // Guard against a future change that drops the local check: the session
  // created by the server still rejects the toolkit.
  const { client, calls } = createFakeClient();
  const { session } = await createUserSession(client, "user_one", env("gmail"));
  await assert.rejects(() => session.authorize("github"));
  assert.deepEqual(calls.create[0]?.config.toolkits, ["gmail"]);
});

test("a non-https or missing link fails closed", async () => {
  for (const redirectUrl of [
    null,
    "",
    "http://connect.composio.dev/x",
    "javascript:alert(1)"
  ]) {
    const { client } = createFakeClient({ redirectUrl });
    assert.equal(
      await asyncCodeOf(() =>
        startAppConnection(client, "user_one", "gmail", env("gmail"), ORIGIN)
      ),
      "connect_failed"
    );
  }
});

test("a provider failure while connecting is safe and typed", async () => {
  const { client } = createFakeClient({
    fail: { authorize: "token=abc leaked" }
  });
  try {
    await startAppConnection(client, "user_one", "gmail", env("gmail"), ORIGIN);
    assert.fail("expected a thrown error");
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    assert.equal(error.code, "connect_failed");
    assert.ok(!error.message.includes("token"));
  }
});

// ── Disconnect ────────────────────────────────────────────────────────

test("disconnects the account found for this user only", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_a",
        userId: "zorqen_user_a",
        toolkit: "gmail",
        status: "ACTIVE"
      },
      {
        id: "ca_b",
        userId: "zorqen_user_b",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });

  const result = await disconnectApp(client, "user_a", "gmail", env("gmail"));
  assert.equal(result.slug, "gmail");
  assert.deepEqual(calls.list[0]?.userIds, ["zorqen_user_a"]);
  assert.deepEqual(calls.deleted, ["ca_a"]);
});

test("another user's account id never reaches a delete call", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_b",
        userId: "zorqen_user_b",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });

  assert.equal(
    await asyncCodeOf(() =>
      disconnectApp(client, "user_a", "ca_b", env("gmail"))
    ),
    "unsupported_toolkit"
  );
  assert.equal(calls.list.length, 0);
  assert.deepEqual(calls.deleted, []);
});

test("disconnecting an app that is not connected is refused", async () => {
  const { client, calls } = createFakeClient();
  assert.equal(
    await asyncCodeOf(() =>
      disconnectApp(client, "user_one", "gmail", env("gmail"))
    ),
    "not_connected"
  );
  assert.deepEqual(calls.deleted, []);
});

test("an app outside the allowlist is never disconnected", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_gh",
        userId: "zorqen_user_one",
        toolkit: "github",
        status: "ACTIVE"
      }
    ]
  });
  assert.equal(
    await asyncCodeOf(() =>
      disconnectApp(client, "user_one", "github", env("gmail"))
    ),
    "unsupported_toolkit"
  );
  assert.equal(calls.list.length, 0);
  assert.deepEqual(calls.deleted, []);
});

test("a provider failure while disconnecting is safe and typed", async () => {
  const { client } = createFakeClient({
    accounts: [
      {
        id: "ca_a",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ],
    fail: { delete: "internal stack trace" }
  });
  try {
    await disconnectApp(client, "user_one", "gmail", env("gmail"));
    assert.fail("expected a thrown error");
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    assert.equal(error.code, "disconnect_failed");
    assert.ok(!error.message.includes("stack"));
  }
});

// ── Verifier redemption ───────────────────────────────────────────────

test("redeems a verifier URI for the signed-in user", async () => {
  const { client, calls } = createFakeClient({
    completedToolkit: "gmail",
    accounts: [
      {
        id: "ca_pending",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "INITIALIZING"
      }
    ]
  });
  const result = await completeAppAuth(
    client,
    "user_one",
    "https://backend.composio.dev/api/v3/session/abc123",
    env("gmail"),
    ORIGIN
  );

  assert.equal(result.slug, "gmail");
  assert.deepEqual(calls.completed, [
    {
      userId: "zorqen_user_one",
      sessionUri: "https://backend.composio.dev/api/v3/session/abc123"
    }
  ]);
});

test("an invalid or empty verifier URI never reaches the API", async () => {
  const { client, calls } = createFakeClient();
  for (const bad of [undefined, "", "  ", "short", 42, "x".repeat(3000)]) {
    assert.equal(
      await asyncCodeOf(() =>
        completeAppAuth(client, "user_one", bad, env("gmail"), ORIGIN)
      ),
      "callback_failed"
    );
  }
  assert.equal(calls.completed.length, 0);
});

test("an expired verifier URI reports a safe callback failure", async () => {
  const { client } = createFakeClient({
    fail: { completeAuth: "404 session expired for user zorqen_other" }
  });
  try {
    await completeAppAuth(
      client,
      "user_one",
      "https://backend.composio.dev/api/v3/session/expired",
      env("gmail"),
      ORIGIN
    );
    assert.fail("expected a thrown error");
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    assert.equal(error.code, "callback_failed");
    assert.ok(!error.message.includes("zorqen_other"));
  }
});

test("a verifier URI for a toolkit outside the allowlist is refused", async () => {
  const { client } = createFakeClient({
    completedToolkit: "github",
    accounts: [
      {
        id: "ca_gh",
        userId: "zorqen_user_one",
        toolkit: "github",
        status: "INITIALIZING"
      }
    ]
  });
  assert.equal(
    await asyncCodeOf(() =>
      completeAppAuth(
        client,
        "user_one",
        "https://backend.composio.dev/api/v3/session/abc123",
        env("gmail"),
        ORIGIN
      )
    ),
    "unsupported_toolkit"
  );
});

// ── Verified completion is mandatory ──────────────────────────────────

test("connecting is refused when the verifier is missing", async () => {
  for (const value of [
    undefined,
    "",
    "http://zorqen.example/api/apps/callback"
  ]) {
    const { client, calls } = createFakeClient();
    const candidate = env("gmail", { COMPOSIO_OAUTH_VERIFIER_URL: value });
    assert.equal(
      await asyncCodeOf(() =>
        startAppConnection(client, "user_one", "gmail", candidate, ORIGIN)
      ),
      "verifier_not_configured"
    );
    assert.equal(calls.list.length, 0);
    assert.equal(calls.create.length, 0);
    assert.equal(calls.authorize.length, 0);
  }
});

test("completion is refused when the verifier is missing", async () => {
  const { client, calls } = createFakeClient({ completedToolkit: "gmail" });
  const candidate = env("gmail", { COMPOSIO_OAUTH_VERIFIER_URL: undefined });
  assert.equal(
    await asyncCodeOf(() =>
      completeAppAuth(
        client,
        "user_one",
        "https://backend.composio.dev/api/v3/session/abc123",
        candidate,
        ORIGIN
      )
    ),
    "verifier_not_configured"
  );
  assert.equal(calls.completed.length, 0);
});

test("a new link removes this user's stale pending accounts", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_pending",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "INITIATED"
      },
      {
        id: "ca_failed",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "FAILED"
      },
      {
        id: "ca_other",
        userId: "zorqen_user_two",
        toolkit: "gmail",
        status: "INITIATED"
      }
    ]
  });

  await startAppConnection(client, "user_one", "gmail", env("gmail"), ORIGIN);
  assert.deepEqual(calls.deleted.sort(), ["ca_failed", "ca_pending"]);
  assert.equal(calls.authorize.length, 1);
});

test("an already connected app is not linked a second time", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_live",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });

  assert.equal(
    await asyncCodeOf(() =>
      startAppConnection(client, "user_one", "gmail", env("gmail"), ORIGIN)
    ),
    "already_connected"
  );
  assert.deepEqual(calls.deleted, []);
  assert.equal(calls.authorize.length, 0);
});

test("a verifier URI that belongs to another user is refused", async () => {
  const { client, calls } = createFakeClient({ completedToolkit: "gmail" });
  // No pending account for this user: the provider refuses the redemption.
  assert.equal(
    await asyncCodeOf(() =>
      completeAppAuth(
        client,
        "user_one",
        "https://backend.composio.dev/api/v3/session/other-user",
        env("gmail"),
        ORIGIN
      )
    ),
    "callback_failed"
  );
  assert.equal(calls.completed.length, 1);
});

test("a replayed verifier URI is refused", async () => {
  const uri = "https://backend.composio.dev/api/v3/session/abc123";
  const accounts = [
    {
      id: "ca_pending",
      userId: "zorqen_user_one",
      toolkit: "gmail",
      status: "INITIATED"
    }
  ];
  const first = createFakeClient({ accounts: [...accounts] });
  await completeAppAuth(first.client, "user_one", uri, env("gmail"), ORIGIN);

  const second = createFakeClient({
    accounts: [...accounts],
    usedSessionUris: [uri]
  });
  assert.equal(
    await asyncCodeOf(() =>
      completeAppAuth(second.client, "user_one", uri, env("gmail"), ORIGIN)
    ),
    "callback_failed"
  );
});

// ── Second ownership check on revoke ──────────────────────────────────

test("an active account must also appear in this user's session", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_live",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ],
    sessionActiveAccountId: "ca_someone_else"
  });

  assert.equal(
    await asyncCodeOf(() =>
      disconnectApp(client, "user_one", "gmail", env("gmail"))
    ),
    "disconnect_failed"
  );
  assert.deepEqual(calls.deleted, []);
  assert.deepEqual(calls.sessionToolkits, [["gmail"]]);
});

test("a pending account can be cancelled without a session entry", async () => {
  const { client, calls } = createFakeClient({
    accounts: [
      {
        id: "ca_pending",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "INITIATED"
      }
    ]
  });

  await disconnectApp(client, "user_one", "gmail", env("gmail"));
  assert.deepEqual(calls.deleted, ["ca_pending"]);
  assert.deepEqual(calls.sessionToolkits, []);
});
