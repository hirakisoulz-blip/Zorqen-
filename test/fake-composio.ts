// A fake Composio client for the tests. It follows the SDK shapes that the
// server module reads, and it enforces the session toolkit restriction the
// way the real API does, so a missing server check still fails a test.
import type { ComposioClient } from "../src/composio.ts";

export interface FakeAccount {
  id: string;
  userId: string;
  toolkit: string;
  status: string;
}

export interface FakeSearchTool {
  slug: string;
  toolkit: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** Return only a schema reference, like the real API does for big tools. */
  schemaRefOnly?: boolean;
  /** The full schema that the catalogue returns for this tool. */
  fullSchema?: Record<string, unknown>;
  /** Override the toolkit the catalogue reports, to test a mismatch. */
  catalogueToolkit?: string;
  /** Return metadata without the schema from the single-tool endpoint. */
  emptySingleSchema?: boolean;
}

export interface FakeOptions {
  /** Toolkit slugs the catalogue knows about. */
  catalogue?: string[];
  /** Connected accounts on the platform, for every user. */
  accounts?: FakeAccount[];
  /** Apps that need no sign-in. */
  noAuth?: string[];
  /** Meta-tools returned by a session. */
  metaTools?: Record<string, unknown>;
  /** The hosted link a session returns. */
  redirectUrl?: string | null;
  /** The toolkit a completed verifier URI reports. */
  completedToolkit?: string;
  /** Verifier URIs that were already redeemed, to test replay. */
  usedSessionUris?: string[];
  /** Force the id a session reports as its active account. */
  sessionActiveAccountId?: string;
  /** Tools a session search can return. Filtered by the session toolkits. */
  searchTools?: FakeSearchTool[];
  /** Replace the whole search response with this value. */
  searchResponse?: Record<string, unknown>;
  /** Session IDs that the provider reports as missing when resumed. */
  missingSessionIds?: string[];
  /** HTTP status returned when a configured session ID is missing. */
  missingSessionStatus?: number;
  /** Simulate Composio pausing execution for user input. */
  inputRequired?: boolean;
  /** What one session.execute call returns. */
  executeResult?: {
    data?: unknown;
    error?: string | null;
    resultType?: "completed" | "failed" | "blocked";
    blockReason?: {
      type: "request_blocked" | "response_blocked";
      hookId: string;
    };
  };
  /** Per-tool results for multi-action tests. */
  perToolResults?: Record<
    string,
    {
      data?: unknown;
      error?: string | null;
      resultType?: "completed" | "failed" | "blocked";
    }
  >;
  /** One message for each method that must fail. */
  fail?: Partial<
    Record<
      | "create"
      | "use"
      | "authorize"
      | "getMany"
      | "list"
      | "delete"
      | "completeAuth"
      | "search"
      | "retrieveTool"
      | "retrieveTools"
      | "execute",
      string
    >
  >;
}

export function defaultMetaTools(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    COMPOSIO_SEARCH_TOOLS: { description: "search" },
    COMPOSIO_GET_TOOL_SCHEMAS: { description: "schemas" },
    COMPOSIO_MANAGE_CONNECTIONS: { description: "connections" },
    COMPOSIO_MULTI_EXECUTE_TOOL: { description: "execute" },
    ...overrides
  };
}

