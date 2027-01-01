// Server-only, discovery-driven app execution core for Zorqen.
//
// One engine serves every owner-allowlisted Composio toolkit. The toolkit and
// exact action come from the user's trusted discovery registry; a conservative
// shared classifier decides read/write/destructive risk without app catalogues.
//
// Rules for this module:
// - Identity comes only from the verified Clerk user ID that the chat agent
//   derived from its own server-side name. Nothing here reads a body, a header
//   or a model argument as identity. No user ID, account ID, session ID,
//   toolkit list or execution scope is accepted from the model.
// - The toolkit is read from the discovery registry entry for the exact slug,
//   then checked against the owner allowlist and action/toolkit slug ownership.
//   A model value never picks an app.
// - Discovery does not grant permission. Unambiguous reads and ordinary writes
//   may run for owner-allowlisted toolkits. Destructive, ambiguous and unknown
//   actions are refused.
// - The session is narrowed to the one toolkit and exact discovered action.
// - App actions run only through COMPOSIO_MULTI_EXECUTE_TOOL in the user's
//   router session. No proxy, remote sandbox or direct tools.execute call.
// - Tool arguments are checked against the schema this user discovered, with
//   strict limits. Unknown fields are refused, never forwarded.
// - Provider output is untrusted. It is projected by a toolkit-specific
//   projector or the shared generic sanitizer, then bounded. Projection is
//   the privacy boundary, not a prompt.
// - A result that is still too large is trimmed progressively: extra items
//   go first, then long text is shortened. Useful data is kept.
// - If the tool is missing from memory (a new agent or after hibernation),
//   one bounded, user-scoped recovery search may find a read candidate again.
//   Recovery is discovery, not permission: classification, schema and argument
//   checks still run, and a write never triggers recovery.
// - Provider error text, log IDs, tokens and account IDs stay on the server.
// - Nothing here logs. A rate limit is a best-effort safeguard only, never a
//   security boundary.
import {
  type ComposioClient,
  type ComposioSessionStore,
  ComposioSetupError,
  allowlistFromEnv,
  composioUserId,
  createUserSession
} from "./composio";
import {
  type DiscoveredTool,
  type DiscoveryRegistry,
  getFullToolSchema,
  isSafeToolSlug,
  recoverDiscoveredTool
} from "./discovery";
import {
  discoveredToolMatchesToolkit,
  executionPermissionFor,
  isReadCandidateSlug
} from "./discovered-tool-policy";
import { projectToolResult } from "./tool-policy";
import { projectGenericResult } from "./result-projection";
import {
  type ComposioContinuationStore,
  type ComposioInputContinuation,
  publicInputRequests,
  validateInputResponses,
  COMPOSIO_CONTINUATION_TTL_MS
} from "./execution-continuations";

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
 * How many recovery searches one execution may make when the tool is gone
 * from memory. One is enough: the registry is checked again after it.
 */
export const MAX_EXECUTION_RECOVERY_SEARCHES = 1;

/** String limits tried, in order, when a bounded result is still too large. */
const TRIM_STRING_LIMITS = [1000, 500, 200, 80] as const;

/** Safety stop for the item-by-item trimming loop. */
const MAX_TRIM_STEPS = 1000;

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
    "That app action is not permitted to run right now."
  );
}

function badArguments(): ComposioSetupError {
  return new ComposioSetupError(
    "invalid_arguments",
    "Those arguments are not valid for this app action. Nothing was run."
  );
}

