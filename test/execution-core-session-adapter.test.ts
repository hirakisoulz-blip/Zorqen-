import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ComposioSetupError,
  accountRefFor,
  type ComposioClient,
  type ComposioSession
} from "../src/composio.ts";
import { DiscoveryRegistry, type DiscoveredTool } from "../src/discovery.ts";
import {
  executeDiscoveredAction,
  executeDiscoveredActionPlan,
  normalizeActionPlan,
  resumeDiscoveredAction,
  type SessionAdapterContinuation,
  type SessionAdapterContinuationStore,
  type SessionAdapterDeps
} from "../src/execution-core/session-adapter.ts";

const TOOL: DiscoveredTool = {
  slug: "GMAIL_FETCH_EMAILS",
  toolkit: "gmail",
  description: "Search and list email messages.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1 },
      max_results: { type: "integer", minimum: 1, maximum: 20 }
    },
    required: ["query"],
    additionalProperties: false
  },
  knownPitfalls: [],
  schemaAvailable: true
};

function setup(
  options: {
    active?: boolean;
    result?: unknown;
    executeError?: unknown;
    workflow?: boolean;
    sessionUserId?: string;
    tool?: DiscoveredTool;
    store?: SessionAdapterContinuationStore;
    executeErrors?: unknown[];
    accounts?: Array<{ id: string; toolkit: string; status?: string }>;
    credentialError?: unknown;
    resultFor?: (toolSlug: string) => unknown;
  } = {}
) {
  const accounts =
    options.accounts ??
    (options.active === false
      ? []
      : [{ id: "ca_gmail", toolkit: "gmail", status: "ACTIVE" }]);
  const registry = new DiscoveryRegistry("user_one");
  const tool = options.tool ?? TOOL;
  if (options.workflow !== false) {
    registry.setWorkflowSessionId("trs_workflow_12345678");
  }
  registry.remember([tool]);

  const calls: Array<{ slug: string; args: unknown; options?: unknown }> = [];
  const executionErrors = [...(options.executeErrors ?? [])];
  const accessCalls: unknown[] = [];
  const fakeSession = {
    sessionId: "session_123",
    toolkits: async () => ({
      items: [
        {
          slug: "gmail",
          connection: { isActive: options.active !== false }
        }
      ]
    }),
    executeMeta: async (
      slug: string,
      args: Record<string, unknown>,
      executeOptions?: unknown
    ) => {
      calls.push({ slug, args, options: executeOptions });
      const nextError = executionErrors.shift();
      if (nextError) throw nextError;
      if (options.executeError) throw options.executeError;
      if (options.resultFor && Array.isArray(args.tools)) {
        const rows = args.tools.flatMap((raw, index) => {
          const item =
            raw && typeof raw === "object"
              ? (raw as Record<string, unknown>)
              : {};
          const toolSlug =
            typeof item.tool_slug === "string" ? item.tool_slug : "";
          const custom = options.resultFor?.(toolSlug);
          if (custom === undefined) return [];
          const record = custom as {
            resultType?: string;
            data?: unknown;
          };
          return [
            {
              tool_slug: toolSlug,
              index,
              response: {
                resultType: record.resultType ?? "completed",
                data: record.data
              }
            }
          ];
        });
        return {
          resultType: "completed",
          data: { results: rows }
        };
      }
      return (
        options.result ?? {
          resultType: "completed",
          data: {
            results: [
              {
                tool_slug: "GMAIL_FETCH_EMAILS",
                response: {
                  successful: true,
                  data: {
                    messages: [
                      {
                        from: "GitHub",
                        subject: "GitHub notification",
                        date: "2027-01-01T10:00:00Z",
                        snippet: "A pull request was updated.",
                        access_token: "private-token-must-not-escape"
                      }
                    ]
                  }
                }
              }
            ]
          }
        }
      );
    }
  } as unknown as ComposioSession;

  const accountClient = {
    connectedAccounts: {
      list: async (params: { userIds?: string[]; toolkitSlugs?: string[] }) => {
        if (options.credentialError) throw options.credentialError;
        const userIds = params.userIds ?? [];
        const toolkits = params.toolkitSlugs ?? [];
        if (!userIds.includes("user_one")) return { items: [] };
        return {
          items: accounts
            .filter(
              (account) =>
                (account.status ?? "ACTIVE") === "ACTIVE" &&
                toolkits.includes(account.toolkit)
            )
            .map((account) => ({
              id: account.id,
              status: "ACTIVE",
              toolkit: { slug: account.toolkit }
            }))
        };
      }
    }
  };

  const deps: SessionAdapterDeps = {
    client: accountClient as unknown as ComposioClient,
    clerkUserId: "user_one",
    env: { COMPOSIO_TOOLKITS: "gmail" },
    registry,
    continuationStore: options.store,
    createSession: async (_client, userId, _env, access) => {
      accessCalls.push({ userId, access });
      return { userId: options.sessionUserId ?? userId, session: fakeSession };
    }
  };

  return { deps, calls, accessCalls, registry };
}

