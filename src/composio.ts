// Server-only Composio foundation for Zorqen.
//
// Rules for this module:
// - It runs on the Worker only. Never import it from React code.
// - The Composio API key comes from the Worker environment. It never leaves
//   the server and is never logged or returned.
// - Every call is scoped to one verified Clerk user. The browser never sends a
//   Composio user ID.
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
  | "session_failed"
  | "tools_unavailable"
  | "toolkits_failed";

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
      throw new ComposioSetupError(
        "invalid_allowlist",
        "External apps are not set up correctly on this server."
      );
    }
    if (!TOOLKIT_SLUG_PATTERN.test(slug)) {
      throw new ComposioSetupError(
        "invalid_allowlist",
        "External apps are not set up correctly on this server."
      );
    }
    if (!toolkits.includes(slug)) toolkits.push(slug);
  }

  if (toolkits.length > MAX_TOOLKITS) {
    throw new ComposioSetupError(
      "invalid_allowlist",
      "External apps are not set up correctly on this server."
    );
  }

  return toolkits;
}

/** Read and validate the allowlist from the Worker environment. */
export function allowlistFromEnv(
  env: Pick<Env, "COMPOSIO_TOOLKITS">
): string[] {
  return parseToolkitAllowlist(env.COMPOSIO_TOOLKITS);
}

// ── Client and session ────────────────────────────────────────────────

type ComposioClient = Composio<VercelProvider>;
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
 *   other apps cannot be searched, described or run.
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
 * The user ID is derived here from the Clerk ID, so a caller cannot pass a
 * different user's identity.
 */
export async function createUserSession(
  client: ComposioClient,
  clerkUserId: string,
  toolkits: string[]
): Promise<{ userId: string; session: ComposioSession }> {
  const userId = composioUserId(clerkUserId);
  if (toolkits.length === 0) {
    throw new ComposioSetupError("not_configured", NOT_CONFIGURED_MESSAGE);
  }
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
  toolkits: string[]
): Promise<{
  userId: string;
  session: ComposioSession;
  tools: Record<string, unknown>;
}> {
  const { userId, session } = await createUserSession(
    client,
    clerkUserId,
    toolkits
  );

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

// ── Toolkit metadata ──────────────────────────────────────────────────

/** Safe toolkit details for the browser. No IDs, tokens or auth configs. */
export interface ToolkitSummary {
  slug: string;
  name: string;
  isAvailable: boolean;
  isConnected: boolean;
  isNoAuth: boolean;
}

/**
 * Read toolkit metadata for the allowlist from one user's session.
 *
 * Only the three connection facts are kept. Auth config IDs, connected
 * account IDs and tokens are dropped before the value leaves this function.
 * A toolkit that is missing from the catalogue fails the call, because a
 * typo in the owner allowlist must not look like a working app.
 */
export async function readToolkitSummaries(
  session: ComposioSession,
  toolkits: string[]
): Promise<ToolkitSummary[]> {
  if (toolkits.length === 0) {
    throw new ComposioSetupError("not_configured", NOT_CONFIGURED_MESSAGE);
  }

  let items: Awaited<ReturnType<ComposioSession["toolkits"]>>["items"];
  try {
    // The toolkit list endpoint rejects a limit above 50.
    const page = await session.toolkits({ toolkits, limit: 50 });
    items = page.items;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "toolkits_failed",
      "Could not load your app list. Please try again later."
    );
  }

  const bySlug = new Map(items.map((item) => [item.slug, item]));
  return toolkits.map((slug) => {
    const item = bySlug.get(slug);
    if (!item) {
      throw new ComposioSetupError(
        "unsupported_toolkit",
        "One of the configured apps is not supported. Please contact the owner."
      );
    }
    return {
      slug: item.slug,
      name: item.name,
      isAvailable: true,
      isConnected: Boolean(
        item.connection?.isActive || item.connection?.connectedAccount
      ),
      isNoAuth: Boolean(item.isNoAuth)
    };
  });
}
