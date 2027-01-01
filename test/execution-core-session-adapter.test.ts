import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ComposioSetupError,
  type ComposioClient,
  type ComposioSession
} from "../src/composio.ts";
import { DiscoveryRegistry, type DiscoveredTool } from "../src/discovery.ts";
import {
  executeDiscoveredAction,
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
  } = {}
) {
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
      args: unknown,
      executeOptions?: unknown
    ) => {
      calls.push({ slug, args, options: executeOptions });
      const nextError = executionErrors.shift();
      if (nextError) throw nextError;
      if (options.executeError) throw options.executeError;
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

  const deps: SessionAdapterDeps = {
    client: {} as ComposioClient,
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
      arguments: { query: "from:github", max_results: 5 }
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