test("executes one discovered Gmail action through the session meta-tool", async () => {
  const { deps, calls, accessCalls } = setup();
  const result = await executeDiscoveredAction(deps, TOOL.slug, {
    query: "from:github",
    max_results: 5
  });

  assert.equal(JSON.stringify(result).includes("private-token"), false);
  assert.deepEqual(result, {
    status: "completed",
    toolSlug: TOOL.slug,
    toolkit: "gmail",
    data: {
      messages: [
        {
          messageId: "",
          threadId: "",
          from: "GitHub",
          subject: "GitHub notification",
          date: "2027-01-01T10:00:00.000Z",
          preview: "A pull request was updated."
        }
      ],
      count: 1,
      hasMore: false
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.slug, "COMPOSIO_MULTI_EXECUTE_TOOL");
  const args = calls[0]?.args as {
    tools: Array<{ tool_slug: string; arguments: Record<string, unknown> }>;
    session_id: string;
  };
  assert.deepEqual(args.tools, [
    {
      tool_slug: TOOL.slug,
      arguments: { query: "from:github", max_results: 5 },
      account: "ca_gmail"
    }
  ]);
  assert.equal(args.session_id, "trs_workflow_12345678");
  assert.deepEqual(accessCalls, [
    {
      userId: "user_one",
      access: {}
    }
  ]);
});

test("refuses invalid arguments before creating a session or executing", async () => {
  const { deps, calls, accessCalls } = setup();
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, {
      query: "from:github",
      unexpected: true
    }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "invalid_arguments"
  );
  assert.equal(calls.length, 0);
  assert.equal(accessCalls.length, 0);
});

test("refuses an action when the user's app connection is inactive", async () => {
  const { deps, calls } = setup({ active: false });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "not_connected"
  );
  assert.equal(calls.length, 0);
});

test("keeps an older workflow when its action schema is refreshed", () => {
  const registry = new DiscoveryRegistry("user_one");
  registry.setWorkflowSessionId("trs_original_search");
  registry.remember([TOOL]);
  registry.setWorkflowSessionId("trs_newer_search");
  registry.remember(
    [{ ...TOOL, description: "Refreshed full schema." }],
    "trs_original_search"
  );
  assert.equal(
    registry.getWorkflowSessionIdForTool(TOOL.slug),
    "trs_original_search"
  );
});

test("keeps each discovered action bound to its own search workflow", async () => {
  const registry = new DiscoveryRegistry("user_one");
  registry.setWorkflowSessionId("trs_first_search");
  registry.remember([TOOL]);
  registry.setWorkflowSessionId("trs_second_search");
  registry.remember([
    {
      ...TOOL,
      slug: "GMAIL_LIST_LABELS",
      description: "List Gmail labels."
    }
  ]);
  assert.equal(
    registry.getWorkflowSessionIdForTool(TOOL.slug),
    "trs_first_search"
  );
  assert.equal(
    registry.getWorkflowSessionIdForTool("GMAIL_LIST_LABELS"),
    "trs_second_search"
  );
});

