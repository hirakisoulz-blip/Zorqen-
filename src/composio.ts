// Server-only Composio integration for Zorqen.
//
// Rules for this module:
// - It runs on the Worker only. Never import it from React code except for
//   types.
// - The Composio API key comes from the Worker environment. It never leaves
//   the server and is never logged or returned.
// - Every call is scoped to one verified Clerk user. The browser never sends a
//   Composio user ID.
// - The toolkit allowlist is always read from the Worker environment inside
//   the functions below. A caller cannot pass its own list.
// - Only the four approved meta-tools reach the model. The remote shell and
//   remote workbench tools are disabled on the session itself and also
//   filtered here, so a change on either side cannot expose them.
import { Composio } from "@composio/core";
import { VercelProvider } from "@composio/vercel";

// ── Settings ──────────────────────────────────────────────────────────

/** Prefix for every Zorqen-owned Composio user ID. */
export const COMPOSIO_USER_PREFIX = "zorqen_";

/** Clerk user IDs are opaque and use only these characters. */
const CLERK_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,191}$/;

/** Toolkit slugs are lowercase: a letter, then letters, digits or underscores. */
const TOOLKIT_SLUG_PATTERN = /^[a-z][a-z0-9_]{1,62}$/;

/** A short allowlist keeps one session from pulling in the whole catalogue. */
const MAX_TOOLKITS = 25;

/** Long provider descriptions are cut to one short line for the card. */
const MAX_DESCRIPTION_LENGTH = 160;

/**
 * The only Composio meta-tools that may reach the AI model.
 *
 * - `COMPOSIO_SEARCH_TOOLS`: finds tools by use case. Read-only discovery.
 * - `COMPOSIO_GET_TOOL_SCHEMAS`: reads input schemas. Read-only.
 * - `COMPOSIO_MANAGE_CONNECTIONS`: starts and checks connections for the
 *   session's allowlisted toolkits only.
 * - `COMPOSIO_MULTI_EXECUTE_TOOL`: runs toolkit tools for the signed-in
 *   user. Some calls change data in the user's external apps, so a later
 *   stage must gate these calls with explicit user approval.
 */
export const ALLOWED_META_TOOLS = [
  "COMPOSIO_SEARCH_TOOLS",
  "COMPOSIO_GET_TOOL_SCHEMAS",
  "COMPOSIO_MANAGE_CONNECTIONS",
  "COMPOSIO_MULTI_EXECUTE_TOOL"
] as const;

export type AllowedMetaTool = (typeof ALLOWED_META_TOOLS)[number];

/** Tools that give remote code execution. They must never reach the model. */
export const EXCLUDED_META_TOOLS = [
  "COMPOSIO_REMOTE_BASH_TOOL",
  "COMPOSIO_REMOTE_WORKBENCH"
] as const;

// ── Errors ────────────────────────────────────────────────────────────

export type ComposioErrorCode =
  | "not_configured"
  | "invalid_allowlist"
  | "invalid_identity"
  | "unsupported_toolkit"
  | "not_connected"
  | "session_failed"
  | "tools_unavailable"
  | "apps_failed"
  | "connect_failed"
  | "disconnect_failed"
  | "callback_failed";

/**
 * A safe, typed error. The message is written for users and never contains
 * keys, tokens, account IDs or raw SDK responses.
 */
export class ComposioSetupError extends Error {
  readonly code: ComposioErrorCode;

  constructor(code: ComposioErrorCode, message: string) {
    super(message);
    this.name = "ComposioSetupError";
    this.code = code;
  }
}

/** Turn any thrown value into a safe user-facing message plus its code. */
export function describeComposioError(error: unknown): {
  code: ComposioErrorCode | "unknown";
  message: string;
} {
  if (error instanceof ComposioSetupError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "unknown",
    message: "The app service is unavailable right now. Please try again later."
  };
}

const NOT_CONFIGURED_MESSAGE =
  "External apps are not set up on this server yet. Please try again later.";

const BAD_ALLOWLIST_MESSAGE =
  "External apps are not set up correctly on this server.";

// ── Identity ──────────────────────────────────────────────────────────

/**
 * Derive the Composio user ID from a verified Clerk user ID.
 *
 * The only input is the server-side Clerk identity. A missing or unusual ID
 * is rejected instead of cleaned up, so two users can never collapse into one
 * Composio identity.
 */
