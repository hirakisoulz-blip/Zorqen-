import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALLOWED_META_TOOLS,
  ComposioSetupError,
  composioUserId,
  createComposioClient,
  createUserSession,
  EXCLUDED_META_TOOLS,
  filterAllowedMetaTools,
  allowlistFromEnv,
  loadMetaToolsForUser,
  parseToolkitAllowlist,
  readToolkitSummaries,
  sessionConfig
} from "../src/composio.ts";

// ── Helpers ───────────────────────────────────────────────────────────

type Client = Parameters<typeof createUserSession>[0];
type Session = Parameters<typeof readToolkitSummaries>[0];

function metaTools(overrides: Record<string, unknown> = {}) {
  return {
    COMPOSIO_SEARCH_TOOLS: { description: "search" },
    COMPOSIO_GET_TOOL_SCHEMAS: { description: "schemas" },
    COMPOSIO_MANAGE_CONNECTIONS: { description: "connections" },
    COMPOSIO_MULTI_EXECUTE_TOOL: { description: "execute" },
    ...overrides
  };
}

interface FakeCall {
  userId: string;
  config: Record<string, unknown>;
}

function fakeClient(options?: {
  tools?: Record<string, unknown>;
  toolkitItems?: Array<Record<string, unknown>>;
}) {
  const calls: FakeCall[] = [];
  const session = {
    tools: async () => options?.tools ?? metaTools(),
    toolkits: async () => ({
      items: options?.toolkitItems ?? [],
      cursor: undefined,
      totalPages: 1
    })
  };
  const client = {
    create: async (userId: string, config: Record<string, unknown>) => {
      calls.push({ userId, config });
      return session;
    }
  };
  return { client: client as unknown as Client, calls };
}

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

// ── API key and client ────────────────────────────────────────────────

test("missing API key fails closed", () => {
  assert.equal(
    codeOf(() => createComposioClient({ COMPOSIO_API_KEY: undefined })),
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

test("rejects an invalid or empty Clerk identity", () => {
  for (const bad of ["", "   ", "user 1", "user$1", "a".repeat(200)]) {
    assert.equal(
      codeOf(() => composioUserId(bad)),
      "invalid_identity"
    );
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

test("each user gets a session under their own identity only", async () => {
  const { client, calls } = fakeClient();
  await createUserSession(client, "user_one", ["gmail"]);
  await createUserSession(client, "user_two", ["gmail"]);

  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.userId, "zorqen_user_one");
  assert.equal(calls[1]?.userId, "zorqen_user_two");
  assert.notEqual(calls[0]?.userId, calls[1]?.userId);
  // The allowlist always comes from the server, never from a caller of the
  // browser session.
  assert.deepEqual(calls[0]?.config.toolkits, ["gmail"]);
});

test("an invalid identity never reaches the API", async () => {
  const { client, calls } = fakeClient();
  assert.equal(
    await asyncCodeOf(() => createUserSession(client, "bad id", ["gmail"])),
    "invalid_identity"
  );
  assert.equal(calls.length, 0);
});

test("session creation failures are safe and typed", async () => {
  const client = {
    create: async () => {
      throw new Error("upstream 500 with internal detail");
    }
  } as unknown as Client;

  try {
    await createUserSession(client, "user_one", ["gmail"]);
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
  const filtered = filterAllowedMetaTools(metaTools());
  assert.deepEqual(Object.keys(filtered), [...ALLOWED_META_TOOLS]);
});

test("drops the remote shell and workbench tools", () => {
  const filtered = filterAllowedMetaTools(
    metaTools({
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
    metaTools({ COMPOSIO_UNKNOWN_TOOL: { description: "unknown" } })
  );
  assert.equal(Object.hasOwn(filtered, "COMPOSIO_UNKNOWN_TOOL"), false);
  assert.equal(Object.keys(filtered).length, 4);
});

test("fails closed when a permitted meta-tool is missing", () => {
  const partial = metaTools();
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
  const { client, calls } = fakeClient({
    tools: metaTools({
      COMPOSIO_REMOTE_BASH_TOOL: { description: "remote bash" }
    })
  });

  const result = await loadMetaToolsForUser(client, "user_one", ["gmail"]);
  assert.equal(result.userId, "zorqen_user_one");
  assert.deepEqual(Object.keys(result.tools), [...ALLOWED_META_TOOLS]);
  assert.equal(calls[0]?.userId, "zorqen_user_one");
});

// ── Toolkit metadata ──────────────────────────────────────────────────

test("toolkit summaries expose connection facts and no identifiers", async () => {
  const session = {
    toolkits: async () => ({
      items: [
        {
          slug: "gmail",
          name: "Gmail",
          isNoAuth: false,
          connection: {
            isActive: true,
            authConfig: { id: "auth_config_secret", mode: "OAUTH2" },
            connectedAccount: { id: "ca_secret", status: "ACTIVE" }
          }
        },
        {
          slug: "slack",
          name: "Slack",
          isNoAuth: false,
          connection: { isActive: false }
        }
      ],
      cursor: undefined,
      totalPages: 1
    })
  } as unknown as Session;

  const summaries = await readToolkitSummaries(session, ["gmail", "slack"]);
  assert.deepEqual(summaries, [
    {
      slug: "gmail",
      name: "Gmail",
      isAvailable: true,
      isConnected: true,
      isNoAuth: false
    },
    {
      slug: "slack",
      name: "Slack",
      isAvailable: true,
      isConnected: false,
      isNoAuth: false
    }
  ]);

  const json = JSON.stringify(summaries);
  assert.ok(!json.includes("auth_config_secret"));
  assert.ok(!json.includes("ca_secret"));
});

test("an allowlisted app missing from the catalogue fails closed", async () => {
  const session = {
    toolkits: async () => ({ items: [], cursor: undefined, totalPages: 1 })
  } as unknown as Session;

  assert.equal(
    await asyncCodeOf(() => readToolkitSummaries(session, ["github"])),
    "unsupported_toolkit"
  );
});