test("requires explicit approval before a write action can run", async () => {
  const writeTool: DiscoveredTool = {
    ...TOOL,
    slug: "GMAIL_SEND_EMAIL",
    description: "Send an email."
  };
  const { deps, calls, accessCalls } = setup({ tool: writeTool });
  await assert.rejects(
    executeDiscoveredAction(deps, writeTool.slug, { query: "test" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "approval_required"
  );
  assert.equal(calls.length, 0);
  assert.equal(accessCalls.length, 0);
});

test("runs a write action only after the server marks it approved", async () => {
  const writeTool: DiscoveredTool = {
    ...TOOL,
    slug: "GMAIL_SEND_EMAIL",
    description: "Send an email."
  };
  const { deps, calls } = setup({
    tool: writeTool,
    result: {
      resultType: "completed",
      data: {
        results: [
          {
            tool_slug: writeTool.slug,
            response: {
              resultType: "completed",
              data: { id: "sent_test" }
            }
          }
        ]
      }
    }
  });
  const result = await executeDiscoveredAction(
    deps,
    writeTool.slug,
    { query: "test" },
    { approvedWrite: true }
  );
  assert.equal(result.status, "completed");
  assert.equal(calls.length, 1);
});

test("refuses execution when the discovery workflow has expired", async () => {
  const { deps, calls, accessCalls } = setup({ workflow: false });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "schema_unavailable"
  );
  assert.equal(calls.length, 0);
  assert.equal(accessCalls.length, 0);
});

test("rejects a different user's registry before provider access", async () => {
  const { deps, calls, accessCalls } = setup();
  await assert.rejects(
    executeDiscoveredAction({ ...deps, clerkUserId: "user_two" }, TOOL.slug, {
      query: "from:github"
    }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "invalid_identity"
  );
  assert.equal(calls.length, 0);
  assert.equal(accessCalls.length, 0);
});

test("rejects a session returned for a different Composio user", async () => {
  const { deps, calls, accessCalls } = setup({ sessionUserId: "user_two" });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "invalid_identity"
  );
  assert.equal(calls.length, 0);
  assert.equal(accessCalls.length, 1);
});

test("does not treat a failed session result as success", async () => {
  const { deps, calls } = setup({
    result: { resultType: "failed", data: { results: [] } }
  });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "execution_failed"
  );
  assert.equal(calls.length, 1);
});

test("does not treat a blocked session result as success", async () => {
  const { deps, calls } = setup({
    result: {
      resultType: "blocked",
      blockReason: { type: "request_blocked" },
      data: {}
    }
  });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "not_allowed_action"
  );
  assert.equal(calls.length, 1);
});

test("stores input-required state privately and returns only a continuation ID", async () => {
  let saved: SessionAdapterContinuation | undefined;
  const inputError = Object.assign(new Error("private SDK error"), {
    name: "ComposioToolInputRequiredError",
    inputRequests: {
      recipient: {
        type: "text",
        message: "Who should receive this?",
        requestedSchema: { type: "string" }
      }
    },
    requestState: "opaque-provider-state"
  });
  const continuationMap = new Map<string, SessionAdapterContinuation>();
  const store: SessionAdapterContinuationStore = {
    get: async (key) => continuationMap.get(key),
    put: async (key, value) => {
      saved = value;
      continuationMap.set(key, value);
    },
    delete: async (key) => {
      continuationMap.delete(key);
    },
    withLock: async (_key, operation) => operation()
  };
  const { deps, calls } = setup({
    executeErrors: [inputError],
    store
  });
  const result = await executeDiscoveredAction(deps, TOOL.slug, {
    query: "from:github"
  });

  assert.equal(result.status, "input_required");
  if (result.status !== "input_required") {
    throw new Error("Expected input-required result");
  }
  assert.equal(result.inputRequests.recipient !== undefined, true);
  assert.equal("requestState" in result, false);
  assert.equal(saved?.requestState !== undefined, true);
  assert.equal(saved?.ownerUserId, "user_one");
  assert.equal(saved?.workflowSessionId, "trs_workflow_12345678");
  assert.deepEqual(saved?.inputSchema, TOOL.inputSchema);
  assert.equal(calls.length, 1);
});

