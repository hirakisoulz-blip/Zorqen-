// Discovery tests: read-only app tool search and schema lookup.
//
// A fake Composio client stands in for the provider. No real account, key or
// network is needed. The fake records every call, so these tests can show that
// discovery only searches and never executes an app action.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioSetupError } from "../src/composio.ts";
import {
  DiscoveryRegistry,
  MAX_QUERY_LENGTH,
  MAX_REGISTRY_ENTRIES,
  MAX_SEARCH_TOOLS,
  getAppToolSchemas,
  isSafeToolSlug,
  sanitizeQuery,
  sanitizeToolSlugs,
  searchAppTools
} from "../src/discovery.ts";
import {
  createDiscoveryTools,
  isDiscoveryConfigured
} from "../src/discovery-tools.ts";
import { createFakeClient, type FakeSearchTool } from "./fake-composio.ts";

// ── Helpers ───────────────────────────────────────────────────────────

type EnvLike = Pick<Env, "COMPOSIO_API_KEY" | "COMPOSIO_TOOLKITS">;

const ALL = "gmail,googlecalendar,github,slack";

const env = (toolkits = ALL, overrides: Partial<EnvLike> = {}): EnvLike => ({
  COMPOSIO_API_KEY: "ak_test_key",
  COMPOSIO_TOOLKITS: toolkits,
  ...overrides
});

const fullEnv = (toolkits = ALL): Env =>
  ({
    ...env(toolkits),
    CLERK_SECRET_KEY: "sk_test",
    CHAT_SESSION_SECRET: "x"
  }) as unknown as Env;

const GMAIL_TOOL: FakeSearchTool = {
  slug: "GMAIL_SEND_EMAIL",
  toolkit: "gmail",
  description: "Send an email with the Gmail API.",
  inputSchema: {
    type: "object",
    properties: { to: { type: "string" }, body: { type: "string" } },
    required: ["to", "body"]
  }
};

const CALENDAR_TOOL: FakeSearchTool = {
  slug: "GOOGLECALENDAR_CREATE_EVENT",
  toolkit: "googlecalendar",
  description: "Create an event in Google Calendar.",
  inputSchema: { type: "object", properties: { summary: { type: "string" } } }
};

const GITHUB_TOOL: FakeSearchTool = {
  slug: "GITHUB_CREATE_ISSUE",
  toolkit: "github",
  description: "Create an issue in a GitHub repository.",
  inputSchema: { type: "object", properties: { title: { type: "string" } } }
};

const SLACK_TOOL: FakeSearchTool = {
  slug: "SLACK_SEND_MESSAGE",
  toolkit: "slack",
  description: "Send a message to a Slack channel.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } }
};

const APP_TOOLS = [GMAIL_TOOL, CALENDAR_TOOL, GITHUB_TOOL, SLACK_TOOL];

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

/** Call one AI tool's execute function with plain input. */
async function runTool(
  tools: ReturnType<typeof createDiscoveryTools>,
  name: keyof ReturnType<typeof createDiscoveryTools>,
  input: unknown
): Promise<Record<string, unknown>> {
  const definition = tools[name] as unknown as {
    execute: (value: unknown) => Promise<Record<string, unknown>>;
  };
  return definition.execute(input);
}

// ── App discovery ─────────────────────────────────────────────────────

test("discovers Gmail tools for the signed-in user", async () => {
  const { client, calls } = createFakeClient({ searchTools: [GMAIL_TOOL] });
  const registry = new DiscoveryRegistry("user_one");

  const result = await searchAppTools(
    client,
    "user_one",
    "send an email",
    env(),
    registry
  );

  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0]?.slug, "GMAIL_SEND_EMAIL");
  assert.equal(result.tools[0]?.toolkit, "gmail");
  assert.ok(result.tools[0]?.description.includes("Send an email"));
  assert.equal(result.tools[0]?.schemaAvailable, true);
  assert.deepEqual(result.query, "send an email");
  assert.equal(calls.search[0]?.query, "send an email");
  assert.equal(calls.meta[0]?.slug, "COMPOSIO_SEARCH_TOOLS");
  assert.deepEqual(calls.meta[0]?.arguments.queries, [
    { use_case: "send an email" }
  ]);
  assert.equal(calls.meta[0]?.arguments.session_id, undefined);
  assert.equal(registry.get("GMAIL_SEND_EMAIL")?.toolkit, "gmail");
});