export function composioUserId(clerkUserId: string): string {
  const value = typeof clerkUserId === "string" ? clerkUserId.trim() : "";
  if (!CLERK_USER_ID_PATTERN.test(value)) {
    throw new ComposioSetupError(
      "invalid_identity",
      "We could not confirm your account. Please sign in again."
    );
  }
  return `${COMPOSIO_USER_PREFIX}${value}`;
}

// ── Toolkit allowlist ─────────────────────────────────────────────────

/**
 * Parse the owner-controlled `COMPOSIO_TOOLKITS` value.
 *
 * Format: comma-separated slugs, for example `gmail,slack,github`.
 * Values are trimmed and lowercased, then validated. Duplicates are removed
 * and order is kept. Any bad entry fails the whole list (fail closed).
 */
export function parseToolkitAllowlist(raw: string | undefined): string[] {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) {
    throw new ComposioSetupError("not_configured", NOT_CONFIGURED_MESSAGE);
  }

  const toolkits: string[] = [];
  for (const entry of text.split(",")) {
    const slug = entry.trim().toLowerCase();
    if (!slug) {
      throw new ComposioSetupError("invalid_allowlist", BAD_ALLOWLIST_MESSAGE);
    }
    if (!TOOLKIT_SLUG_PATTERN.test(slug)) {
      throw new ComposioSetupError("invalid_allowlist", BAD_ALLOWLIST_MESSAGE);
    }
    if (!toolkits.includes(slug)) toolkits.push(slug);
  }

  if (toolkits.length > MAX_TOOLKITS) {
    throw new ComposioSetupError("invalid_allowlist", BAD_ALLOWLIST_MESSAGE);
  }

  return toolkits;
}

/** Read and validate the allowlist from the Worker environment. */
export function allowlistFromEnv(
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): string[] {
  return parseToolkitAllowlist(env.COMPOSIO_TOOLKITS);
}

/**
 * Return the normalised slug only when the current owner allowlist contains
 * it. Anything else, including a missing value, fails closed.
 *
 * The allowlist is parsed here from the Worker environment, so a route cannot
 * widen it with a browser value.
 */
export function assertAllowedToolkit(
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  slug: unknown
): string {
  const toolkits = allowlistFromEnv(env);
  const value = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  if (!TOOLKIT_SLUG_PATTERN.test(value) || !toolkits.includes(value)) {
    throw new ComposioSetupError(
      "unsupported_toolkit",
      "This app is not available in Zorqen."
    );
  }
  return value;
}

// ── Client and session ────────────────────────────────────────────────

export type ComposioClient = Composio<VercelProvider>;
type SessionConfig = NonNullable<Parameters<ComposioClient["create"]>[1]>;

/** Create the server-side Composio client. Fails closed without a key. */
export function createComposioClient(
  env: Pick<Env, "COMPOSIO_API_KEY">
): ComposioClient {
  const apiKey =
    typeof env.COMPOSIO_API_KEY === "string" ? env.COMPOSIO_API_KEY.trim() : "";
  if (!apiKey) {
    throw new ComposioSetupError("not_configured", NOT_CONFIGURED_MESSAGE);
  }
  return new Composio({ apiKey, provider: new VercelProvider() });
}

/**
 * Session settings for the default router mode.
 *
 * - `toolkits`: the allowlist is a server-side session policy, so tools from
 *   other apps cannot be searched, described, connected or run.
 * - `sandbox.enable: false`: Composio removes `COMPOSIO_REMOTE_BASH_TOOL` and
 *   `COMPOSIO_REMOTE_WORKBENCH` from the session.
 * - `manageConnections`: connection tools stay on, but only for allowlisted
 *   toolkits and without blocking waits.
 * - No `preload`: preloading costs about 15 seconds and 3 MiB (Stage 0).
 */
export function sessionConfig(toolkits: string[]): SessionConfig {
  return {
    toolkits,
    sandbox: { enable: false },
    manageConnections: { enable: true, waitForConnections: false }
  };
}

/** The session type the SDK returns, kept local to this module. */
export type ComposioSession = Awaited<ReturnType<ComposioClient["create"]>>;

/**
 * Create a Composio session for one verified Clerk user.
 *
 * The user ID is derived here from the Clerk ID, and the toolkit list is read
 * from the Worker environment, so a caller controls neither.
 */
export async function createUserSession(
  client: ComposioClient,
  clerkUserId: string,
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): Promise<{ userId: string; session: ComposioSession }> {
  const toolkits = allowlistFromEnv(env);
  const userId = composioUserId(clerkUserId);
  try {
    const session = await client.create(userId, sessionConfig(toolkits));
    return { userId, session };
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "session_failed",
      "Could not open a session for your apps. Please try again later."
    );
  }
}