test("resumes input-required requests once in the original session", async () => {
  const inputError = Object.assign(new Error("private SDK error"), {
    name: "ComposioToolInputRequiredError",
    inputRequests: {
      recipient: {
        type: "text",
        message: "Who should receive this?",
        requestedSchema: { type: "string" }
      }
    },
    requestState: "opaque-provider-state"
  });
  const continuationMap = new Map<string, SessionAdapterContinuation>();
  const store: SessionAdapterContinuationStore = {
    get: async (key) => continuationMap.get(key),
    put: async (key, value) => {
      continuationMap.set(key, value);
    },
    delete: async (key) => {
      continuationMap.delete(key);
    },
    withLock: async (_key, operation) => operation()
  };
  const { deps, calls } = setup({ executeErrors: [inputError], store });
  const first = await executeDiscoveredAction(deps, TOOL.slug, {
    query: "from:github"
  });
  assert.equal(first.status, "input_required");
  if (first.status !== "input_required") {
    throw new Error("Expected an input-required result");
  }

  const resumed = await resumeDiscoveredAction(deps, first.continuationId, {
    recipient: {
      action: "accept",
      content: { value: "person@example.com" }
    }
  });
  assert.equal(resumed.status, "completed");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.options, {
    inputResponses: {
      recipient: {
        action: "accept",
        content: { value: "person@example.com" }
      }
    },
    requestState: "opaque-provider-state"
  });
  assert.equal(continuationMap.size, 0);

  await assert.rejects(
    resumeDiscoveredAction(deps, first.continuationId, {
      recipient: {
        action: "accept",
        content: { value: "person@example.com" }
      }
    }),
    (error: unknown) =>
      error instanceof ComposioSetupError &&
      error.code === "invalid_continuation"
  );
  assert.equal(calls.length, 2);
});

test("cancellation stops execution before any provider call", async () => {
  const controller = new AbortController();
  controller.abort();
  const { deps, calls, accessCalls } = setup();
  await assert.rejects(
    executeDiscoveredAction(
      deps,
      TOOL.slug,
      { query: "from:github" },
      { signal: controller.signal }
    ),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "cancelled"
  );
  assert.equal(calls.length, 0);
  assert.equal(accessCalls.length, 0);
});

test("trusts the authoritative resultType even when tool data says successful false", async () => {
  const { deps } = setup({
    result: {
      resultType: "completed",
      data: {
        results: [
          {
            tool_slug: TOOL.slug,
            response: {
              resultType: "completed",
              successful: false,
              data: {
                messages: [
                  {
                    from: "GitHub",
                    subject: "Completed despite data flag",
                    date: "2027-01-01T10:00:00Z"
                  }
                ]
              }
            }
          }
        ]
      }
    }
  });
  const result = await executeDiscoveredAction(deps, TOOL.slug, {
    query: "from:github"
  });
  assert.equal(result.status, "completed");
});

test("rejects a malformed multi-execute result", async () => {
  const { deps, calls } = setup({
    result: {
      resultType: "completed",
      data: { results: [] }
    }
  });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "execution_failed"
  );
  assert.equal(calls.length, 1);
});

// ── Multi-account selection ──────────────────────────────────────────