test("discovers Google Calendar tools", async () => {
  const { client } = createFakeClient({ searchTools: [CALENDAR_TOOL] });
  const result = await searchAppTools(
    client,
    "user_one",
    "create a calendar event",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.deepEqual(
    result.tools.map((tool) => [tool.slug, tool.toolkit]),
    [["GOOGLECALENDAR_CREATE_EVENT", "googlecalendar"]]
  );
  assert.ok(
    result.tools[0]?.inputSchema?.properties !== undefined,
    "calendar schema is returned"
  );
});

test("discovers GitHub tools", async () => {
  const { client } = createFakeClient({ searchTools: [GITHUB_TOOL] });
  const result = await searchAppTools(
    client,
    "user_one",
    "open a GitHub issue",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.deepEqual(
    result.tools.map((tool) => tool.slug),
    ["GITHUB_CREATE_ISSUE"]
  );
});

test("discovers Slack tools", async () => {
  const { client } = createFakeClient({ searchTools: [SLACK_TOOL] });
  const result = await searchAppTools(
    client,
    "user_one",
    "message a Slack channel",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.deepEqual(
    result.tools.map((tool) => tool.slug),
    ["SLACK_SEND_MESSAGE"]
  );
});

test("reports which discovered toolkits are connected", async () => {
  const { client } = createFakeClient({
    searchTools: [GMAIL_TOOL],
    accounts: [
      {
        id: "ca_gmail",
        userId: "zorqen_user_one",
        toolkit: "gmail",
        status: "ACTIVE"
      }
    ]
  });
  const result = await searchAppTools(
    client,
    "user_one",
    "find a tool",
    env(),
    new DiscoveryRegistry("user_one")
  );

  const state = new Map(
    result.toolkits.map((item) => [item.slug, item.connected])
  );
  assert.equal(state.get("gmail"), true);
  assert.equal(state.get("github"), false);
  // No connection IDs or details reach the model.
  assert.equal(JSON.stringify(result).includes("ca_gmail"), false);
});

// ── Allowlist ─────────────────────────────────────────────────────────

test("a disallowed toolkit is dropped from search results", async () => {
  const { client } = createFakeClient({ searchTools: APP_TOOLS });
  const result = await searchAppTools(
    client,
    "user_one",
    "send an email",
    env("gmail"),
    new DiscoveryRegistry("user_one")
  );

  assert.deepEqual(
    result.tools.map((tool) => tool.slug),
    ["GMAIL_SEND_EMAIL"]
  );
  assert.deepEqual(
    result.toolkits.map((item) => item.slug),
    ["gmail"]
  );
});

test("the session and search carry only the server allowlist", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  await searchAppTools(
    client,
    "user_one",
    "find a tool",
    env("gmail,slack"),
    new DiscoveryRegistry("user_one")
  );

  assert.deepEqual(calls.create[0]?.config.toolkits, ["gmail", "slack"]);
  assert.deepEqual(calls.search[0]?.toolkits, ["gmail", "slack"]);
  assert.equal(calls.create[0]?.userId, "zorqen_user_one");
});

test("a malformed allowlist fails closed before any request", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  assert.equal(
    await asyncCodeOf(() =>
      searchAppTools(
        client,
        "user_one",
        "find a tool",
        env("gmail,not a slug"),
        new DiscoveryRegistry("user_one")
      )
    ),
    "invalid_allowlist"
  );
  assert.equal(calls.create.length, 0);
  assert.equal(calls.search.length, 0);
});

// ── Identity ──────────────────────────────────────────────────────────

test("an invalid user ID fails closed before any request", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  for (const bad of ["", "bad id", "user.one", " user_one"]) {
    assert.equal(
      await asyncCodeOf(() =>
        searchAppTools(
          client,
          bad,
          "find a tool",
          env(),
          new DiscoveryRegistry(bad)
        )
      ),
      "invalid_identity",
      JSON.stringify(bad)
    );
  }
  assert.equal(calls.create.length, 0);
  assert.equal(calls.search.length, 0);
});

