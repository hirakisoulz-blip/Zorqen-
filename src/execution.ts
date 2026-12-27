// Server-only, read-only Gmail execution for Zorqen (Stage 3C).
//
// Rules for this module:
// - Identity comes only from the verified Clerk user ID that the chat agent
//   derived from its own server-side name. Nothing here reads a body, a header
//   or a model argument as identity. No user ID, account ID, session ID,
//   toolkit list or execution scope is accepted from the model.
// - Only four Gmail read-only tools can run. The list is a constant in this
//   file, not an environment value and not provider data, so a write action has
//   no path here at all.
// - The session is built from the server allowlist and is narrowed twice: to
//   the `gmail` toolkit and to the four read-only tool names. The provider
//   enforces the same list on every session path.
// - Only `session.execute()` runs a tool. There is no `executeMeta`, no
//   `proxyExecute`, no remote sandbox and no direct `tools.execute` call.
// - Tool arguments are checked against the schema this user discovered, with
//   strict limits. Unknown fields are refused, never forwarded.
// - Provider output is untrusted and is bounded before it reaches the model.
//   Provider error text, log IDs, tokens and account IDs stay on the server.
// - Nothing here logs. A rate limit is a best-effort safeguard only, never a
//   security boundary.
import {
  type ComposioClient,
  ComposioSetupError,
  allowlistFromEnv,
  composioUserId,
  createUserSession
} from "./composio";
import {
  type DiscoveredTool,
  type DiscoveryRegistry,
  getFullToolSchema,
  isSafeToolSlug
} from "./discovery";

// ── The only actions that may run ─────────────────────────────────────

/**
 * The complete set of Gmail actions this stage can run.
 * Each one reads data and changes nothing in the user's mailbox.
 */
export const GMAIL_READ_ONLY_TOOLS = [
  "GMAIL_FETCH_EMAILS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_GET_PROFILE",
  "GMAIL_LIST_LABELS"
] as const;

export type GmailReadOnlyTool = (typeof GMAIL_READ_ONLY_TOOLS)[number];

/** The toolkit that owns every allowed action. */
export const READ_ONLY_TOOLKIT = "gmail";

/** True only for one of the four fixed read-only Gmail tools. */
export function isReadOnlyGmailTool(
  value: unknown
): value is GmailReadOnlyTool {
  return (
    typeof value === "string" &&
    (GMAIL_READ_ONLY_TOOLS as readonly string[]).includes(value)
  );
}

// ── Limits ────────────────────────────────────────────────────────────

/** How many executions one user may run in a minute. Best effort only. */
export const MAX_EXECUTIONS_PER_MINUTE = 10;

/** Largest argument object, in characters of JSON. */
export const MAX_ARGUMENT_CHARACTERS = 8000;

/** Largest single string argument. */
export const MAX_ARGUMENT_STRING = 2000;

/** Largest array argument. */
export const MAX_ARGUMENT_ITEMS = 50;

/** Largest object argument, in keys. */
export const MAX_ARGUMENT_KEYS = 30;

/** Deepest nesting accepted in an argument object. */
export const MAX_ARGUMENT_DEPTH = 6;

/** Longest text kept from one provider output field. */
export const MAX_OUTPUT_STRING = 4000;

/** How many items one output array may keep. */
export const MAX_OUTPUT_ITEMS = 50;

/** How many keys one output object may keep. */
export const MAX_OUTPUT_KEYS = 50;

/** Deepest nesting kept from provider output. */
export const MAX_OUTPUT_DEPTH = 6;

/** Largest whole result, in characters of JSON. */
export const MAX_RESULT_CHARACTERS = 20000;

/**
 * Field names that never reach the provider, at any depth.
 *
 * These name a user, a connection, a session, a toolkit or a scope. Some tools
 * accept similar names, so the check is explicit and unconditional. Prototype
 * keys are refused as well.
 */