test("requires an explicit account choice when the app has several accounts", async () => {
  const { deps, calls } = setup({
    accounts: [
      { id: "ca_gmail_one", toolkit: "gmail" },
      { id: "ca_gmail_two", toolkit: "gmail" }
    ]
  });
  await assert.rejects(
    executeDiscoveredAction(deps, TOOL.slug, { query: "from:github" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "account_required"
  );
  assert.equal(calls.length, 0);
});

test("runs on the selected account and passes only the server-resolved account ID", async () => {
  const { deps, calls } = setup({
    accounts: [
      { id: "ca_gmail_one", toolkit: "gmail" },
      { id: "ca_gmail_two", toolkit: "gmail" }
    ]
  });
  const ref = await accountRefFor("user_one", "gmail", "ca_gmail_two");
  const result = await executeDiscoveredAction(
    deps,
    TOOL.slug,
    { query: "from:github" },
    { accountRef: ref }
  );
  assert.equal(result.status, "completed");
  const args = calls[0]?.args as { tools: Array<{ account?: string }> };
  assert.equal(args.tools[0]?.account, "ca_gmail_two");
  assert.equal(JSON.stringify(result).includes("ca_gmail_two"), false);
});

test("refuses another user's account reference or an invented account ID", async () => {
  const otherRef = await accountRefFor("user_two", "gmail", "ca_gmail_two");
  const { deps, calls } = setup({
    accounts: [
      { id: "ca_gmail_one", toolkit: "gmail" },
      { id: "ca_gmail_two", toolkit: "gmail" }
    ]
  });
  for (const accountRef of [
    otherRef,
    "ca_gmail_two",
    "acct_0000000000000000"
  ]) {
    await assert.rejects(
      executeDiscoveredAction(
        deps,
        TOOL.slug,
        { query: "from:github" },
        { accountRef }
      ),
      (error: unknown) =>
        error instanceof ComposioSetupError && error.code === "invalid_account"
    );
  }
  assert.equal(calls.length, 0);
});

test("a continuation stays bound to the same chosen account", async () => {
  const inputError = Object.assign(new Error("private SDK error"), {
    name: "ComposioToolInputRequiredError",
    inputRequests: {
      recipient: {
        type: "text",
        message: "Who should receive this?",
        requestedSchema: { type: "string" }
      }
    },
    requestState: "opaque-provider-state"
  });
  const continuationMap = new Map<string, SessionAdapterContinuation>();
  const store: SessionAdapterContinuationStore = {
    get: async (key) => continuationMap.get(key),
    put: async (key, value) => {
      continuationMap.set(key, value);
    },
    delete: async (key) => {
      continuationMap.delete(key);
    },
    withLock: async (_key, operation) => operation()
  };
  const { deps, calls } = setup({
    executeErrors: [inputError],
    store,
    accounts: [
      { id: "ca_gmail_one", toolkit: "gmail" },
      { id: "ca_gmail_two", toolkit: "gmail" }
    ]
  });
  const ref = await accountRefFor("user_one", "gmail", "ca_gmail_two");
  const first = await executeDiscoveredAction(
    deps,
    TOOL.slug,
    { query: "from:github" },
    { accountRef: ref }
  );
  assert.equal(first.status, "input_required");
  if (first.status !== "input_required") throw new Error("Expected input");
  const saved = [...continuationMap.values()][0];
  assert.equal(saved?.accountRef, ref);
  assert.equal(saved?.accountId, "ca_gmail_two");
  const resumed = await resumeDiscoveredAction(deps, first.continuationId, {
    recipient: { action: "accept", content: { value: "person@example.com" } }
  });
  assert.equal(resumed.status, "completed");
  const args = calls[1]?.args as { tools: Array<{ account?: string }> };
  assert.equal(args.tools[0]?.account, "ca_gmail_two");
});

// ── Write continuation ───────────────────────────────────────────────

test("a write continuation keeps approval binding and prevents replay", async () => {
  const writeTool: DiscoveredTool = {
    ...TOOL,
    slug: "GMAIL_SEND_EMAIL",
    description: "Send an email."
  };
  const inputError = Object.assign(new Error("private SDK error"), {
    name: "ComposioToolInputRequiredError",
    inputRequests: {
      confirm: {
        type: "text",
        message: "Confirm sending",
        requestedSchema: { type: "string" }
      }
    },
    requestState: "opaque-write-state"
  });
  const continuationMap = new Map<string, SessionAdapterContinuation>();
  const store: SessionAdapterContinuationStore = {
    get: async (key) => continuationMap.get(key),
    put: async (key, value) => {
      continuationMap.set(key, value);
    },
    delete: async (key) => {
      continuationMap.delete(key);
    },
    withLock: async (_key, operation) => operation()
  };
  const { deps, calls } = setup({
    tool: writeTool,
    executeErrors: [inputError],
    store,
    result: {
      resultType: "completed",
      data: {
        results: [
          {
            tool_slug: writeTool.slug,
            response: { resultType: "completed", data: { id: "sent_test" } }
          }
        ]
      }
    }
  });
  await assert.rejects(
    executeDiscoveredAction(deps, writeTool.slug, { query: "test" }),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "approval_required"
  );
  assert.equal(calls.length, 0);

  const first = await executeDiscoveredAction(
    deps,
    writeTool.slug,
    { query: "test" },
    { approvedWrite: true }
  );
  assert.equal(first.status, "input_required");
  if (first.status !== "input_required") throw new Error("Expected input");
  const saved = [...continuationMap.values()][0];
  assert.equal(saved?.approvedWrite, true);
  assert.equal(saved?.requestState, "opaque-write-state");

  const resumed = await resumeDiscoveredAction(deps, first.continuationId, {
    confirm: { action: "accept", content: { value: "yes" } }
  });
  assert.equal(resumed.status, "completed");
  assert.equal(calls.length, 2);
  await assert.rejects(
    resumeDiscoveredAction(deps, first.continuationId, {
      confirm: { action: "accept", content: { value: "yes" } }
    }),
    (error: unknown) =>
      error instanceof ComposioSetupError &&
      error.code === "invalid_continuation"
  );
  assert.equal(calls.length, 2);
});

// ── Multi-action plans ───────────────────────────────────────────────

const READ_ONE: DiscoveredTool = TOOL;
const READ_TWO: DiscoveredTool = {
  ...TOOL,
  slug: "GMAIL_LIST_LABELS",
  description: "List labels."
};

function planSetup(options: Parameters<typeof setup>[0] = {}) {
  const harness = setup(options);
  harness.registry.remember([READ_TWO]);
  return harness;
}

test("normalizes a plan and rejects cycles or duplicate IDs", () => {
  assert.equal(
    normalizeActionPlan([{ id: "a", toolSlug: "GMAIL_GET_PROFILE" }]).length,
    1
  );
  assert.throws(
    () =>
      normalizeActionPlan([
        { id: "a", toolSlug: "GMAIL_GET_PROFILE", dependsOn: ["b"] },
        { id: "b", toolSlug: "GMAIL_GET_PROFILE", dependsOn: ["a"] }
      ]),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "invalid_arguments"
  );
  assert.throws(
    () =>
      normalizeActionPlan([
        { id: "a", toolSlug: "GMAIL_GET_PROFILE" },
        { id: "a", toolSlug: "GMAIL_GET_PROFILE" }
      ]),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "invalid_arguments"
  );
});

test("runs independent plan steps in one multi-execute call", async () => {
  const dataFor = (label: string) => ({
    messages: [
      {
        from: "GitHub",
        subject: label,
        date: "2027-01-01T10:00:00Z"
      }
    ]
  });
  const { deps, calls } = planSetup({
    resultFor: (slug) => ({
      resultType: "completed",
      data: dataFor(slug === READ_TWO.slug ? "Labels" : "Messages")
    })
  });
  const plan = await executeDiscoveredActionPlan(deps, [
    { id: "one", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    { id: "two", toolSlug: READ_TWO.slug, arguments: { query: "b" } }
  ]);
  assert.equal(plan.status, "completed", JSON.stringify(plan.results));
  assert.equal(plan.results.length, 2);
  assert.equal(calls.length, 1);
  const args = calls[0]?.args as { tools: unknown[] };
  assert.equal(args.tools.length, 2);
});

test("runs dependent plan steps in order and skips dependents of a failure", async () => {
  const { deps, calls } = planSetup({
    resultFor: (slug) =>
      slug === READ_TWO.slug
        ? { resultType: "failed", data: {} }
        : {
            resultType: "completed",
            data: {
              messages: [
                {
                  from: "GitHub",
                  subject: "First step",
                  date: "2027-01-01T10:00:00Z"
                }
              ]
            }
          }
  });
  const ordered = await executeDiscoveredActionPlan(deps, [
    { id: "first", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    {
      id: "second",
      toolSlug: READ_TWO.slug,
      arguments: { query: "b" },
      dependsOn: ["first"]
    },
    {
      id: "third",
      toolSlug: READ_TWO.slug,
      arguments: { query: "c" },
      dependsOn: ["second"]
    }
  ]);
  assert.equal(ordered.status, "partially_completed");
  assert.equal(calls.length, 2);
  assert.deepEqual(
    ordered.results.map((item) => [item.id, item.status]),
    [
      ["first", "completed"],
      ["second", "failed"],
      ["third", "skipped"]
    ]
  );
});

test("blocks a write plan until the server approves the exact plan", async () => {
  const writeTool: DiscoveredTool = {
    ...TOOL,
    slug: "GMAIL_SEND_EMAIL",
    description: "Send an email."
  };
  const { deps, calls, registry } = planSetup({
    tool: writeTool,
    resultFor: () => ({ resultType: "completed", data: { id: "sent_test" } })
  });
  registry.remember([writeTool]);
  const plan = [
    { id: "send", toolSlug: writeTool.slug, arguments: { query: "test" } }
  ];
  await assert.rejects(
    executeDiscoveredActionPlan(deps, plan),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "approval_required"
  );
  assert.equal(calls.length, 0);
  const approved = await executeDiscoveredActionPlan(deps, plan, {
    approvedWrite: true
  });
  assert.equal(approved.status, "completed");
  assert.equal(calls.length, 1);
});

test("cancellation stops a plan before any provider call", async () => {
  const controller = new AbortController();
  controller.abort();
  const { deps, calls } = planSetup();
  await assert.rejects(
    executeDiscoveredActionPlan(
      deps,
      [{ id: "one", toolSlug: READ_ONE.slug, arguments: { query: "a" } }],
      { signal: controller.signal }
    ),
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === "cancelled"
  );
  assert.equal(calls.length, 0);
});

test("one failed action in a successful batch envelope is never completed", async () => {
  const { deps, calls } = planSetup({
    resultFor: (slug) =>
      slug === READ_TWO.slug
        ? { resultType: "failed", data: {} }
        : {
            resultType: "completed",
            data: {
              messages: [
                {
                  from: "GitHub",
                  subject: "Independent success",
                  date: "2027-01-01T10:00:00Z"
                }
              ]
            }
          }
  });
  const plan = await executeDiscoveredActionPlan(deps, [
    { id: "one", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    { id: "two", toolSlug: READ_TWO.slug, arguments: { query: "b" } }
  ]);
  assert.equal(calls.length, 1);
  assert.equal(plan.status, "partially_completed");
  assert.deepEqual(
    plan.results.map((item) => [item.id, item.status]),
    [
      ["one", "completed"],
      ["two", "failed"]
    ]
  );
});

test("missing and unexpected batch results fail safely", async () => {
  const missing = planSetup({
    resultFor: (slug) =>
      slug === READ_TWO.slug
        ? undefined
        : { resultType: "completed", data: { messages: [] } }
  });
  const missingPlan = await executeDiscoveredActionPlan(missing.deps, [
    { id: "one", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    { id: "two", toolSlug: READ_TWO.slug, arguments: { query: "b" } }
  ]);
  assert.equal(missingPlan.status, "failed");
  assert.deepEqual(
    missingPlan.results.map((item) => item.status),
    ["failed", "failed"]
  );
  assert.equal(missing.calls.length, 1);

  const extra = planSetup({
    result: {
      resultType: "completed",
      data: {
        results: [
          {
            tool_slug: READ_ONE.slug,
            index: 0,
            response: { resultType: "completed", data: { messages: [] } }
          },
          {
            tool_slug: READ_TWO.slug,
            index: 1,
            response: { resultType: "completed", data: { messages: [] } }
          },
          {
            tool_slug: READ_TWO.slug,
            index: 2,
            response: { resultType: "completed", data: { messages: [] } }
          }
        ]
      }
    }
  });
  const extraPlan = await executeDiscoveredActionPlan(extra.deps, [
    { id: "one", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    { id: "two", toolSlug: READ_TWO.slug, arguments: { query: "b" } }
  ]);
  assert.equal(extraPlan.status, "failed");
  assert.deepEqual(
    extraPlan.results.map((item) => item.status),
    ["failed", "failed"]
  );

  const duplicate = planSetup({
    result: {
      resultType: "completed",
      data: {
        results: [
          {
            tool_slug: READ_ONE.slug,
            index: 0,
            response: { resultType: "completed", data: { messages: [] } }
          },
          {
            tool_slug: READ_ONE.slug,
            index: 0,
            response: { resultType: "completed", data: { messages: [] } }
          }
        ]
      }
    }
  });
  const duplicatePlan = await executeDiscoveredActionPlan(duplicate.deps, [
    { id: "one", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    { id: "two", toolSlug: READ_TWO.slug, arguments: { query: "b" } }
  ]);
  assert.equal(duplicatePlan.status, "failed");
  assert.deepEqual(
    duplicatePlan.results.map((item) => item.status),
    ["failed", "failed"]
  );
});

test("a dependent action does not run after its dependency fails", async () => {
  const { deps, calls } = planSetup({
    resultFor: (slug) =>
      slug === READ_ONE.slug
        ? { resultType: "failed", data: {} }
        : { resultType: "completed", data: { messages: [] } }
  });
  const plan = await executeDiscoveredActionPlan(deps, [
    { id: "first", toolSlug: READ_ONE.slug, arguments: { query: "a" } },
    {
      id: "second",
      toolSlug: READ_TWO.slug,
      arguments: { query: "b" },
      dependsOn: ["first"]
    }
  ]);
  assert.equal(calls.length, 1);
  assert.equal(plan.status, "failed");
  assert.deepEqual(
    plan.results.map((item) => [item.id, item.status]),
    [
      ["first", "failed"],
      ["second", "skipped"]
    ]
  );
});