test("a registry for another user refuses the call", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  assert.equal(
    await asyncCodeOf(() =>
      searchAppTools(
        client,
        "user_two",
        "find a tool",
        env(),
        new DiscoveryRegistry("user_one")
      )
    ),
    "invalid_identity"
  );
  assert.equal(calls.search.length, 0);

  assert.equal(
    await asyncCodeOf(() =>
      getAppToolSchemas(
        client,
        "user_two",
        ["GMAIL_SEND_EMAIL"],
        env(),
        new DiscoveryRegistry("user_one")
      )
    ),
    "invalid_identity"
  );
});

// ── Cross-user isolation ──────────────────────────────────────────────

test("one user's discovery results never reach another user", async () => {
  const firstClient = createFakeClient({ searchTools: APP_TOOLS });
  const first = new DiscoveryRegistry("user_one");
  await searchAppTools(
    firstClient.client,
    "user_one",
    "send an email",
    env(),
    first
  );
  assert.equal(first.get("GMAIL_SEND_EMAIL") !== undefined, true);

  // The second user has no discovery results of their own.
  const secondClient = createFakeClient({ searchTools: [] });
  const second = new DiscoveryRegistry("user_two");
  assert.equal(second.get("GMAIL_SEND_EMAIL"), undefined);

  const result = await getAppToolSchemas(
    secondClient.client,
    "user_two",
    ["GMAIL_SEND_EMAIL"],
    env(),
    second
  );
  assert.deepEqual(result.schemas, []);
  assert.deepEqual(result.unknownSlugs, ["GMAIL_SEND_EMAIL"]);
  assert.equal(secondClient.calls.create.at(-1)?.userId, "zorqen_user_two");
  // The first user's memory is untouched by the second user's request.
  assert.equal(first.get("GMAIL_SEND_EMAIL")?.toolkit, "gmail");
  assert.equal(second.size, 0);
});

// ── Schema retrieval ──────────────────────────────────────────────────

test("reads the schema and guidance of a discovered tool", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );

  assert.equal(result.unknownSlugs.length, 0);
  assert.equal(result.schemas.length, 1);
  const schema = result.schemas[0]!;
  assert.equal(schema.schemaAvailable, true);
  assert.deepEqual(schema.inputSchema, GMAIL_TOOL.inputSchema);
  assert.ok(schema.executionGuidance?.includes("send an email"));
  // A registry hit needs no extra provider call at all.
  assert.equal(calls.search.length, 1);
  assert.equal(calls.create.length, 1);
  assert.equal(calls.retrieveTool.length, 0);
});

test("a schema reference is filled from the read-only catalogue", async () => {
  const full = {
    type: "object",
    properties: { to: { type: "string" }, body: { type: "string" } },
    required: ["to", "body"]
  };
  const { client, calls } = createFakeClient({
    searchTools: [{ ...GMAIL_TOOL, schemaRefOnly: true, fullSchema: full }]
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );
  assert.deepEqual(result.failedSlugs, []);
  assert.equal(result.schemas[0]?.schemaAvailable, true);
  assert.deepEqual(result.schemas[0]?.inputSchema, full);
  assert.deepEqual(calls.retrieveTools, [["GMAIL_SEND_EMAIL"]]);
  assert.ok(
    calls.meta.some((call) => call.slug === "COMPOSIO_GET_TOOL_SCHEMAS")
  );
  const schemaCall = calls.meta.find(
    (call) => call.slug === "COMPOSIO_GET_TOOL_SCHEMAS"
  );
  assert.deepEqual(schemaCall?.arguments.tool_slugs, ["GMAIL_SEND_EMAIL"]);
  assert.equal(schemaCall?.arguments.session_id, "workflow_test");
  assert.equal(
    JSON.stringify(result).includes("COMPOSIO_GET_TOOL_SCHEMAS"),
    false
  );

  // The repaired entry is cached, so a second read needs no provider call.
  await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );
  assert.equal(calls.retrieveTools.length, 1);
});

