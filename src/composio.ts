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
import { isVerifiedClerkUserId } from "./auth";

// ── Settings ──────────────────────────────────────────────────────────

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
 *   user. This meta-tool is not used for Zorqen app-action execution; the
 *   dedicated execution engine applies its own identity and action policy.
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
  | "already_connected"
  | "verifier_not_configured"
  | "session_failed"
  | "tools_unavailable"
  | "apps_failed"
  | "connect_failed"
  | "disconnect_failed"
  | "callback_failed"
  | "invalid_query"
  | "invalid_tool"
  | "discovery_failed"
  | "not_allowed_action"
  | "approval_required"
  | "account_required"
  | "invalid_account"
  | "cancelled"
  | "invalid_arguments"
  | "schema_unavailable"
  | "rate_limited"
  | "input_required"
  | "invalid_continuation"
  | "execution_failed";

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
 * Use the verified Clerk user ID directly as the Composio user ID.
 *
 * The only input is the server-side Clerk identity. The same canonical
 * validation used by chat routing applies here. The ID is returned exactly
 * unchanged: no prefix, trim, or replacement. A missing or unusual ID is
 * rejected instead of cleaned up, so two users can never collapse into one
 * Composio identity.
 */
export function composioUserId(clerkUserId: string): string {
  if (!isVerifiedClerkUserId(clerkUserId)) {
    throw new ComposioSetupError(
      "invalid_identity",
      "We could not confirm your account. Please sign in again."
    );
  }
  return clerkUserId;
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

/** The only callback path this Worker accepts for verified completion. */
export const APPS_CALLBACK_PATH = "/api/apps/callback";

const VERIFIER_MESSAGE =
  "Secure app sign-in is not set up on this server yet. Please try again later.";

/**
 * Return the owner-configured OAuth verifier URL, or fail closed.
 *
 * Composio only defers activation to a verifier when the project has the
 * verifier URL set in Settings → General. The Worker cannot read or set that
 * project setting, so the URL is required here as `COMPOSIO_OAUTH_VERIFIER_URL`
 * and must be exactly this Worker's callback path. A missing, malformed or
 * different value disables all connecting: without the verifier, Composio
 * activates links itself and a stolen link could bind another person's
 * provider account to this user.
 */
export function requireVerifierUrl(
  env: Pick<Env, "COMPOSIO_OAUTH_VERIFIER_URL">,
  origin: string
): string {
  const raw =
    typeof env.COMPOSIO_OAUTH_VERIFIER_URL === "string"
      ? env.COMPOSIO_OAUTH_VERIFIER_URL.trim()
      : "";
  if (!raw) {
    throw new ComposioSetupError("verifier_not_configured", VERIFIER_MESSAGE);
  }

  let candidate: URL;
  try {
    candidate = new URL(raw);
  } catch {
    throw new ComposioSetupError("verifier_not_configured", VERIFIER_MESSAGE);
  }

  const matches =
    candidate.protocol === "https:" &&
    candidate.pathname === APPS_CALLBACK_PATH &&
    !candidate.search &&
    !candidate.hash &&
    candidate.origin === new URL(origin).origin;

  if (!matches) {
    throw new ComposioSetupError("verifier_not_configured", VERIFIER_MESSAGE);
  }
  return candidate.toString();
}

/** True only when verified completion is configured for this origin. */
export function isVerifierConfigured(
  env: Pick<Env, "COMPOSIO_OAUTH_VERIFIER_URL">,
  origin: string
): boolean {
  try {
    requireVerifierUrl(env, origin);
    return true;
  } catch {
    return false;
  }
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
 * Optional narrowing for one session. Only server code builds these values.
 *
 * - `toolkits`: a subset of the server allowlist. An empty result means no app
 *   toolkit is available in the session (fail closed).
 * - `tools`: per-toolkit `enable` lists. The provider enforces these on every
 *   session execution path, so one of these lists is a second gate beside our
 *   own slug check.
 * - `blockWriteHints`: also disable tools tagged create, update or destructive.
 */
export interface SessionAccessOptions {
  toolkits?: string[];
  tools?: Record<string, string[] | { enable: string[] }>;
  blockWriteHints?: boolean;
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
 * - No `proxyExecute`: the option is never set, so proxy calls stay off.
 */
export function sessionConfig(
  toolkits: string[],
  access: SessionAccessOptions = {}
): SessionConfig {
  // A narrower list can only remove toolkits. A name outside the server
  // allowlist is dropped, so a caller cannot widen the session.
  const narrowed = access.toolkits
    ? toolkits.filter((slug) => access.toolkits?.includes(slug))
    : toolkits;

  return {
    toolkits: narrowed,
    // Multi-account sessions let the server select one exact account for each
    // action. Explicit selection is required by Zorqen policy too, so neither
    // side silently chooses an account when a user has several.
    multiAccount: { enable: true, requireExplicitSelection: true },
    // Deliberately do not set requireApproval: Zorqen's server-side policy
    // decides whether a requested action may run, and permitted actions run
    // directly. Composio input-required flows are not an extra Zorqen gate.
    ...(access.tools ? { tools: access.tools } : {}),
    ...(access.blockWriteHints
      ? { tags: { disable: ["createHint", "updateHint", "destructiveHint"] } }
      : {}),
    sandbox: { enable: false },
    manageConnections: { enable: true, waitForConnections: false }
  };
}

/** The session type the SDK returns, kept local to this module. */
export type ComposioSession = Awaited<
  ReturnType<ComposioClient["sessions"]["create"]>
>;

/**
 * Optional durable store for a user's Composio session IDs.
 * The key is generated server-side from the verified user and exact session
 * scope; callers never supply a session ID or storage key.
 */
export interface ComposioSessionStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, sessionId: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Serialize session creation for one key within the owning Agent instance. */
  withLock?<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

/** Only a definitive missing/deleted session permits replacing a stored ID. */
function isMissingComposioSession(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as {
    status?: unknown;
    statusCode?: unknown;
    error?: { status?: unknown };
    response?: {
      status?: unknown;
      data?: { error?: { status?: unknown } };
    };
  };

  // The SDK may expose the HTTP status directly; the documented Composio
  // response envelope carries it at error.status. Support both forms without
  // inspecting message text, which could misclassify unrelated failures.
  return [
    value.status,
    value.statusCode,
    value.error?.status,
    value.response?.status,
    value.response?.data?.error?.status
  ].some((status) => status === 404);
}

function sessionStoreKey(
  userId: string,
  access: SessionAccessOptions,
  allowedToolkits: string[]
): string {
  const scopedToolkits = allowedToolkits
    .filter((slug) => !access.toolkits || access.toolkits.includes(slug))
    .sort();
  const scope = {
    toolkits: scopedToolkits,
    multiAccount: true,
    tools: Object.entries(access.tools ?? {})
      .filter(([toolkit]) => scopedToolkits.includes(toolkit))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([toolkit, tools]) => [
        toolkit,
        [...(Array.isArray(tools) ? tools : tools.enable)].sort()
      ]),
    blockWriteHints: access.blockWriteHints === true
  };
  const encodedScope = encodeURIComponent(JSON.stringify(scope));
  return `composio:session:${userId}:${encodedScope}`;
}

/**
 * Create a Composio session for one verified Clerk user.
 *
 * The user ID is derived here from the Clerk ID, and the toolkit list is read
 * from the Worker environment, so a caller controls neither.
 */
export async function createUserSession(
  client: ComposioClient,
  clerkUserId: string,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  access: SessionAccessOptions = {},
  store?: ComposioSessionStore
): Promise<{ userId: string; session: ComposioSession }> {
  const toolkits = allowlistFromEnv(env);
  const userId = composioUserId(clerkUserId);
  try {
    if (store) {
      const key = sessionStoreKey(userId, access, toolkits);
      const getOrCreate = async () => {
        const existingId = await store.get(key);
        if (existingId) {
          try {
            const session = await client.sessions.use(existingId);
            return { userId, session };
          } catch (error) {
            // A deleted/missing session ID is stale. Clear only that exact
            // scoped key, then create a replacement. Do not retry auth,
            // network, rate-limit, or server failures.
            if (!isMissingComposioSession(error)) throw error;
            await store.delete(key);
          }
        }
        const session = await client.sessions.create(
          userId,
          sessionConfig(toolkits, access)
        );
        if (!session.sessionId) {
          throw new Error("Composio returned a session without an ID");
        }
        await store.put(key, session.sessionId);
        return { userId, session };
      };
      return store.withLock
        ? await store.withLock(key, getOrCreate)
        : await getOrCreate();
    }
    const session = await client.sessions.create(
      userId,
      sessionConfig(toolkits, access)
    );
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
 * A private, stable reference for one connected account.
 *
 * The reference is a one-way digest bound to the verified user, toolkit and
 * provider account, so the model and browser never see a provider account ID
 * and one user cannot derive another user's reference.
 */
export async function accountRefFor(
  userId: string,
  toolkit: string,
  accountId: string
): Promise<string> {
  const input = new TextEncoder().encode(
    `zorqen-account-ref:${userId}:${toolkit}:${accountId}`
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `acct_${hex.slice(0, 16)}`;
}

/** Safe account choice for one app. No provider IDs or secrets. */
export interface AppAccountChoice {
  accountRef: string;
  label: string;
}

/** Active accounts grouped by toolkit for the signed-in user. */
export interface AppAccountGroup {
  toolkit: string;
  accounts: AppAccountChoice[];
}

async function activeAccountsForToolkit(
  client: ComposioClient,
  userId: string,
  toolkit: string
): Promise<Array<{ id: string; toolkit: string }>> {
  let page: Awaited<ReturnType<ComposioClient["connectedAccounts"]["list"]>>;
  try {
    page = await client.connectedAccounts.list({
      userIds: [userId],
      toolkitSlugs: [toolkit]
    });
  } catch {
    throw new ComposioSetupError(
      "execution_failed",
      "Could not check the app connection. Nothing was run."
    );
  }
  return page.items
    .filter(
      (item) =>
        item.status === "ACTIVE" &&
        item.toolkit?.slug?.toLowerCase() === toolkit
    )
    .map((item) => ({ id: item.id, toolkit }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * List this user's active accounts for allowlisted apps as opaque choices.
 * The provider call is scoped to the server-derived user ID.
 */
export async function listAppAccountChoices(
  client: ComposioClient,
  clerkUserId: string,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  requestedToolkits?: string[]
): Promise<AppAccountGroup[]> {
  const allowlist = allowlistFromEnv(env);
  const userId = composioUserId(clerkUserId);
  const toolkits = allowlist.filter(
    (slug) => !requestedToolkits || requestedToolkits.includes(slug)
  );
  const groups: AppAccountGroup[] = [];
  for (const toolkit of toolkits) {
    const active = await activeAccountsForToolkit(client, userId, toolkit);
    if (active.length === 0) continue;
    const accounts: AppAccountChoice[] = [];
    for (const [index, account] of active.entries()) {
      accounts.push({
        accountRef: await accountRefFor(userId, toolkit, account.id),
        label: `${toolkit} account ${index + 1}`
      });
    }
    groups.push({ toolkit, accounts });
  }
  return groups;
}

/**
 * Resolve the exact active account for one action.
 *
 * - No active account: fail with `not_connected`.
 * - Several active accounts and no selection: fail with `account_required`.
 * - Selection that does not match this user's active account for the toolkit:
 *   fail with `invalid_account`.
 * The server resolves the opaque reference itself; a model-supplied provider
 * account ID is never accepted.
 */
export async function resolveActiveAccount(
  client: ComposioClient,
  clerkUserId: string,
  toolkit: string,
  accountRef?: string
): Promise<{ accountRef: string; accountId: string }> {
  const userId = composioUserId(clerkUserId);
  const active = await activeAccountsForToolkit(client, userId, toolkit);
  if (active.length === 0) {
    throw new ComposioSetupError(
      "not_connected",
      "This app is not connected to your account. Connect it in the Apps tab."
    );
  }
  if (accountRef === undefined || accountRef === "") {
    if (active.length > 1) {
      throw new ComposioSetupError(
        "account_required",
        "You have more than one connected account for this app. Choose the account you want Zorqen to use."
      );
    }
    const only = active[0]!;
    return {
      accountRef: await accountRefFor(userId, toolkit, only.id),
      accountId: only.id
    };
  }
  if (
    typeof accountRef !== "string" ||
    !/^acct_[0-9a-f]{16}$/.test(accountRef)
  ) {
    throw new ComposioSetupError(
      "invalid_account",
      "That connected account is not available for this app. Choose one of your connected accounts."
    );
  }
  for (const account of active) {
    const ref = await accountRefFor(userId, toolkit, account.id);
    if (ref === accountRef) return { accountRef: ref, accountId: account.id };
  }
  throw new ComposioSetupError(
    "invalid_account",
    "That connected account is not available for this app. Choose one of your connected accounts."
  );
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

/** How many stale accounts one connect call may remove. */
const MAX_STALE_ACCOUNTS = 10;

/**
 * Start the provider's hosted authentication for one allowlisted app.
 *
 * Verified completion is mandatory: without the owner-configured verifier URL
 * this refuses, so a link that Composio would activate on its own is never
 * handed out. The session is created with the server allowlist, so Composio
 * also refuses any toolkit outside it.
 *
 * Before a new link is made, this user's stale accounts for the app are
 * removed, so retries cannot pile up pending connections. An active account
 * means the app is already connected, and the call refuses.
 */
export async function startAppConnection(
  client: ComposioClient,
  clerkUserId: string,
  slug: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS" | "COMPOSIO_OAUTH_VERIFIER_URL">,
  origin: string
): Promise<{ slug: string; redirectUrl: string }> {
  const toolkit = assertAllowedToolkit(env, slug);
  const callbackUrl = requireVerifierUrl(env, origin);
  const userId = composioUserId(clerkUserId);

  try {
    const existing = await listUserAccounts(client, userId, [toolkit]);
    if (existing.some((item) => item.status === "ACTIVE")) {
      throw new ComposioSetupError(
        "already_connected",
        "This app is already connected to your account."
      );
    }
    for (const stale of existing.slice(0, MAX_STALE_ACCOUNTS)) {
      await client.connectedAccounts.delete(stale.id);
    }
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "connect_failed",
      "Could not start the sign-in for this app. Please try again later."
    );
  }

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

  // Second ownership check for a live connection: the session API also
  // returns the active account for this user, through a different endpoint.
  // Both must name the same account before it is revoked. Pending or failed
  // accounts have no session entry; for those, the user-filtered list above
  // is the only proof Composio offers (its account records carry no owner
  // field), and deleting one cannot remove a working connection.
  if (account.status === "ACTIVE") {
    try {
      const { session } = await createUserSession(client, clerkUserId, env);
      const page = await session.toolkits({ toolkits: [toolkit] });
      const item = page.items.find((entry) => entry.slug === toolkit);
      const activeId = item?.connection?.connectedAccount?.id;
      if (!item?.connection?.isActive || activeId !== account.id) {
        throw new ComposioSetupError(
          "disconnect_failed",
          "Could not confirm this connection. Please try again later."
        );
      }
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      throw new ComposioSetupError(
        "disconnect_failed",
        "Could not confirm this connection. Please try again later."
      );
    }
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
  env: Pick<Env, "COMPOSIO_TOOLKITS" | "COMPOSIO_OAUTH_VERIFIER_URL">,
  origin: string
): Promise<{ slug: string }> {
  // Without the verifier there is no verified completion, so nothing is
  // completed here even if a URI arrives.
  requireVerifierUrl(env, origin);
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