// ── Meta-tool filtering ───────────────────────────────────────────────

/**
 * Keep only the four approved meta-tools.
 *
 * This is the second line of defence. The session already turns the sandbox
 * off, so the remote tools should not exist. If an excluded tool or any
 * unknown tool appears, it is dropped. If an approved tool is missing, this
 * throws, so an unexpected SDK change cannot silently widen access.
 */
export function filterAllowedMetaTools(
  tools: Record<string, unknown>
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const name of ALLOWED_META_TOOLS) {
    if (!Object.hasOwn(tools, name)) {
      throw new ComposioSetupError(
        "tools_unavailable",
        "The app tools are not available right now. Please try again later."
      );
    }
    filtered[name] = tools[name];
  }
  return filtered;
}

/** Create a user-scoped session and return only the approved meta-tools. */
export async function loadMetaToolsForUser(
  client: ComposioClient,
  clerkUserId: string,
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): Promise<{
  userId: string;
  session: ComposioSession;
  tools: Record<string, unknown>;
}> {
  const { userId, session } = await createUserSession(client, clerkUserId, env);

  let raw: Record<string, unknown>;
  try {
    raw = (await session.tools()) as unknown as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "tools_unavailable",
      "The app tools are not available right now. Please try again later."
    );
  }

  return { userId, session, tools: filterAllowedMetaTools(raw) };
}

// ── Apps catalogue and connection state ───────────────────────────────

/** What the browser may know about one app's connection. */
export type AppConnectionState =
  | "connected"
  | "pending"
  | "attention"
  | "no_auth"
  | "not_connected";

/** Safe app details for the browser. No IDs, tokens or auth configs. */
export interface AppSummary {
  slug: string;
  name: string;
  description: string;
  authRequired: boolean;
  state: AppConnectionState;
}

/** Rank connection states so one toolkit with several accounts is honest. */
const STATE_RANK: Record<AppConnectionState, number> = {
  connected: 5,
  pending: 4,
  attention: 3,
  no_auth: 2,
  not_connected: 1
};

/** Map a Composio account status to the state the card shows. */
export function appStateFor(
  status: string | undefined,
  isNoAuth: boolean
): AppConnectionState {
  switch (status) {
    case "ACTIVE":
      return "connected";
    case "INITIALIZING":
    case "INITIATED":
      return "pending";
    case "FAILED":
    case "EXPIRED":
    case "INACTIVE":
    case "REVOKED":
      return "attention";
    default:
      return isNoAuth ? "no_auth" : "not_connected";
  }
}

/** Cut a provider description to one short, plain sentence fragment. */
function shortDescription(value: unknown): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  if (text.length <= MAX_DESCRIPTION_LENGTH) return text;
  const cut = text.slice(0, MAX_DESCRIPTION_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

type AccountItem = Awaited<
  ReturnType<ComposioClient["connectedAccounts"]["list"]>
>["items"][number];

/**
 * List this user's accounts for the allowlisted toolkits.
 *
 * The filter is applied by the Composio API with the server-derived user ID,
 * so the result is scoped to the authenticated user. Items are kept only when
 * their own toolkit slug is in the allowlist.
 */
async function listUserAccounts(
  client: ComposioClient,
  userId: string,
  toolkits: string[]
): Promise<AccountItem[]> {
  const page = await client.connectedAccounts.list({
    userIds: [userId],
    toolkitSlugs: toolkits
  });
  return page.items.filter((item) => {
    const slug = item.toolkit?.slug?.toLowerCase() ?? "";
    return toolkits.includes(slug);
  });
}

/**
 * Read the enabled apps and this user's real connection state.
 *
 * The catalogue comes from the allowlist plus the provider metadata, so it
 * follows `COMPOSIO_TOOLKITS` without a frontend rebuild. `Connected` is shown
 * only when the provider reports an ACTIVE account for this user.
 */
export async function listAppsForUser(
  client: ComposioClient,
  clerkUserId: string,
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): Promise<AppSummary[]> {
  const toolkits = allowlistFromEnv(env);
  const userId = composioUserId(clerkUserId);

  let catalogue: Awaited<ReturnType<ComposioClient["toolkits"]["getMany"]>>;
  let accounts: AccountItem[];
  try {
    [catalogue, accounts] = await Promise.all([
      client.toolkits.getMany(toolkits),
      listUserAccounts(client, userId, toolkits)
    ]);
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "apps_failed",
      "Could not load your apps right now. Please try again later."
    );
  }

  const bySlug = new Map(catalogue.map((item) => [item.slug, item]));
  const stateBySlug = new Map<string, AppConnectionState>();
  for (const account of accounts) {
    const slug = account.toolkit.slug.toLowerCase();
    const next = appStateFor(account.status, false);
    const current = stateBySlug.get(slug);
    if (!current || STATE_RANK[next] > STATE_RANK[current]) {
      stateBySlug.set(slug, next);
    }
  }

  return toolkits.map((slug) => {
    const item = bySlug.get(slug);
    if (!item) {
      throw new ComposioSetupError(
        "unsupported_toolkit",
        "One of the configured apps is not supported. Please contact the owner."
      );
    }
    const isNoAuth = Boolean(item.noAuth);
    return {
      slug,
      name: typeof item.name === "string" && item.name ? item.name : slug,
      description: shortDescription(item.meta?.description),
      authRequired: !isNoAuth,
      state: stateBySlug.get(slug) ?? appStateFor(undefined, isNoAuth)
    };
  });
}