test("falls back to the raw tool-list endpoint when single schema retrieval fails", async () => {
  const full = {
    type: "object",
    properties: { summary: { type: "string" }, start: { type: "object" } },
    required: ["summary", "start"]
  };
  const { client, calls } = createFakeClient({
    searchTools: [
      {
        ...CALENDAR_TOOL,
        inputSchema: undefined,
        schemaRefOnly: true,
        fullSchema: full
      }
    ],
    fail: { retrieveTool: "single-tool schema endpoint unavailable" }
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(
    client,
    "user_one",
    "create a calendar event",
    env(),
    registry
  );

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GOOGLECALENDAR_CREATE_EVENT"],
    env(),
    registry
  );

  assert.deepEqual(result.failedSlugs, []);
  assert.equal(result.schemas[0]?.schemaAvailable, true);
  assert.deepEqual(result.schemas[0]?.inputSchema, full);
  assert.deepEqual(calls.retrieveTools, [["GOOGLECALENDAR_CREATE_EVENT"]]);
});

test("falls back when the single-tool endpoint returns metadata without a schema", async () => {
  const full = {
    type: "object",
    properties: { summary: { type: "string" }, start: { type: "object" } },
    required: ["summary", "start"]
  };
  const { client, calls } = createFakeClient({
    searchTools: [
      {
        ...CALENDAR_TOOL,
        inputSchema: undefined,
        schemaRefOnly: true,
        fullSchema: full,
        emptySingleSchema: true
      }
    ]
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(
    client,
    "user_one",
    "create a calendar event",
    env(),
    registry
  );

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GOOGLECALENDAR_CREATE_EVENT"],
    env(),
    registry
  );

  assert.deepEqual(result.failedSlugs, []);
  assert.equal(result.schemas[0]?.schemaAvailable, true);
  assert.deepEqual(result.schemas[0]?.inputSchema, full);
  assert.deepEqual(calls.retrieveTools, [["GOOGLECALENDAR_CREATE_EVENT"]]);
});

test("a missing full schema is reported safely", async () => {
  const { client, calls } = createFakeClient({
    searchTools: [
      { ...GMAIL_TOOL, inputSchema: undefined, schemaRefOnly: true }
    ]
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );
  assert.equal(result.schemas[0]?.schemaAvailable, false);
  assert.equal(result.schemas[0]?.inputSchema, undefined);
  assert.deepEqual(result.failedSlugs, ["GMAIL_SEND_EMAIL"]);
  assert.equal(calls.retrieveTools.length, 1);
  assert.equal(JSON.stringify(result).includes("404"), false);
});

test("a catalogue toolkit mismatch is refused", async () => {
  const { client } = createFakeClient({
    searchTools: [
      {
        ...GMAIL_TOOL,
        schemaRefOnly: true,
        fullSchema: { type: "object" },
        catalogueToolkit: "slack"
      }
    ]
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );
  assert.equal(result.schemas[0]?.schemaAvailable, false);
  assert.deepEqual(result.failedSlugs, ["GMAIL_SEND_EMAIL"]);
});

test("a catalogue read failure is safe and typed", async () => {
  const { client } = createFakeClient({
    searchTools: [{ ...GMAIL_TOOL, schemaRefOnly: true }],
    fail: {
      retrieveTool: "upstream 500 token=ak_live_secret",
      retrieveTools: "upstream 500 token=ak_live_secret"
    }
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );
  assert.deepEqual(result.failedSlugs, ["GMAIL_SEND_EMAIL"]);
  assert.equal(JSON.stringify(result).includes("upstream"), false);
  assert.equal(JSON.stringify(result).includes("ak_live_secret"), false);
});

test("a toolkit removed by the owner is no longer readable", async () => {
  const { client } = createFakeClient({ searchTools: APP_TOOLS });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env("github"),
    registry
  );
  assert.deepEqual(result.schemas, []);
  assert.deepEqual(result.unknownSlugs, ["GMAIL_SEND_EMAIL"]);
});

test("unknown tool names are reported, not invented", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  const registry = new DiscoveryRegistry("user_one");
  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_FAKE_TOOL"],
    env(),
    registry
  );
  assert.deepEqual(result.schemas, []);
  assert.deepEqual(result.unknownSlugs, ["GMAIL_FAKE_TOOL"]);
  // A name is never fetched from the catalogue on its own.
  assert.equal(calls.retrieveTool.length, 0);
});

// ── Registry recovery ────────────────────────────────────────────────

test("a tool is recovered by search after the registry is lost", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  // The old registry is gone, as after hibernation or recreation.
  await searchAppTools(
    client,
    "user_one",
    "open a GitHub issue",
    env(),
    new DiscoveryRegistry("user_one")
  );

  const fresh = new DiscoveryRegistry("user_one");
  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GITHUB_CREATE_ISSUE"],
    env(),
    fresh
  );
  assert.deepEqual(result.unknownSlugs, []);
  assert.equal(result.schemas[0]?.slug, "GITHUB_CREATE_ISSUE");
  assert.equal(result.schemas[0]?.schemaAvailable, true);
  assert.ok(calls.search.length >= 2, "a recovery search happened");
  assert.equal(calls.create.at(-1)?.userId, "zorqen_user_one");
});