const FORBIDDEN_ARGUMENT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "user",
  "user_id",
  "userId",
  "clerk_user_id",
  "clerkUserId",
  "account",
  "account_id",
  "accountId",
  "connected_account",
  "connected_account_id",
  "connectedAccountId",
  "session",
  "session_id",
  "sessionId",
  "toolkit",
  "toolkits",
  "tool_slug",
  "toolSlug",
  "proxy_execute",
  "proxyExecute",
  "meta_tool",
  "metaTool"
]);

// ── Errors ────────────────────────────────────────────────────────────

function notAllowed(): ComposioSetupError {
  return new ComposioSetupError(
    "not_allowed_action",
    "Only the four read-only Gmail actions can run in Zorqen right now. Sending, deleting, archiving or changing mail is not available."
  );
}

function badArguments(): ComposioSetupError {
  return new ComposioSetupError(
    "invalid_arguments",
    "Those arguments are not valid for this Gmail action. Nothing was run."
  );
}

// ── Rate limit ────────────────────────────────────────────────────────

/**
 * A small sliding window, kept in memory for one chat agent.
 *
 * This only protects against accidental loops and runaway cost. It is not a
 * security boundary: it resets after hibernation and does not coordinate with
 * other instances.
 */
export class ExecutionLimiter {
  readonly maxPerMinute: number;
  private hits: number[] = [];

  constructor(maxPerMinute = MAX_EXECUTIONS_PER_MINUTE) {
    this.maxPerMinute = maxPerMinute;
  }

  /** Return true when one more execution fits in the last minute. */
  tryTake(now = Date.now()): boolean {
    const cutoff = now - 60_000;
    this.hits = this.hits.filter((time) => time > cutoff);
    if (this.hits.length >= this.maxPerMinute) return false;
    this.hits.push(now);
    return true;
  }
}

// ── Argument validation ───────────────────────────────────────────────

type UnknownRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownValue(object: UnknownRecord, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function schemaTypes(schema: UnknownRecord): string[] {
  const type = schema.type;
  if (typeof type === "string") return [type];
  if (Array.isArray(type)) {
    return type.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      // An unknown JSON Schema keyword is refused, not ignored.
      return false;
  }
}

/**
 * Copy one value only when it fits the schema and the limits.
 *
 * The copy holds only declared fields, so an undeclared field can never reach
 * the provider. A valid value is never changed or converted.
 */
function validateValue(
  schema: unknown,
  value: unknown,
  depth: number
): unknown {
  if (depth > MAX_ARGUMENT_DEPTH) throw badArguments();
  if (!isPlainObject(schema)) throw badArguments();

  const types = schemaTypes(schema);
  if (types.length > 0 && !types.some((type) => typeMatches(type, value))) {
    throw badArguments();
  }

  const allowedValues = ownValue(schema, "enum");
  if (Array.isArray(allowedValues)) {
    if (!allowedValues.some((entry) => entry === value)) throw badArguments();
  }

  if (typeof value === "string") {
    if (value.length > MAX_ARGUMENT_STRING) throw badArguments();
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw badArguments();
    return value;
  }
  if (typeof value === "boolean" || value === null) return value;

  if (Array.isArray(value)) {
    if (value.length > MAX_ARGUMENT_ITEMS) throw badArguments();
    const items = ownValue(schema, "items");
    if (items === undefined) throw badArguments();
    return value.map((entry) => validateValue(items, entry, depth + 1));
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_ARGUMENT_KEYS) throw badArguments();

    const properties = ownValue(schema, "properties");
    const declared = isPlainObject(properties) ? properties : {};
    const required = ownValue(schema, "required");
    if (Array.isArray(required)) {
      for (const name of required) {
        if (typeof name !== "string") throw badArguments();
        if (!Object.hasOwn(value, name)) throw badArguments();
      }
    }

    const extra = ownValue(schema, "additionalProperties");
    const copy: UnknownRecord = {};

    for (const key of keys) {
      if (FORBIDDEN_ARGUMENT_KEYS.has(key)) throw badArguments();
      if (Object.hasOwn(declared, key)) {
        copy[key] = validateValue(declared[key], value[key], depth + 1);
        continue;
      }
      // An undeclared field is refused unless the schema names a shape for it.
      if (isPlainObject(extra)) {
        copy[key] = validateValue(extra, value[key], depth + 1);
        continue;
      }
      throw badArguments();
    }
    return copy;
  }

  throw badArguments();
}