export function createFakeClient(options: FakeOptions = {}) {
  const catalogue = options.catalogue ?? ["gmail", "slack", "github"];
  const noAuth = options.noAuth ?? [];
  const accounts: FakeAccount[] = [...(options.accounts ?? [])];

  const calls = {
    create: [] as Array<{ userId: string; config: Record<string, unknown> }>,
    use: [] as string[],
    authorize: [] as Array<{ toolkit: string; callbackUrl?: string }>,
    getMany: [] as string[][],
    sessionToolkits: [] as string[][],
    list: [] as Array<{ userIds?: string[]; toolkitSlugs?: string[] }>,
    deleted: [] as string[],
    completed: [] as Array<{ userId: string; sessionUri: string }>,
    search: [] as Array<{ query: string; toolkits?: string[] }>,
    meta: [] as Array<{
      slug: string;
      arguments: Record<string, unknown>;
      inputResponses?: Record<string, unknown>;
      requestState?: unknown;
    }>,
    retrieveTool: [] as string[],
    retrieveTools: [] as string[][],
    execute: [] as Array<{
      toolSlug: string;
      arguments: Record<string, unknown>;
      toolkits?: string[];
      tools?: Record<string, unknown>;
      account?: string;
      inputResponses?: Record<string, unknown>;
      requestState?: unknown;
    }>
  };

  function mustFail(method: keyof NonNullable<FakeOptions["fail"]>) {
    const message = options.fail?.[method];
    if (message) throw new Error(message);
  }

  const session = {
    sessionId: "session_test",
    authorize: async (toolkit: string, opts?: { callbackUrl?: string }) => {
      calls.authorize.push({ toolkit, callbackUrl: opts?.callbackUrl });
      mustFail("authorize");
      const allowed = (calls.create.at(-1)?.config.toolkits ?? []) as string[];
      if (!allowed.includes(toolkit)) {
        throw new Error(
          `[Session Restriction] Toolkit '${toolkit}' is not allowed for this session.`
        );
      }
      return {
        id: "ca_new_account",
        status: "INITIATED",
        redirectUrl:
          options.redirectUrl === undefined
            ? "https://connect.composio.dev/link/lk_test"
            : options.redirectUrl,
        waitForConnection: async () => {
          throw new Error("not used in tests");
        },
        toJSON() {
          return { id: "ca_new_account" };
        },
        toString() {
          return "{}";
        }
      };
    },
    tools: async () => options.metaTools ?? defaultMetaTools(),
    executeMeta: async (
      slug: string,
      args: Record<string, unknown> = {},
      executeOptions?: {
        inputResponses?: Record<string, unknown>;
        requestState?: unknown;
      }
    ) => {
      calls.meta.push({
        slug,
        arguments: args,
        inputResponses: executeOptions?.inputResponses,
        requestState: executeOptions?.requestState
      });
      const allowed = (calls.create.at(-1)?.config.toolkits ?? []) as string[];
      if (slug === "COMPOSIO_SEARCH_TOOLS") {
        const queries = Array.isArray(args.queries) ? args.queries : [];
        const first =
          queries[0] && typeof queries[0] === "object"
            ? (queries[0] as Record<string, unknown>)
            : {};
        const query = typeof first.use_case === "string" ? first.use_case : "";
        const found = await session.search({ query, toolkits: allowed });
        return {
          resultType: "completed",
          data: { data: found, session_id: "workflow_test" }
        };
      }
      if (slug === "COMPOSIO_GET_TOOL_SCHEMAS") {
        const slugs = Array.isArray(args.tool_slugs) ? args.tool_slugs : [];
        const tool_schemas: Record<string, unknown> = {};
        for (const value of slugs) {
          if (typeof value !== "string") continue;
          const response = await client.tools.getRawComposioTools({
            tools: [value]
          });
          const rows = Array.isArray(response)
            ? response
            : Array.isArray((response as { items?: unknown[] }).items)
              ? (response as { items: unknown[] }).items
              : [];
          const item = rows[0] as Record<string, unknown> | undefined;
          if (!item) continue;
          tool_schemas[value] = {
            slug: item.slug,
            toolkit: (item.toolkit as Record<string, unknown> | undefined)
              ?.slug,
            description: item.description,
            input_schema: item.inputParameters ?? item.input_parameters
          };
        }
        return { resultType: "completed", data: { tool_schemas } };
      }
      if (slug === "COMPOSIO_MULTI_EXECUTE_TOOL") {
        const rows = Array.isArray(args.tools) ? args.tools : [];
        if (rows.length === 0) {
          return {
            resultType: "completed",
            data: { successful: false, results: [] }
          };
        }
        const outcomeRows: Array<Record<string, unknown>> = [];
        let topResultType: "completed" | "failed" | "blocked" = "completed";
        let topBlock: Record<string, unknown> | undefined;
        for (const [index, raw] of rows.entries()) {
          const item =
            raw && typeof raw === "object"
              ? (raw as Record<string, unknown>)
              : {};
          const toolSlug =
            typeof item.tool_slug === "string" ? item.tool_slug : "";
          const toolArgs =
            item.arguments && typeof item.arguments === "object"
              ? (item.arguments as Record<string, unknown>)
              : {};
          const account =
            typeof item.account === "string" ? item.account : undefined;
          const result = await session.execute(toolSlug, toolArgs, {
            ...executeOptions,
            ...(account ? { account } : {})
          });
          if (rows.length === 1) {
            topResultType = result.resultType;
            if (result.blockReason) topBlock = result.blockReason;
          }
          outcomeRows.push({
            tool_slug: toolSlug,
            index,
            ...(account ? { account } : {}),
            response: {
              resultType: result.resultType,
              successful: result.resultType === "completed",
              data: result.data,
              error: result.error
            },
            ...(result.error ? { error: result.error } : {})
          });
        }
        const successCount = outcomeRows.filter(
          (row) =>
            (row.response as { resultType?: string }).resultType === "completed"
        ).length;
        return {
          resultType: topResultType,
          ...(topBlock ? { blockReason: topBlock } : {}),
          data: {
            results: outcomeRows,
            total_count: outcomeRows.length,
            success_count: successCount,
            error_count: outcomeRows.length - successCount
          }
        };
      }
      throw new Error("Unexpected meta-tool: " + slug);
    },
    search: async (params: { query: string; toolkits?: string[] }) => {
      calls.search.push(params);
      mustFail("search");
      if (options.searchResponse) return options.searchResponse;

      const allowed = (calls.create.at(-1)?.config.toolkits ?? []) as string[];
      const userId = calls.create.at(-1)?.userId;
      // A simple whole-word match, so a query reaches only relevant tools.
      const words = params.query
        .toLowerCase()
        .split(/\s+/)
        .filter((word) => word.length >= 3);
      const tools = (options.searchTools ?? []).filter((tool) => {
        if (!allowed.includes(tool.toolkit)) return false;
        if (words.length === 0) return false;
        const text = `${tool.slug} ${tool.description ?? ""}`.toLowerCase();
        return words.some((word) =>
          new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`).test(text)
        );
      });

      const toolSchemas: Record<string, unknown> = {};
      for (const tool of tools) {
        toolSchemas[tool.slug] = {
          toolkit: tool.toolkit,
          toolSlug: tool.slug,
          description: tool.description ?? `${tool.slug} test tool`,
          hasFullSchema: !tool.schemaRefOnly,
          ...(tool.inputSchema && !tool.schemaRefOnly
            ? { inputSchema: tool.inputSchema }
            : {}),
          ...(tool.outputSchema && !tool.schemaRefOnly
            ? { outputSchema: tool.outputSchema }
            : {}),
          ...(tool.schemaRefOnly
            ? {
                schemaRef: {
                  args: { toolSlugs: [tool.slug] },
                  tool: "COMPOSIO_GET_TOOL_SCHEMAS"
                }
              }
            : {})
        };
      }

      return {
        success: true,
        error: null,
        results: tools.length
          ? [
              {
                toolkits: [...new Set(tools.map((tool) => tool.toolkit))],
                index: 0,
                useCase: params.query,
                primaryToolSlugs: tools.map((tool) => tool.slug),
                relatedToolSlugs: [],
                executionGuidance: `Use these tools for: ${params.query}`
              }
            ]
          : [],
        toolSchemas,
        toolkitConnectionStatuses: allowed.map((slug) => ({
          description: `${slug} test app`,
          toolkit: slug,
          hasActiveConnection: accounts.some(
            (account) =>
              account.userId === userId &&
              account.toolkit === slug &&
              account.status === "ACTIVE"
          ),
          statusMessage: "test status"
        })),
        nextStepsGuidance: ["test guidance"],
        session: {
          id: "session_test",
          instructions: "test",
          generateId: false
        },
        timeInfo: {
          message: "test",
          currentTimeUtc: "2026-01-01T00:00:00.000Z",
          currentTimeUtcEpochSeconds: 1767225600
        }
      };
    },
    // Execute one tool inside the session. Like the real API, the session
    // toolkit list and the per-toolkit enable list both apply, so a missing
    // server check still fails a test.
    execute: async (
      toolSlug: string,
      args?: Record<string, unknown>,
      executeOptions?: {
        account?: string;
        inputResponses?: Record<string, unknown>;
        requestState?: unknown;
      }
    ) => {
      const config = (calls.create.at(-1)?.config ?? {}) as {
        toolkits?: string[];
        tools?: Record<string, { enable?: string[] } | string[]>;
      };
      calls.execute.push({
        toolSlug,
        arguments: args ?? {},
        toolkits: config.toolkits,
        tools: config.tools as Record<string, unknown> | undefined,
        ...(executeOptions?.account ? { account: executeOptions.account } : {}),
        inputResponses: executeOptions?.inputResponses,
        requestState: executeOptions?.requestState
      });
      mustFail("execute");
      if (options.inputRequired && !executeOptions?.inputResponses) {
        const error = new Error("Additional input is required");
        error.name = "ComposioToolInputRequiredError";
        Object.assign(error, {
          inputRequests: {
            request_test: {
              type: "elicitation",
              mode: "form",
              message: "Confirm this action",
              requestedSchema: { type: "object" }
            }
          },
          requestState: "opaque_test_state"
        });
        throw error;
      }

      const tool = (options.searchTools ?? []).find(
        (entry) => entry.slug === toolSlug
      );
      const toolkit = tool?.toolkit ?? toolSlug.split("_")[0]?.toLowerCase();
      const allowedToolkits = config.toolkits ?? [];
      if (!toolkit || !allowedToolkits.includes(toolkit)) {
        throw new Error(
          `[Session Restriction] Toolkit '${toolkit}' is not allowed for this session.`
        );
      }
      const filter = toolkit ? config.tools?.[toolkit] : undefined;
      if (filter !== undefined) {
        const enabled = Array.isArray(filter) ? filter : filter?.enable;
        if (!enabled || !enabled.includes(toolSlug)) {
          throw new Error(
            `[Session Restriction] Tool '${toolSlug}' is not enabled for this session.`
          );
        }
      }

      const override = options.perToolResults?.[toolSlug];
      const selected = override
        ? { ...options.executeResult, ...override }
        : options.executeResult;
      const resultType = selected?.resultType ?? "completed";
      return {
        data: selected?.data ?? {
          messages: [{ id: "msg_one", subject: "Test message" }]
        },
        error: selected?.error ?? null,
        logId: "log_test",
        resultType,
        ...(selected?.blockReason ? { blockReason: selected.blockReason } : {})
      };
    },

    // The real session only reports ACTIVE connections for its own user.
    toolkits: async (opts?: { toolkits?: string[] }) => {
      const requested = opts?.toolkits ?? [];
      calls.sessionToolkits.push(requested);
      const userId = calls.create.at(-1)?.userId;
      return {
        items: requested.map((slug) => {
          const active = options.sessionActiveAccountId
            ? {
                id: options.sessionActiveAccountId,
                userId,
                toolkit: slug,
                status: "ACTIVE"
              }
            : accounts.find(
                (account) =>
                  account.userId === userId &&
                  account.toolkit === slug &&
                  account.status === "ACTIVE"
              );
          return {
            slug,
            name: slug.charAt(0).toUpperCase() + slug.slice(1),
            isNoAuth: noAuth.includes(slug),
            connection: active
              ? {
                  isActive: true,
                  connectedAccount: { id: active.id, status: "ACTIVE" }
                }
              : { isActive: false }
          };
        }),
        cursor: undefined,
        totalPages: 1
      };
    }
  };

  const createSession = async (
    userId: string,
    config: Record<string, unknown>
  ) => {
    calls.create.push({ userId, config });
    mustFail("create");
    return session;
  };

  const client = {
    create: createSession,
    sessions: {
      create: createSession,
      use: async (sessionId: string) => {
        calls.use.push(sessionId);
        mustFail("use");
        if (options.missingSessionIds?.includes(sessionId)) {
          throw Object.assign(new Error("Session not found"), {
            // @composio/core exposes the HTTP response status as statusCode
            // on ComposioError (the SDK's public error shape).
            statusCode: options.missingSessionStatus ?? 404
          });
        }
        return session;
      }
    },
    tools: {
      // Read-only catalogue lookup. It returns metadata and the input schema,
      // and it never needs a user session or a connection.
      getRawComposioToolBySlug: async (slug: string) => {
        calls.retrieveTool.push(slug);
        mustFail("retrieveTool");
        const tool = (options.searchTools ?? []).find(
          (entry) => entry.slug === slug
        );
        const inputParameters = tool?.fullSchema ?? tool?.inputSchema;
        if (!tool || !inputParameters) {
          throw new Error("404 tool or schema not found");
        }
        return {
          slug,
          name: slug,
          description: tool.description,
          toolkit: {
            slug: tool.catalogueToolkit ?? tool.toolkit,
            name: tool.catalogueToolkit ?? tool.toolkit
          },
          ...(tool.emptySingleSchema ? {} : { inputParameters })
        };
      },
      getRawComposioTools: async (query: { tools?: string[] }) => {
        const slugs = query.tools ?? [];
        calls.retrieveTools.push(slugs);
        mustFail("retrieveTools");
        return (options.searchTools ?? [])
          .filter((tool) => slugs.includes(tool.slug))
          .map((tool) => ({
            slug: tool.slug,
            name: tool.slug,
            description: tool.description,
            toolkit: {
              slug: tool.catalogueToolkit ?? tool.toolkit,
              name: tool.catalogueToolkit ?? tool.toolkit
            },
            inputParameters: tool.fullSchema ?? tool.inputSchema
          }))
          .filter((tool) => tool.inputParameters);
      }
    },
    toolkits: {
      getMany: async (slugs: string[]) => {
        calls.getMany.push(slugs);
        mustFail("getMany");
        return slugs
          .filter((slug) => catalogue.includes(slug))
          .map((slug) => ({
            slug,
            name: slug.charAt(0).toUpperCase() + slug.slice(1),
            noAuth: noAuth.includes(slug),
            meta: {
              description: `${slug} is a test app used by the unit tests.`
            }
          }));
      }
    },
    connectedAccounts: {
      list: async (params: { userIds?: string[]; toolkitSlugs?: string[] }) => {
        calls.list.push(params);
        mustFail("list");
        const userIds = params.userIds ?? [];
        const toolkits = params.toolkitSlugs ?? [];
        return {
          items: accounts
            .filter(
              (account) =>
                userIds.includes(account.userId) &&
                toolkits.includes(account.toolkit)
            )
            .map((account) => ({
              id: account.id,
              status: account.status,
              toolkit: { slug: account.toolkit },
              authConfig: {
                id: "auth_config_internal",
                isComposioManaged: true,
                isDisabled: false
              },
              state: { authScheme: "OAUTH2", access_token: "secret_token" },
              isDisabled: false,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              statusReason: null
            })),
          cursor: undefined,
          totalPages: 1
        };
      },
      delete: async (id: string) => {
        calls.deleted.push(id);
        mustFail("delete");
        const index = accounts.findIndex((account) => account.id === id);
        if (index >= 0) accounts.splice(index, 1);
        return { success: true };
      },
      completeAuth: async (params: { userId: string; sessionUri: string }) => {
        calls.completed.push(params);
        mustFail("completeAuth");
        if (options.usedSessionUris?.includes(params.sessionUri)) {
          throw new Error("404 session already redeemed");
        }
        const pending = accounts.find(
          (account) =>
            account.userId === params.userId &&
            account.toolkit === (options.completedToolkit ?? "gmail") &&
            account.status !== "ACTIVE"
        );
        if (!pending) {
          throw new Error("400 the pending connection belongs to another user");
        }
        pending.status = "ACTIVE";
        return {
          connectedAccountId: "ca_completed",
          toolkitSlug: options.completedToolkit ?? "gmail"
        };
      }
    }
  };

  return { client: client as unknown as ComposioClient, calls, accounts };
}