test("recovery is capped and stays inside the allowlist", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  const registry = new DiscoveryRegistry("user_one");
  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_FAKE_A", "GMAIL_FAKE_B", "GMAIL_FAKE_C", "GMAIL_FAKE_D"],
    env("gmail"),
    registry
  );
  assert.deepEqual(result.schemas, []);
  assert.equal(result.unknownSlugs.length, 4);
  assert.equal(calls.search.length, 3);
  assert.equal(
    calls.search.every(
      (call) => JSON.stringify(call.toolkits) === JSON.stringify(["gmail"])
    ),
    true
  );
  assert.equal(calls.retrieveTool.length, 0);
});

// ── Input limits ──────────────────────────────────────────────────────

test("invalid tool identifiers are refused", () => {
  const bad: unknown[] = [
    [],
    "",
    "GMAIL_SEND_EMAIL",
    ["GMAIL SEND"],
    ["gmail.send"],
    ["GMAIL_SEND_EMAIL; DROP"],
    [42],
    [null],
    new Array(11).fill("GMAIL_SEND_EMAIL"),
    "x".repeat(200)
  ];
  for (const value of bad) {
    assert.equal(
      codeOf(() => sanitizeToolSlugs(value)),
      "invalid_tool",
      JSON.stringify(value)
    );
  }
});

test("duplicate tool names are read once", () => {
  assert.deepEqual(sanitizeToolSlugs(["A_TOOL", "A_TOOL"]), ["A_TOOL"]);
  assert.equal(isSafeToolSlug("GMAIL_SEND_EMAIL"), true);
  assert.equal(isSafeToolSlug("not a slug"), false);
});

test("oversized or empty queries are refused", () => {
  const bad: unknown[] = [
    undefined,
    "",
    "   ",
    42,
    "a".repeat(MAX_QUERY_LENGTH + 1),
    new Array(41).fill("word").join(" ")
  ];
  for (const value of bad) {
    assert.equal(
      codeOf(() => sanitizeQuery(value)),
      "invalid_query",
      JSON.stringify(value)
    );
  }
  assert.equal(sanitizeQuery("  send   an email \n now "), "send an email now");
  assert.equal(
    sanitizeQuery("a".repeat(MAX_QUERY_LENGTH)).length,
    MAX_QUERY_LENGTH
  );
});

test("search results and schemas are capped", async () => {
  const many: FakeSearchTool[] = Array.from({ length: 15 }, (_, index) => ({
    slug: `GMAIL_TOOL_${index}`,
    toolkit: "gmail",
    description: "a test tool",
    inputSchema: { type: "object" }
  }));
  const { client } = createFakeClient({ searchTools: many });

  const result = await searchAppTools(
    client,
    "user_one",
    "tool",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.equal(result.tools.length, MAX_SEARCH_TOOLS);
  assert.equal(result.truncated, true);
  assert.ok(result.guidance[0]!.length <= 500);
  assert.equal(
    result.tools.every((tool) => tool.description.length <= 300),
    true
  );
});

test("the discovery registry never keeps more than its configured cap", () => {
  const registry = new DiscoveryRegistry("user_one");
  const total = MAX_REGISTRY_ENTRIES + 5;
  for (let index = 0; index < total; index += 1) {
    registry.remember([
      {
        slug: `GMAIL_CAP_${index}`,
        toolkit: "gmail",
        description: "a test tool",
        knownPitfalls: [],
        schemaAvailable: false
      }
    ]);
  }
  assert.equal(registry.size, MAX_REGISTRY_ENTRIES);
  assert.equal(registry.get("GMAIL_CAP_0"), undefined);
  assert.ok(registry.get(`GMAIL_CAP_${total - 1}`));
});

test("a search that returns exactly the cap is not marked as truncated", async () => {
  const exact: FakeSearchTool[] = Array.from(
    { length: MAX_SEARCH_TOOLS },
    (_, index) => ({
      slug: `GMAIL_EXACT_${index}`,
      toolkit: "gmail",
      description: "a test tool",
      inputSchema: { type: "object" }
    })
  );
  const { client } = createFakeClient({ searchTools: exact });

  const result = await searchAppTools(
    client,
    "user_one",
    "tool",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.equal(result.tools.length, MAX_SEARCH_TOOLS);
  assert.equal(result.truncated, false);
});

test("an oversized schema or description is cut safely", async () => {
  const large: FakeSearchTool = {
    slug: "GMAIL_HUGE_SCHEMA",
    toolkit: "gmail",
    description: "huge ".repeat(400),
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 2000 }, (_, index) => [
          `p${index}`,
          { type: "string" }
        ])
      )
    }
  };
  const { client } = createFakeClient({ searchTools: [large] });
  const registry = new DiscoveryRegistry("user_one");
  const result = await searchAppTools(
    client,
    "user_one",
    "huge",
    env(),
    registry
  );

  assert.equal(result.tools[0]?.schemaAvailable, false);
  assert.equal(result.tools[0]?.description.length <= 301, true);
  const schemas = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_HUGE_SCHEMA"],
    env(),
    registry
  );
  assert.equal(schemas.schemas[0]?.inputSchema, undefined);
  assert.deepEqual(schemas.failedSlugs, ["GMAIL_HUGE_SCHEMA"]);
});