/**
 * Check model arguments against the schema this user discovered.
 *
 * The root must be an object schema with declared fields. A tool whose schema
 * cannot be read that closely is not run.
 */
export function validateToolArguments(
  schema: Record<string, unknown>,
  raw: unknown
): UnknownRecord {
  const value = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(value)) throw badArguments();

  let size = 0;
  try {
    size = JSON.stringify(value).length;
  } catch {
    throw badArguments();
  }
  if (size > MAX_ARGUMENT_CHARACTERS) throw badArguments();

  if (!isPlainObject(schema)) throw badArguments();
  const properties = ownValue(schema, "properties");
  if (!isPlainObject(properties)) {
    throw new ComposioSetupError(
      "schema_unavailable",
      "This action does not have a usable input schema right now. Nothing was run."
    );
  }

  const checked = validateValue(schema, value, 0);
  if (!isPlainObject(checked)) throw badArguments();
  return checked;
}

// ── Output bounds ─────────────────────────────────────────────────────

interface BoundsState {
  truncated: boolean;
}

/** Copy safe JSON only, with hard limits on size, depth and count. */
function boundValue(
  value: unknown,
  depth: number,
  state: BoundsState
): unknown {
  if (typeof value === "string") {
    if (value.length > MAX_OUTPUT_STRING) {
      state.truncated = true;
      return `${value.slice(0, MAX_OUTPUT_STRING)}…`;
    }
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  ) {
    return value;
  }
  if (depth >= MAX_OUTPUT_DEPTH) {
    state.truncated = true;
    return "[trimmed]";
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_OUTPUT_ITEMS) state.truncated = true;
    return value
      .slice(0, MAX_OUTPUT_ITEMS)
      .map((entry) => boundValue(entry, depth + 1, state));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_OUTPUT_KEYS) state.truncated = true;
    const copy: UnknownRecord = {};
    for (const key of keys.slice(0, MAX_OUTPUT_KEYS)) {
      if (FORBIDDEN_ARGUMENT_KEYS.has(key)) continue;
      copy[key] = boundValue(value[key], depth + 1, state);
    }
    return copy;
  }
  state.truncated = true;
  return null;
}

/** Bound one provider result and mark it when anything was cut. */
export function boundToolOutput(data: unknown): {
  data: unknown;
  truncated: boolean;
} {
  const state: BoundsState = { truncated: false };
  const bounded = boundValue(data, 0, state);

  let size = 0;
  try {
    size = JSON.stringify(bounded ?? null).length;
  } catch {
    return { data: null, truncated: true };
  }
  if (size > MAX_RESULT_CHARACTERS) {
    return {
      data: {
        note: "The result was too large to show. Use a smaller limit or a narrower search."
      },
      truncated: true
    };
  }
  return { data: bounded ?? null, truncated: state.truncated };
}

// ── Execution ─────────────────────────────────────────────────────────

/** What one read-only action returned. Provider detail is already removed. */
export interface ReadToolResult {
  toolSlug: GmailReadOnlyTool;
  toolkit: typeof READ_ONLY_TOOLKIT;
  data: unknown;
  truncated: boolean;
}

export interface ReadToolDeps {
  client: ComposioClient;
  /** The verified Clerk user ID from this agent's own name. */
  clerkUserId: string;
  env: Pick<Env, "COMPOSIO_TOOLKITS">;
  /** Per-user memory of discovered tools from Stage 3B. */
  registry: DiscoveryRegistry;
  /** Best-effort in-memory rate limit. */
  limiter: ExecutionLimiter;
}

/**
 * Run one read-only Gmail action for the verified user.
 *
 * The caller may choose only the tool name and its arguments, and only from
 * the fixed read-only list. Every other value is built here from the server
 * environment and the agent's own verified identity.
 */