/**
 * Start the provider's hosted authentication for one allowlisted app.
 *
 * The session is created with the server allowlist, so Composio itself
 * refuses any toolkit outside it. The returned link is handed only to the
 * signed-in user and is never logged.
 */
export async function startAppConnection(
  client: ComposioClient,
  clerkUserId: string,
  slug: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  callbackUrl: string
): Promise<{ slug: string; redirectUrl: string }> {
  const toolkit = assertAllowedToolkit(env, slug);
  const { session } = await createUserSession(client, clerkUserId, env);

  let redirectUrl: string | null | undefined;
  try {
    const request = await session.authorize(toolkit, { callbackUrl });
    redirectUrl = request.redirectUrl;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "connect_failed",
      "Could not start the sign-in for this app. Please try again later."
    );
  }

  if (typeof redirectUrl !== "string" || !/^https:\/\//i.test(redirectUrl)) {
    throw new ComposioSetupError(
      "connect_failed",
      "Could not start the sign-in for this app. Please try again later."
    );
  }
  return { slug: toolkit, redirectUrl };
}

/**
 * Disconnect this user's account for one allowlisted app.
 *
 * The account ID is read from a server-side lookup filtered by the
 * server-derived user ID and the allowlisted toolkit, so one user can never
 * name another user's account.
 */
export async function disconnectApp(
  client: ComposioClient,
  clerkUserId: string,
  slug: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): Promise<{ slug: string }> {
  const toolkit = assertAllowedToolkit(env, slug);
  const userId = composioUserId(clerkUserId);

  let account: AccountItem | undefined;
  try {
    const accounts = await listUserAccounts(client, userId, [toolkit]);
    account = accounts.find(
      (item) => item.toolkit.slug.toLowerCase() === toolkit
    );
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "disconnect_failed",
      "Could not disconnect this app. Please try again later."
    );
  }

  if (!account) {
    throw new ComposioSetupError(
      "not_connected",
      "This app is not connected to your account."
    );
  }

  try {
    await client.connectedAccounts.delete(account.id);
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "disconnect_failed",
      "Could not disconnect this app. Please try again later."
    );
  }
  return { slug: toolkit };
}

/** A one-time verifier URI from the provider. Checked before any API call. */
const SESSION_URI_PATTERN = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{8,2048}$/;

/**
 * Redeem a one-time verifier URI for the signed-in user.
 *
 * Only the verified Clerk identity from the session cookie is used. Composio
 * checks that this project owns the pending connection and that the user ID
 * owns it, so a URI that belongs to another user fails. The URI is never
 * logged or stored.
 */
export async function completeAppAuth(
  client: ComposioClient,
  clerkUserId: string,
  sessionUri: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): Promise<{ slug: string }> {
  const userId = composioUserId(clerkUserId);
  const uri = typeof sessionUri === "string" ? sessionUri.trim() : "";
  if (!SESSION_URI_PATTERN.test(uri)) {
    throw new ComposioSetupError(
      "callback_failed",
      "This sign-in link is not valid. Please start again from the Apps tab."
    );
  }

  let toolkitSlug: string;
  try {
    const result = await client.connectedAccounts.completeAuth({
      userId,
      sessionUri: uri
    });
    toolkitSlug = result.toolkitSlug;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "callback_failed",
      "This sign-in link has expired or is not valid. Please start again from the Apps tab."
    );
  }

  // A toolkit the owner removed during the flow must not be reported as a
  // Zorqen app. The connection is left untouched, never revoked here.
  const slug = assertAllowedToolkit(env, toolkitSlug);
  return { slug };
}
