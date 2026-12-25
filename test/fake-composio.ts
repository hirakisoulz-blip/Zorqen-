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
  /** One message for each method that must fail. */
  fail?: Partial<
    Record<
      "create" | "authorize" | "getMany" | "list" | "delete" | "completeAuth",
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
    authorize: [] as Array<{ toolkit: string; callbackUrl?: string }>,
    getMany: [] as string[][],
    list: [] as Array<{ userIds?: string[]; toolkitSlugs?: string[] }>,
    deleted: [] as string[],
    completed: [] as Array<{ userId: string; sessionUri: string }>
  };

  function mustFail(method: keyof NonNullable<FakeOptions["fail"]>) {
    const message = options.fail?.[method];
    if (message) throw new Error(message);
  }

  const session = {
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
    tools: async () => options.metaTools ?? defaultMetaTools()
  };

  const client = {
    create: async (userId: string, config: Record<string, unknown>) => {
      calls.create.push({ userId, config });
      mustFail("create");
      return session;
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
        return {
          connectedAccountId: "ca_completed",
          toolkitSlug: options.completedToolkit ?? "gmail"
        };
      }
    }
  };

  return { client: client as unknown as ComposioClient, calls, accounts };
}