export async function runReadOnlyTool(
  deps: ReadToolDeps,
  toolSlug: unknown,
  toolArguments: unknown
): Promise<ReadToolResult> {
  // 1. Identity is checked first, against this registry's own owner.
  deps.registry.claim(deps.clerkUserId);
  const toolkits = allowlistFromEnv(deps.env);
  composioUserId(deps.clerkUserId);

  // 2. Gmail must still be on the owner's allowlist.
  if (!toolkits.includes(READ_ONLY_TOOLKIT)) {
    throw new ComposioSetupError(
      "not_allowed_action",
      "Gmail is not enabled in Zorqen right now. Nothing was run."
    );
  }

  // 3. The action must be one of the four fixed read-only tools.
  if (!isSafeToolSlug(toolSlug) || !isReadOnlyGmailTool(toolSlug)) {
    throw notAllowed();
  }

  // 4. Best-effort limit. It is checked after the allowlist checks so a
  //    refused action never uses up the user's budget.
  if (!deps.limiter.tryTake()) {
    throw new ComposioSetupError(
      "rate_limited",
      "Too many Gmail actions in a short time. Please wait a minute and try again."
    );
  }

  // 5. The tool must already be discovered for this user, for this app.
  let entry: DiscoveredTool | undefined = deps.registry.get(toolSlug);
  if (!entry || entry.toolkit !== READ_ONLY_TOOLKIT) {
    throw new ComposioSetupError(
      "invalid_tool",
      "That Gmail action is not in this user's discovered tools. Search for it again, then run it."
    );
  }

  // 6. The schema is read from the same tool in the app catalogue when it is
  //    not already in memory. A name alone never buys a call.
  if (!entry.inputSchema) {
    const repaired = await getFullToolSchema(deps.client, entry, toolkits);
    if (!repaired) {
      throw new ComposioSetupError(
        "schema_unavailable",
        "This Gmail action could not be checked right now. Nothing was run."
      );
    }
    deps.registry.remember([repaired]);
    entry = repaired;
  }
  if (!entry.inputSchema) {
    throw new ComposioSetupError(
      "schema_unavailable",
      "This Gmail action could not be checked right now. Nothing was run."
    );
  }

  // 7. Arguments must fit the discovered schema and the hard limits.
  const args = validateToolArguments(entry.inputSchema, toolArguments);

  // 8. A user-scoped session, narrowed to Gmail and to the four read tools.
  let session;
  try {
    const created = await createUserSession(
      deps.client,
      deps.clerkUserId,
      deps.env,
      {
        toolkits: [READ_ONLY_TOOLKIT],
        tools: {
          [READ_ONLY_TOOLKIT]: { enable: [...GMAIL_READ_ONLY_TOOLS] }
        },
        blockWriteHints: true
      }
    );
    session = created.session;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "execution_failed",
      "Could not reach Gmail right now. Please try again later."
    );
  }

  // 9. Do not run anything until the app is connected for this user.
  try {
    const page = await session.toolkits({ toolkits: [READ_ONLY_TOOLKIT] });
    const item = page.items.find(
      (entryItem) => entryItem.slug === READ_ONLY_TOOLKIT
    );
    if (!item?.connection?.isActive) {
      throw new ComposioSetupError(
        "not_connected",
        "Gmail is not connected to this account. Ask the user to connect Gmail in the Apps tab."
      );
    }
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "execution_failed",
      "Could not check the Gmail connection right now. Please try again later."
    );
  }

  // 10. Execute only through the session. No meta-tool, no proxy call.
  let result: Awaited<ReturnType<typeof session.execute>>;
  try {
    result = await session.execute(toolSlug, args);
  } catch {
    // The provider message can hold account detail, so it is not passed on.
    throw new ComposioSetupError(
      "execution_failed",
      "The Gmail action did not finish. Please try again later."
    );
  }

  // 11. Only a completed result is returned, and only in bounded form.
  if (result?.resultType !== "completed") {
    throw new ComposioSetupError(
      "execution_failed",
      "The Gmail action did not finish. Please try again later."
    );
  }

  const bounded = boundToolOutput(result.data);
  return {
    toolSlug,
    toolkit: READ_ONLY_TOOLKIT,
    data: bounded.data,
    truncated: bounded.truncated
  };
}