function rateLimited(): ComposioSetupError {
  return new ComposioSetupError(
    "rate_limited",
    "Too many app actions in a short time. Please wait a minute and try again."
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

/** Size of one JSON value, or a huge value when it cannot be measured. */
function jsonSize(value: unknown): number {
  try {
    return JSON.stringify(value ?? null).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** One array in the result: where it is and how many items it holds. */
interface ArraySpot {
  path: Array<string | number>;
  length: number;
}

/** Find the longest array in the result. Item trimming starts there. */
function longestArray(
  value: unknown,
  path: Array<string | number> = []
): ArraySpot | null {
  if (Array.isArray(value)) {
    let best: ArraySpot | null =
      value.length > 0 ? { path, length: value.length } : null;
    value.forEach((entry, index) => {
      const found = longestArray(entry, [...path, index]);
      if (found && (!best || found.length > best.length)) best = found;
    });
    return best;
  }
  if (isPlainObject(value)) {
    let best: ArraySpot | null = null;
    for (const [key, entry] of Object.entries(value)) {
      const found = longestArray(entry, [...path, key]);
      if (found && (!best || found.length > best.length)) best = found;
    }
    return best;
  }
  return null;
}

/** Copy the result with one value replaced, keeping the rest unchanged. */
function updateAtPath(
  value: unknown,
  path: Array<string | number>,
  update: (target: unknown) => unknown
): unknown {
  if (path.length === 0) return update(value);
  const [head, ...rest] = path;
  if (typeof head === "number") {
    const list = Array.isArray(value) ? [...value] : [];
    list[head] = updateAtPath(list[head], rest, update);
    return list;
  }
  const record = isPlainObject(value) ? { ...value } : {};
  record[head] = updateAtPath(record[head], rest, update);
  return record;
}

/** Copy the result with every string cut to one limit. */
function capStrings(value: unknown, limit: number): unknown {
  if (typeof value === "string") {
    if (value.length <= limit) return value;
    return `${value.slice(0, limit)}…`;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => capStrings(entry, limit));
  }
  if (isPlainObject(value)) {
    const copy: UnknownRecord = {};
    for (const [key, entry] of Object.entries(value)) {
      copy[key] = capStrings(entry, limit);
    }
    return copy;
  }
  return value;
}

/**
 * Bound one provider result and mark it when anything was cut.
 *
 * First the hard per-value limits apply. If the whole result is still over
 * the total limit, items are removed from the longest array, one at a time
 * from a short list and a quarter at a time from a long one. Only when every
 * array is down to one item are long strings shortened, in steps. A short
 * note is returned only if a single value still cannot fit.
 */
export function boundToolOutput(data: unknown): {
  data: unknown;
  truncated: boolean;
} {
  const state: BoundsState = { truncated: false };
  let working = boundValue(data, 0, state);
  if (jsonSize(working) <= MAX_RESULT_CHARACTERS) {
    return { data: working, truncated: state.truncated };
  }

  state.truncated = true;
  for (let step = 0; step < MAX_TRIM_STEPS; step++) {
    const spot = longestArray(working);
    if (!spot || spot.length <= 1) break;
    // Remove one item from a short list, or a quarter of a long one, so a
    // deeply nested result still finishes in a bounded number of steps.
    const remove =
      spot.length > 8 ? Math.max(1, Math.floor(spot.length / 4)) : 1;
    working = updateAtPath(working, spot.path, (target) =>
      Array.isArray(target)
        ? target.slice(0, Math.max(1, target.length - remove))
        : target
    );
    if (jsonSize(working) <= MAX_RESULT_CHARACTERS) {
      return { data: working, truncated: true };
    }
  }

  for (const limit of TRIM_STRING_LIMITS) {
    working = capStrings(working, limit);
    if (jsonSize(working) <= MAX_RESULT_CHARACTERS) {
      return { data: working, truncated: true };
    }
  }

  return {
    data: {
      note: "The result was too large to show. Use a smaller limit or a narrower search."
    },
    truncated: true
  };
}

// ── Execution ─────────────────────────────────────────────────────────

/** What one executed action returned. Provider detail is already removed. */
export interface AppToolResult {
  toolSlug: string;
  toolkit: string;
  data: unknown;
  truncated: boolean;
  /** True when the toolkit's server-side projector shaped the data. */
  projected: boolean;
}

export interface AppToolInputRequired extends Partial<AppToolResult> {
  inputRequired: true;
  continuationId: string;
  inputRequests: Record<string, unknown>;
}

function continuationKey(userId: string, continuationId: string): string {
  return `composio:input-continuation:${userId}:${continuationId}`;
}

function inputRequiredError(
  error: unknown
): { inputRequests: unknown; requestState: unknown } | null {
  if (
    !error ||
    typeof error !== "object" ||
    (error as { name?: unknown }).name !== "ComposioToolInputRequiredError"
  ) {
    return null;
  }
  const value = error as { inputRequests?: unknown; requestState?: unknown };
  if (value.requestState === undefined) return null;
  return {
    inputRequests: value.inputRequests,
    requestState: value.requestState
  };
}

async function saveInputContinuation(
  deps: AppToolDeps,
  sessionId: string,
  workflowSessionId: string,
  toolSlug: string,
  toolkit: string,
  args: Record<string, unknown>,
  error: unknown
): Promise<AppToolInputRequired | null> {
  if (!deps.continuationStore) return null;
  const required = inputRequiredError(error);
  const inputRequests = publicInputRequests(required?.inputRequests);
  if (!required || !inputRequests) return null;
  const continuationId = crypto.randomUUID();
  const record: ComposioInputContinuation = {
    ownerUserId: deps.clerkUserId,
    sessionId,
    workflowSessionId,
    toolSlug,
    toolkit,
    arguments: args,
    requestState: required.requestState,
    inputRequests,
    expiresAt: Date.now() + COMPOSIO_CONTINUATION_TTL_MS
  };
  await deps.continuationStore.put(
    continuationKey(deps.clerkUserId, continuationId),
    record
  );
  return { inputRequired: true, continuationId, inputRequests };
}

function multiExecuteArguments(
  toolSlug: string,
  args: Record<string, unknown>,
  workflowSessionId: string
): Record<string, unknown> {
  return {
    tools: [{ tool_slug: toolSlug, arguments: args }],
    thought: "Execute the single user-requested action after Zorqen policy checks.",
    sync_response_to_workbench: false,
    current_step: "EXECUTING_ACTION",
    current_step_metric: "1/1 actions",
    session_id: workflowSessionId
  };
}

function extractMultiExecuteResult(data: unknown, toolSlug: string): unknown {
  const envelope =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  if (envelope.successful === false) {
    throw new ComposioSetupError(
      "execution_failed",
      "Composio reported that the requested action did not complete. Check the app before trying again."
    );
  }

  const rows = Array.isArray(envelope.results) ? envelope.results : [];
  if (rows.length !== 1) {
    throw new ComposioSetupError(
      "execution_failed",
      "Composio returned an unexpected execution result. Check the app before trying again."
    );
  }

  const row =
    rows[0] && typeof rows[0] === "object" && !Array.isArray(rows[0])
      ? (rows[0] as Record<string, unknown>)
      : {};
  if ((row.tool_slug ?? row.toolSlug ?? row.slug) !== toolSlug) {
    throw new ComposioSetupError(
      "execution_failed",
      "Composio returned a result for a different action. Check the app before trying again."
    );
  }

  // Composio's documented multi-execute response nests the action result
  // under results[].response. Accept the flat shape too for SDK compatibility,
  // but never infer success from the outer meta-tool's resultType alone.
  const response =
    row.response && typeof row.response === "object" && !Array.isArray(row.response)
      ? (row.response as Record<string, unknown>)
      : row;
  if (response.resultType === "blocked" || response.status === "blocked") {
    throw new ComposioSetupError(
      "not_allowed_action",
      "This action was blocked by the app execution policy. Nothing was changed."
    );
  }
  if (response.successful !== true) {
    throw new ComposioSetupError(
      "execution_failed",
      "The app did not confirm that the requested action completed. Check the app before trying again."
    );
  }
  if (Object.hasOwn(response, "data")) return response.data;
  if (Object.hasOwn(response, "output")) return response.output;
  if (Object.hasOwn(response, "result")) return response.result;

  throw new ComposioSetupError(
    "execution_failed",
    "Composio did not return the action's result. Check the app before trying again."
  );
}

function projectCompletedResult(
  toolkit: string,
  toolSlug: string,
  data: unknown
): AppToolResult {
  const projected = projectToolResult(toolkit, toolSlug, data);
  const safeData = projected.projected
    ? projected.data
    : projectGenericResult(projected.data);
  const bounded = boundToolOutput(safeData);
  return {
    toolSlug,
    toolkit,
    data: bounded.data,
    truncated: bounded.truncated,
    projected: true
  };
}

export interface AppToolDeps {
  client: ComposioClient;
  /** The verified Clerk user ID from this agent's own name. */
  clerkUserId: string;
  env: Pick<Env, "COMPOSIO_TOOLKITS">;
  /** Per-user memory of discovered tools from Stage 3B. */
  registry: DiscoveryRegistry;
  /** Best-effort in-memory rate limit. */
  limiter: ExecutionLimiter;
  /** Durable session IDs scoped to this user and exact execution policy. */
  sessionStore?: ComposioSessionStore;
  /** Private, durable state for Composio input-required continuations. */
  continuationStore?: ComposioContinuationStore;
}

/**
 * Run one policy-approved action for the verified user.
 *
 * The caller may choose only the tool name and its arguments. The app comes
 * from the discovery registry entry and owner allowlist. Every other value is
 * built here from the server environment and the agent's verified identity.
 */
export async function runAppTool(
  deps: AppToolDeps,
  toolSlug: unknown,
  toolArguments: unknown
): Promise<AppToolResult | AppToolInputRequired> {
  // 1. Identity is checked first, against this registry's own owner.
  deps.registry.claim(deps.clerkUserId);
  const toolkits = allowlistFromEnv(deps.env);
  composioUserId(deps.clerkUserId);

  // 2. The name must look like a tool slug before it reaches a lookup.
  if (!isSafeToolSlug(toolSlug)) {
    throw new ComposioSetupError(
      "invalid_tool",
      "I couldn't identify the exact app action. Search for the action again, then use its exact name."
    );
  }

  // 3. The toolkit comes from the trusted registry entry for this exact slug.
  //    The model never names an app.
  // One budget slot covers one call. A recovery search is a provider call, so
  // it uses the same budget as the action and cannot bypass the limit.
  let budgetTaken = false;

  let entry: DiscoveredTool | undefined = deps.registry.get(toolSlug);
  if (!entry) {
    // The agent's memory is empty after hibernation or on a new instance.
    // One bounded, user-scoped search may recover a read-like action. Writes
    // require a discovered schema, so they are never recovered from an empty
    // registry and executed without an exact schema.
    const mayRecoverRead = isReadCandidateSlug(toolSlug);
    if (!mayRecoverRead) throw notAllowed();
    budgetTaken = true;
    if (!deps.limiter.tryTake()) throw rateLimited();
    let searches = 0;
    while (!entry && searches < MAX_EXECUTION_RECOVERY_SEARCHES) {
      searches += 1;
      await recoverDiscoveredTool(
        deps.client,
        deps.clerkUserId,
        toolSlug,
        deps.env,
        toolkits,
        deps.registry,
        deps.sessionStore
      );
      entry = deps.registry.get(toolSlug);
    }
  }
  if (!entry) {
    throw new ComposioSetupError(
      "invalid_tool",
      "That action is not in this user's discovered tools. Search for it again, then run it."
    );
  }
  const toolkit = entry.toolkit;

  // 4. The registry toolkit must be owner-allowlisted and the action slug
  //    must belong to that toolkit. Discovery is the source of this mapping.
  if (!toolkits.includes(toolkit) || !discoveredToolMatchesToolkit(entry)) {
    throw notAllowed();
  }

  // 5. Apply the server policy. Unambiguous reads and writes can execute for
  //    owner-allowlisted toolkits. Destructive, ambiguous and unknown actions
  //    remain blocked. Descriptions are never trusted.
  const permission = executionPermissionFor(entry);
  if (permission === "blocked") throw notAllowed();
  // The provider session is narrowed to this one exact action, not the full
  // toolkit allowlist. A write session cannot expose sibling actions.
  const allowedTools = [toolSlug];

  // 6. Best-effort limit. A refused action never uses up the user's budget.
  //    A call that already paid for a recovery search does not pay twice.
  if (!budgetTaken && !deps.limiter.tryTake()) throw rateLimited();

  // 7. The schema is read from the same tool in the app catalogue when it is
  //    not already in memory. A name alone never buys a call.
  if (!entry.inputSchema) {
    const repaired = await getFullToolSchema(
      deps.client,
      deps.clerkUserId,
      entry,
      deps.env,
      deps.registry,
      deps.sessionStore
    );
    if (!repaired) {
      throw new ComposioSetupError(
        "schema_unavailable",
        "This action could not be checked right now. Nothing was run."
      );
    }
    deps.registry.remember([repaired]);
    entry = repaired;
  }
  if (
    !entry.inputSchema ||
    entry.toolkit !== toolkit ||
    entry.slug !== toolSlug ||
    executionPermissionFor(entry) !== permission
  ) {
    throw new ComposioSetupError(
      "schema_unavailable",
      "This action could not be checked right now. Nothing was run."
    );
  }

  // 8. Arguments must fit the discovered schema and the hard limits.
  const args = validateToolArguments(entry.inputSchema, toolArguments);
  // The original Gmail draft flow remains plain-text only. This validation is
  // separate from the generic policy-driven permission check for writes.
  if (toolkit === "gmail" && toolSlug === "GMAIL_CREATE_EMAIL_DRAFT") {
    const recipient = args.recipient_email;
    const subject = args.subject;
    const body = args.body;
    if (
      typeof recipient !== "string" ||
      !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(recipient.trim()) ||
      typeof subject !== "string" ||
      !subject.trim() ||
      typeof body !== "string" ||
      !body.trim() ||
      args.is_html !== false
    ) {
      throw badArguments();
    }
  }

  // 9. A user-scoped session, narrowed to one toolkit and this exact
  //    discovered action. The provider cannot widen the action scope.
  let session;
  try {
    const created = await createUserSession(
      deps.client,
      deps.clerkUserId,
      deps.env,
      {
        toolkits: [toolkit],
        tools: { [toolkit]: { enable: allowedTools } },
        // Read sessions disable write hints. A write session is possible only
        // after the server policy check and exposes this exact action alone.
        blockWriteHints: permission === "read"
      },
      deps.sessionStore
    );
    session = created.session;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "execution_failed",
      "Could not reach the app right now. Please try again later."
    );
  }

  // 10. Do not run anything until the app is connected for this user.
  try {
    const page = await session.toolkits({ toolkits: [toolkit] });
    const item = page.items.find((entryItem) => entryItem.slug === toolkit);
    if (!item?.connection?.isActive) {
      throw new ComposioSetupError(
        "not_connected",
        "This app is not connected to your account. Ask the user to connect it in the Apps tab."
      );
    }
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "execution_failed",
      "Could not check the app connection right now. Please try again later."
    );
  }

  // 11. Execute through the documented multi-execute meta-tool. The
  // workflow ID came from this user's earlier COMPOSIO_SEARCH_TOOLS call.
  const workflowSessionId = deps.registry.getWorkflowSessionId();
  if (!workflowSessionId) {
    throw new ComposioSetupError(
      "schema_unavailable",
      "The app workflow expired. Search for the action again before running it."
    );
  }
  const metaArguments = multiExecuteArguments(toolSlug, args, workflowSessionId);
  let result: Awaited<ReturnType<typeof session.executeMeta>>;
  try {
    result = await session.executeMeta("COMPOSIO_MULTI_EXECUTE_TOOL", metaArguments);
  } catch (error) {
    // Composio guarantees that an input-required call has not executed. Keep
    // its opaque state server-side and expose only a random continuation ID.
    if (
      error instanceof Error &&
      error.name === "ComposioToolInputRequiredError"
    ) {
      const continuation = await saveInputContinuation(
        deps,
        session.sessionId,
        workflowSessionId,
        toolSlug,
        toolkit,
        args,
        error
      );
      if (continuation) return continuation;
      throw new ComposioSetupError(
        "input_required",
        "The app needs more information before it can run. Nothing was executed, and this request cannot be resumed safely."
      );
    }

    // Transport and authentication errors throw instead of returning a
    // result envelope. Never retry an uncertain write.
    throw new ComposioSetupError(
      "execution_failed",
      "The app did not return a confirmed result. Check the app before trying again."
    );
  }

  if (result?.resultType === "blocked") {
    if (result.blockReason?.type === "request_blocked") {
      throw new ComposioSetupError(
        "not_allowed_action",
        "The app blocked this action before it ran."
      );
    }
    if (result.blockReason?.type === "response_blocked") {
      throw new ComposioSetupError(
        "execution_failed",
        "The action may have run, but its result was blocked. Check the app before trying again."
      );
    }
    throw new ComposioSetupError(
      "execution_failed",
      "The app blocked the result and Zorqen cannot confirm whether the action ran. Check the app before trying again."
    );
  }

  if (result?.resultType === "failed") {
    throw new ComposioSetupError(
      "execution_failed",
      "The app reported a failure. Zorqen cannot confirm whether it completed; check the app before trying again."
    );
  }

  // Unknown or missing statuses are not success. Do not inspect data fields
  // such as successful: they are tool-specific and not part of the envelope.
  if (result?.resultType !== "completed") {
    throw new ComposioSetupError(
      "execution_failed",
      "The app did not confirm that the action completed. Check the app before trying again."
    );
  }

  // Composio's resultType is the only generic execution status.
  // The data payload is tool-specific and may legitimately contain fields
  // named "successful", "error" or "status"; never reinterpret those fields
  // as the session envelope's status.

  // 13. Use the toolkit projector when one exists; otherwise apply the generic
  //     secret-filtering projection. The size limit applies after projection.
  return projectCompletedResult(
    toolkit,
    toolSlug,
    extractMultiExecuteResult(result.data, toolSlug)
  );
}

/**
 * Resume one pending Composio input request. The continuation is scoped to
 * the verified Clerk user, expires quickly, and is consumed before execution.
 * If Composio asks another question, a fresh one-use continuation is issued.
 */
export async function resumeAppTool(
  deps: AppToolDeps,
  continuationId: unknown,
  inputResponses: unknown
): Promise<AppToolResult | AppToolInputRequired> {
  deps.registry.claim(deps.clerkUserId);
  composioUserId(deps.clerkUserId);
  const toolkits = allowlistFromEnv(deps.env);
  const store = deps.continuationStore;

  if (
    typeof continuationId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(continuationId) ||
    !store?.withLock
  ) {
    throw new ComposioSetupError(
      "invalid_continuation",
      "That request can no longer be continued. Start the action again if it is still needed."
    );
  }

  const key = continuationKey(deps.clerkUserId, continuationId);
  return store.withLock(key, async () => {
    const pending = await store.get(key);
    if (
      !pending ||
      pending.ownerUserId !== deps.clerkUserId ||
      !Number.isFinite(pending.expiresAt) ||
      pending.expiresAt <= Date.now() ||
      !toolkits.includes(pending.toolkit) ||
      !pending.sessionId ||
      !pending.workflowSessionId ||
      !isSafeToolSlug(pending.toolSlug)
    ) {
      await store.delete(key);
      throw new ComposioSetupError(
        "invalid_continuation",
        "That request can no longer be continued. Start the action again if it is still needed."
      );
    }

    const responses = validateInputResponses(
      pending.inputRequests,
      inputResponses
    );
    if (!responses) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "The requested answers were incomplete or invalid. Please answer each question and try again."
      );
    }
    if (!deps.limiter.tryTake()) {
      throw new ComposioSetupError(
        "rate_limited",
        "Too many app actions were requested. Please wait before continuing."
      );
    }

    try {
      const session = await deps.client.sessions.use(pending.sessionId);
      const page = await session.toolkits({ toolkits: [pending.toolkit] });
      const item = page.items.find((entry) => entry.slug === pending.toolkit);
      if (!item?.connection?.isActive) {
        throw new ComposioSetupError(
          "not_connected",
          "This app is no longer connected. Reconnect it before starting again."
        );
      }

      // Consume immediately before execution. A timeout or uncertain result
      // must never allow a second submission of the same side effect.
      await store.delete(key);
      const result = await session.executeMeta(
        "COMPOSIO_MULTI_EXECUTE_TOOL",
        multiExecuteArguments(
          pending.toolSlug,
          pending.arguments,
          pending.workflowSessionId
        ),
        {
          inputResponses: responses,
          requestState: pending.requestState
        } as NonNullable<Parameters<typeof session.executeMeta>[2]>
      );

      if (result?.resultType === "blocked") {
        if (result.blockReason?.type === "request_blocked") {
          throw new ComposioSetupError(
            "not_allowed_action",
            "The app blocked this action before it ran."
          );
        }
        throw new ComposioSetupError(
          "execution_failed",
          "The action may have run, but Zorqen could not confirm its result. Check the app before trying again."
        );
      }
      if (result?.resultType === "failed") {
        throw new ComposioSetupError(
          "execution_failed",
          "The app reported a failure. Check the app before trying again."
        );
      }
      if (result?.resultType !== "completed") {
        throw new ComposioSetupError(
          "execution_failed",
          "The app did not confirm that the action completed. Check the app before trying again."
        );
      }

      return projectCompletedResult(
        pending.toolkit,
        pending.toolSlug,
        extractMultiExecuteResult(result.data, pending.toolSlug)
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "ComposioToolInputRequiredError"
      ) {
        const continuation = await saveInputContinuation(
          deps,
          pending.sessionId,
          pending.workflowSessionId,
          pending.toolSlug,
          pending.toolkit,
          pending.arguments,
          error
        );
        if (continuation) return continuation;
        throw new ComposioSetupError(
          "input_required",
          "The app needs more information before it can continue. Nothing was executed in this step."
        );
      }
      if (error instanceof ComposioSetupError) throw error;
      throw new ComposioSetupError(
        "execution_failed",
        "The app did not return a confirmed result. Check the app before trying again."
      );
    }
  });
}