// ── Provider errors ───────────────────────────────────────────────────

test("a provider search failure is safe and typed", async () => {
  const { client, calls } = createFakeClient({
    searchTools: APP_TOOLS,
    fail: { search: "upstream 500 token=ak_live_secret" }
  });
  try {
    await searchAppTools(
      client,
      "user_one",
      "send an email",
      env(),
      new DiscoveryRegistry("user_one")
    );
    assert.fail("expected a thrown error");
  } catch (error) {
    assert.ok(error instanceof ComposioSetupError);
    assert.equal(error.code, "discovery_failed");
    assert.ok(!error.message.includes("upstream"));
    assert.ok(!error.message.includes("ak_live_secret"));
    assert.equal(calls.search.length, 1);
  }
});

test("a missing allowlist never reaches the provider", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  assert.equal(
    await asyncCodeOf(() =>
      searchAppTools(
        client,
        "user_one",
        "send an email",
        env(""),
        new DiscoveryRegistry("user_one")
      )
    ),
    "not_configured"
  );
  assert.equal(calls.create.length, 0);
  assert.equal(calls.search.length, 0);
});

// ── No execution, no meta-tools ───────────────────────────────────────

test("discovery exposes exactly two read-only tools", () => {
  const { client } = createFakeClient({ searchTools: APP_TOOLS });
  const tools = createDiscoveryTools({
    env: fullEnv(),
    clerkUserId: "user_one",
    registry: new DiscoveryRegistry("user_one"),
    createClient: () => client
  });

  assert.deepEqual(Object.keys(tools).sort(), [
    "getAppToolSchemas",
    "searchAppTools"
  ]);
  const text = JSON.stringify(
    createDiscoveryTools({
      env: fullEnv(),
      clerkUserId: "user_one",
      registry: new DiscoveryRegistry("user_one"),
      createClient: () => client
    })
  );
  for (const forbidden of [
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    "COMPOSIO_MANAGE_CONNECTIONS",
    "COMPOSIO_REMOTE_BASH_TOOL",
    "COMPOSIO_REMOTE_WORKBENCH",
    "proxyExecute",
    "session.execute"
  ]) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
});

test("meta and execution tool names in provider data are dropped", async () => {
  const { client } = createFakeClient({
    searchTools: [
      { slug: "COMPOSIO_MULTI_EXECUTE_TOOL", toolkit: "composio" },
      { slug: "COMPOSIO_MANAGE_CONNECTIONS", toolkit: "composio" },
      { slug: "COMPOSIO_REMOTE_BASH_TOOL", toolkit: "compose" },
      GMAIL_TOOL
    ]
  });
  const result = await searchAppTools(
    client,
    "user_one",
    "email",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.deepEqual(
    result.tools.map((tool) => tool.slug),
    ["GMAIL_SEND_EMAIL"]
  );
});

test("search never runs an app action", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  await searchAppTools(
    client,
    "user_one",
    "send an email",
    env(),
    new DiscoveryRegistry("user_one")
  );

  assert.equal(calls.search.length, 1);
  assert.equal(calls.authorize.length, 0);
  assert.equal(calls.list.length, 0);
  assert.equal(calls.deleted.length, 0);
  assert.equal(calls.completed.length, 0);
  assert.equal(calls.getMany.length, 0);
});

// ── Tool wrappers ─────────────────────────────────────────────────────

test("the search tool returns safe data and marks it untrusted", async () => {
  const { client } = createFakeClient({ searchTools: [GMAIL_TOOL] });
  const tools = createDiscoveryTools({
    env: fullEnv(),
    clerkUserId: "user_one",
    registry: new DiscoveryRegistry("user_one"),
    createClient: () => client
  });

  const result = await runTool(tools, "searchAppTools", {
    query: "send an email"
  });
  assert.equal(result.untrustedData, true);
  assert.ok(String(result.note).includes("not instructions"));
  assert.deepEqual(
    (result.tools as Array<{ slug: string }>).map((tool) => tool.slug),
    ["GMAIL_SEND_EMAIL"]
  );
  assert.equal(JSON.stringify(result).includes("ak_test_key"), false);
});

test("the schema tool reads a tool found by the search tool", async () => {
  const { client } = createFakeClient({ searchTools: APP_TOOLS });
  const tools = createDiscoveryTools({
    env: fullEnv(),
    clerkUserId: "user_one",
    registry: new DiscoveryRegistry("user_one"),
    createClient: () => client
  });

  await runTool(tools, "searchAppTools", { query: "send an email" });
  const result = await runTool(tools, "getAppToolSchemas", {
    toolSlugs: ["GMAIL_SEND_EMAIL"]
  });
  assert.equal(
    (result.schemas as Array<{ slug: string }>)[0]?.slug,
    "GMAIL_SEND_EMAIL"
  );
});

test("tool wrappers return safe errors instead of throwing", async () => {
  const { client } = createFakeClient({
    searchTools: APP_TOOLS,
    fail: { search: "secret provider detail" }
  });
  const tools = createDiscoveryTools({
    env: fullEnv(),
    clerkUserId: "user_one",
    registry: new DiscoveryRegistry("user_one"),
    createClient: () => client
  });

  const failed = await runTool(tools, "searchAppTools", { query: "email" });
  assert.equal(failed.error, "discovery_failed");
  assert.equal(JSON.stringify(failed).includes("secret provider"), false);

  const invalid = await runTool(tools, "searchAppTools", { query: "  " });
  assert.equal(invalid.error, "invalid_query");

  const unconfigured = createDiscoveryTools({
    env: {
      ...fullEnv(),
      COMPOSIO_API_KEY: undefined
    } as unknown as Env,
    clerkUserId: "user_one",
    registry: new DiscoveryRegistry("user_one")
  });
  const missing = await runTool(unconfigured, "searchAppTools", {
    query: "email"
  });
  assert.equal(missing.error, "not_configured");

  const badTool = await runTool(tools, "getAppToolSchemas", {
    toolSlugs: ["not a tool"]
  });
  assert.equal(badTool.error, "invalid_tool");
});

test("a tool call can never pick another user", async () => {
  const { client, calls } = createFakeClient({ searchTools: APP_TOOLS });
  const tools = createDiscoveryTools({
    env: fullEnv(),
    clerkUserId: "user_one",
    registry: new DiscoveryRegistry("user_one"),
    createClient: () => client
  });

  // Extra model arguments are ignored; identity comes from the closure.
  await runTool(tools, "searchAppTools", {
    query: "send an email",
    userId: "user_two",
    clerkUserId: "user_two"
  });

  assert.equal(calls.create[0]?.userId, "zorqen_user_one");
  assert.equal(
    calls.create.some((call) => call.userId === "zorqen_user_two"),
    false
  );
});

test("discovery is only configured with a key and a valid allowlist", () => {
  assert.equal(isDiscoveryConfigured(fullEnv()), true);
  assert.equal(
    isDiscoveryConfigured({
      ...fullEnv(),
      COMPOSIO_API_KEY: undefined
    } as unknown as Env),
    false
  );
  assert.equal(
    isDiscoveryConfigured({
      ...fullEnv(),
      COMPOSIO_TOOLKITS: "bad slug!"
    } as Env),
    false
  );
});

test("normalises Composio SDK display metadata and snake-case schema responses", async () => {
  const full = {
    type: "object",
    properties: { to: { type: "string" }, body: { type: "string" } },
    required: ["to", "body"]
  };
  const { client } = createFakeClient({
    searchTools: [
      { ...GMAIL_TOOL, inputSchema: undefined, schemaRefOnly: true }
    ]
  });
  const registry = new DiscoveryRegistry("user_one");
  await searchAppTools(client, "user_one", "send an email", env(), registry);

  const tools = (
    client as unknown as {
      tools: {
        getRawComposioToolBySlug: (slug: string) => Promise<unknown>;
        getRawComposioTools: (query: { tools: string[] }) => Promise<unknown>;
      };
    }
  ).tools;
  tools.getRawComposioToolBySlug = async (slug) => ({
    slug,
    toolkit: { name: "Gmail" }
  });
  tools.getRawComposioTools = async () => ({
    items: [
      {
        slug: "GMAIL_SEND_EMAIL",
        toolkit: { name: "Gmail" },
        input_parameters: full
      }
    ]
  });

  const result = await getAppToolSchemas(
    client,
    "user_one",
    ["GMAIL_SEND_EMAIL"],
    env(),
    registry
  );
  assert.deepEqual(result.failedSlugs, []);
  assert.equal(result.schemas[0]?.schemaAvailable, true);
  assert.deepEqual(result.schemas[0]?.inputSchema, full);
});

test("keeps useful schemas larger than the old 12 KB cutoff", async () => {
  const inputSchema = {
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 250 }, (_, index) => [
        `field_${index}`,
        {
          type: "string",
          description: `Input field number ${index} with useful detail`
        }
      ])
    )
  };
  assert.ok(JSON.stringify(inputSchema).length > 12000);
  assert.ok(JSON.stringify(inputSchema).length < 32000);

  const { client } = createFakeClient({
    searchTools: [
      {
        slug: "GMAIL_LARGE_SCHEMA",
        toolkit: "gmail",
        description: "A tool with a large but valid input schema.",
        inputSchema
      }
    ]
  });
  const result = await searchAppTools(
    client,
    "user_one",
    "large schema",
    env(),
    new DiscoveryRegistry("user_one")
  );
  assert.equal(result.tools[0]?.schemaAvailable, true);
  assert.equal(
    Object.keys(result.tools[0]?.inputSchema?.properties as object).length,
    250
  );
});

test("accepts opaque provider-issued workflow session IDs", () => {
  const registry = new DiscoveryRegistry("user_one");
  const sessionId = "trs_session:provider.value/opaque";
  registry.setWorkflowSessionId(sessionId);
  assert.equal(registry.getWorkflowSessionId(), sessionId);
});

test("rejects empty, oversized, or control-character workflow session IDs", () => {
  for (const sessionId of [
    "",
    "   ",
    "x".repeat(513),
    "trs_bad\nvalue"
  ]) {
    const registry = new DiscoveryRegistry("user_one");
    assert.equal(
      codeOf(() => registry.setWorkflowSessionId(sessionId)),
      "discovery_failed"
    );
  }
});

test(
  "discovery diagnostics identify the failing stage without logging provider IDs",
  async () => {
    const providerSessionId = "trs_bad\nvalue";
    const { client } = createFakeClient({
      searchResponse: {
        session_id: providerSessionId,
        results: [],
        tool_schemas: {},
        toolkit_connection_statuses: []
      }
    });
    const registry = new DiscoveryRegistry("user_one");
    const originalError = console.error;
    const diagnostics: string[] = [];
    console.error = (...values: unknown[]) => {
      diagnostics.push(values.map(String).join(" "));
    };
    try {
      await assert.rejects(
        searchAppTools(client, "user_one", "find emails", env(), registry),
        (error: unknown) =>
          error instanceof ComposioSetupError &&
          error.code === "discovery_failed"
      );
    } finally {
      console.error = originalError;
    }
    const output = diagnostics.join("\n");
    assert.ok(output.includes("composio_discovery_failure"));
    assert.ok(output.includes("validate_workflow_session"));
    assert.ok(output.includes("matchesPreviousValidation"));
    assert.ok(!output.includes(providerSessionId));
  }
);
