import {
  type ComposioClient,
  type ComposioSession,
  type ComposioSessionStore,
  ComposioSetupError,
  allowlistFromEnv,
  composioUserId,
  createUserSession,
  resolveActiveAccount,
  type SessionAccessOptions
} from "../composio";
import { type DiscoveredTool, type DiscoveryRegistry } from "../discovery";
import {
  type ExecutionPermission,
  discoveredToolMatchesToolkit,
  executionPermissionFor
} from "../discovered-tool-policy";
import {
  projectGenericResult,
  projectGmailResult,
  projectGoogleCalendarResult
} from "../result-projection";
import { ExecutionSchemaError, validateExecutionArguments } from "./arguments";

export interface SessionAdapterLimits {
  maxCharacters: number;
  maxStringLength: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
}

export const DEFAULT_SESSION_ADAPTER_LIMITS: Readonly<SessionAdapterLimits> = {
  maxCharacters: 8000,
  maxStringLength: 2000,
  maxArrayItems: 50,
  maxObjectKeys: 30,
  maxDepth: 6
};

const CONTINUATION_TTL_MS = 10 * 60 * 1000;

export interface SessionAdapterContinuation {
  ownerUserId: string;
  sessionId: string;
  workflowSessionId: string;
  toolSlug: string;
  toolkit: string;
  accountRef: string;
  accountId: string;
  arguments: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  requestState: string;
  inputRequests: Record<string, unknown>;
  /** True only when the server already collected approval for this write. */
  approvedWrite?: boolean;
  expiresAt: number;
}

export interface SessionAdapterContinuationStore {
  get(key: string): Promise<SessionAdapterContinuation | undefined>;
  put(key: string, value: SessionAdapterContinuation): Promise<void>;
  delete(key: string): Promise<void>;
  withLock?<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function safeInputRequests(value: unknown): Record<string, unknown> | null {
  if (!plainRecord(value)) return null;
  const output: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !plainRecord(raw)) return null;
    const request: Record<string, unknown> = {};
    for (const key of [
      "type",
      "mode",
      "message",
      "requestedSchema",
      "requested_schema"
    ]) {
      if (raw[key] !== undefined) request[key] = raw[key];
    }
    if (
      typeof request.message !== "string" ||
      (!("requestedSchema" in request) && !("requested_schema" in request))
    ) {
      return null;
    }
    output[id] = request;
  }
  const encoded = JSON.stringify(output);
  return encoded && encoded.length <= 12000 ? output : null;
}

function validateInputResponses(
  requests: Record<string, unknown>,
  value: unknown
): Record<string, unknown> | null {
  if (!plainRecord(value)) return null;
  const expected = Object.keys(requests).sort();
  const received = Object.keys(value).sort();
  if (
    expected.length === 0 ||
    expected.length !== received.length ||
    expected.some((key, index) => key !== received[index])
  ) {
    return null;
  }
  for (const answer of Object.values(value)) {
    if (!plainRecord(answer)) return null;
    if (!["accept", "decline", "cancel"].includes(String(answer.action))) {
      return null;
    }
    if (answer.action === "accept" && !plainRecord(answer.content)) {
      return null;
    }
  }
  const encoded = JSON.stringify(value);
  return encoded && encoded.length <= 8000 ? value : null;
}

export interface SessionAdapterDeps {
  client: ComposioClient;
  clerkUserId: string;
  env: Pick<Env, "COMPOSIO_TOOLKITS">;
  registry: DiscoveryRegistry;
  sessionStore?: ComposioSessionStore;
  continuationStore?: SessionAdapterContinuationStore;
  /** Best-effort per-agent action budget. Not a security boundary. */
  limiter?: { tryTake(): boolean };
  /** Aborted when the user cancels the active chat task. */
  signal?: AbortSignal;
  limits?: Partial<SessionAdapterLimits>;
  createSession?: (
    client: ComposioClient,
    clerkUserId: string,
    env: Pick<Env, "COMPOSIO_TOOLKITS">,
    access: SessionAccessOptions,
    store?: ComposioSessionStore
  ) => Promise<{ userId: string; session: ComposioSession }>;
}

export interface SessionActionResult {
  status: "completed";
  toolSlug: string;
  toolkit: string;
  data: unknown;
}

export interface ExecuteDiscoveredOptions {
  /** Set by the server orchestration layer only after user approval. */
  approvedWrite?: boolean;
  /** Opaque server-issued account reference chosen by the user. */
  accountRef?: string;
  /** True when the approved plan is for an explicit write action. */
  signal?: AbortSignal;
}

export interface SessionInputRequiredResult {
  status: "input_required";
  toolSlug: string;
  toolkit: string;
  continuationId: string;
  inputRequests: Record<string, unknown>;
}

export type SessionAdapterResult =
  | SessionActionResult
  | SessionInputRequiredResult;

function fail(
  code: ConstructorParameters<typeof ComposioSetupError>[0],
  message: string
): never {
  throw new ComposioSetupError(code, message);
}

function continuationKey(userId: string, continuationId: string): string {
  return `composio:input-continuation:${userId}:${continuationId}`;
}

function inputRequiredState(error: unknown): {
  inputRequests: unknown;
  requestState: string;
} | null {
  if (
    !error ||
    typeof error !== "object" ||
    (error as { name?: unknown }).name !== "ComposioToolInputRequiredError"
  ) {
    return null;
  }
  const value = error as {
    inputRequests?: unknown;
    requestState?: unknown;
  };
  if (typeof value.requestState !== "string" || !value.requestState)
    return null;
  return {
    inputRequests: value.inputRequests,
    requestState: value.requestState
  };
}

function multiExecuteArguments(
  toolSlug: string,
  arguments_: Record<string, unknown>,
  workflowSessionId: string,
  accountId: string
): Record<string, unknown> {
  return {
    tools: [{ tool_slug: toolSlug, arguments: arguments_, account: accountId }],
    thought:
      "Execute the single user-requested action after Zorqen policy checks.",
    sync_response_to_workbench: false,
    current_step: "EXECUTING_ACTION",
    current_step_metric: "1/1 actions",
    session_id: workflowSessionId
  };
}

function projectActionResult(
  toolkit: string,
  toolSlug: string,
  data: unknown
): unknown {
  if (toolkit === "gmail") return projectGmailResult(toolSlug, data);
  if (toolkit === "googlecalendar")
    return projectGoogleCalendarResult(toolSlug, data);
  return projectGenericResult(data);
}

function extractRowData(rowValue: unknown, toolSlug: string): unknown {
  const row =
    rowValue && typeof rowValue === "object" && !Array.isArray(rowValue)
      ? (rowValue as Record<string, unknown>)
      : {};
  if ((row.tool_slug ?? row.toolSlug ?? row.slug) !== toolSlug) {
    return fail(
      "execution_failed",
      "The app returned a result for a different action. Check the app before trying again."
    );
  }

  const response =
    row.response &&
    typeof row.response === "object" &&
    !Array.isArray(row.response)
      ? (row.response as Record<string, unknown>)
      : row;
  // The session envelope's resultType is authoritative. The per-action row
  // may carry its own resultType; a tool payload field named `successful` is
  // data and never the general execution status.
  if (
    response.resultType !== undefined &&
    response.resultType !== "completed"
  ) {
    return fail(
      "execution_failed",
      "The app did not confirm that the requested action completed. Check the app before trying again."
    );
  }
  if (response.successful === false && response.resultType === undefined) {
    return fail(
      "execution_failed",
      "The app did not confirm that the requested action completed. Check the app before trying again."
    );
  }
  for (const key of ["data", "output", "result"]) {
    if (Object.hasOwn(response, key)) return response[key];
  }
  return fail(
    "execution_failed",
    "The app did not return the action's result. Check the app before trying again."
  );
}

function extractActionResult(data: unknown, toolSlug: string): unknown {
  const envelope =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};

  const rows = Array.isArray(envelope.results) ? envelope.results : [];
  if (rows.length !== 1) {
    return fail(
      "execution_failed",
      "The app returned an unexpected execution result. Check the app before trying again."
    );
  }
  return extractRowData(rows[0], toolSlug);
}

async function saveInputRequired(
  deps: SessionAdapterDeps,
  session: ComposioSession,
  workflowSessionId: string,
  tool: DiscoveredTool,
  arguments_: Record<string, unknown>,
  error: unknown,
  approvedWrite = false,
  account?: { accountRef: string; accountId: string }
): Promise<SessionInputRequiredResult | null> {
  const store = deps.continuationStore;
  const required = inputRequiredState(error);
  const requests = safeInputRequests(required?.inputRequests);
  if (!store || !required || !requests || !account) return null;

  const continuationId = crypto.randomUUID();
  const record: SessionAdapterContinuation = {
    ownerUserId: deps.clerkUserId,
    sessionId: session.sessionId,
    workflowSessionId,
    toolSlug: tool.slug,
    toolkit: tool.toolkit,
    accountRef: account.accountRef,
    accountId: account.accountId,
    arguments: arguments_,
    inputSchema: tool.inputSchema ?? {},
    requestState: required.requestState,
    inputRequests: requests,
    ...(approvedWrite ? { approvedWrite: true } : {}),
    expiresAt: Date.now() + CONTINUATION_TTL_MS
  };
  await store.put(continuationKey(deps.clerkUserId, continuationId), record);
  return {
    status: "input_required",
    toolSlug: tool.slug,
    toolkit: tool.toolkit,
    continuationId,
    inputRequests: requests
  };
}

/**
 * Execute one already-discovered action in the standard Composio router
 * session. The registry supplies the action/schema/workflow ID; model input
 * supplies only the action slug and argument values.
 */
export async function executeDiscoveredAction(
  deps: SessionAdapterDeps,
  toolSlugValue: unknown,
  rawArguments: unknown,
  options: ExecuteDiscoveredOptions = {}
): Promise<SessionAdapterResult> {
  deps.registry.claim(deps.clerkUserId);
  composioUserId(deps.clerkUserId);
  const signal = options.signal ?? deps.signal;
  if (signal?.aborted) {
    return fail("cancelled", "This task was cancelled. Nothing was run.");
  }
  const allowlist = allowlistFromEnv(deps.env);

  if (
    typeof toolSlugValue !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(toolSlugValue)
  ) {
    return fail(
      "invalid_tool",
      "I couldn't identify the exact app action. Search for it again."
    );
  }

  const tool = deps.registry.get(toolSlugValue);
  if (!tool || !allowlist.includes(tool.toolkit)) {
    return fail(
      "invalid_tool",
      "That app action was not found in this user's recent search. Search again before running it."
    );
  }
  if (!discoveredToolMatchesToolkit(tool)) {
    return fail(
      "not_allowed_action",
      "That action does not belong to its discovered app. Nothing was run."
    );
  }

  const permission = executionPermissionFor(tool);
  if (permission === "blocked") {
    return fail(
      "not_allowed_action",
      "That action is not permitted to run. Nothing was run."
    );
  }
  const approvedWrite =
    permission === "write" && options.approvedWrite === true;
  if (permission === "write" && !approvedWrite) {
    return fail(
      "approval_required",
      "This action changes something outside Zorqen. It needs your approval before it can run. Nothing was run."
    );
  }
  if (!tool.inputSchema) {
    return fail(
      "schema_unavailable",
      "This action's input schema is not available. Nothing was run."
    );
  }

  let arguments_: Record<string, unknown>;
  try {
    arguments_ = validateExecutionArguments(tool.inputSchema, rawArguments, {
      ...DEFAULT_SESSION_ADAPTER_LIMITS,
      ...deps.limits
    });
  } catch (error) {
    if (error instanceof ExecutionSchemaError) {
      return fail(
        error.code,
        error.code === "schema_unavailable"
          ? "This action's input schema cannot be safely checked. Nothing was run."
          : "Those arguments do not match this app action. Nothing was run."
      );
    }
    return fail(
      "invalid_arguments",
      "Those arguments are not valid for this app action. Nothing was run."
    );
  }

  const workflowSessionId =
    deps.registry.getWorkflowSessionIdForTool(tool.slug) ??
    deps.registry.getWorkflowSessionId();
  if (!workflowSessionId) {
    return fail(
      "schema_unavailable",
      "The app workflow expired. Search for the action again before running it."
    );
  }
  if (deps.limiter && !deps.limiter.tryTake()) {
    return fail(
      "rate_limited",
      "Too many app actions were requested. Please wait a moment and try again."
    );
  }
  if (signal?.aborted) {
    return fail("cancelled", "This task was cancelled. Nothing was run.");
  }

  // Reuse the same user-scoped router session that performed discovery.
  // The per-action workflow ID is passed to MULTI_EXECUTE_TOOL below; making
  // a second narrowed Composio session would detach execution from discovery.
  if (!deps.sessionStore && !deps.createSession) {
    return fail(
      "session_failed",
      "The discovery session could not be restored. Search for the action again."
    );
  }

  let session: ComposioSession;
  try {
    const createSession = deps.createSession ?? createUserSession;
    const created = await createSession(
      deps.client,
      deps.clerkUserId,
      deps.env,
      {},
      deps.sessionStore
    );
    if (created.userId !== deps.clerkUserId) {
      return fail(
        "invalid_identity",
        "We could not confirm the app session belongs to your account. Nothing was run."
      );
    }
    session = created.session;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    return fail(
      "session_failed",
      "Could not open a session for your apps. Please try again later."
    );
  }

  let account: { accountRef: string; accountId: string };
  try {
    const page = await session.toolkits({ toolkits: [tool.toolkit] });
    const connected = page.items.some(
      (item) => item.slug === tool.toolkit && item.connection?.isActive === true
    );
    if (!connected) {
      return fail(
        "not_connected",
        "This app is not connected to your account. Connect it in the Apps tab."
      );
    }
    account = await resolveActiveAccount(
      deps.client,
      deps.clerkUserId,
      tool.toolkit,
      options.accountRef
    );
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    return fail(
      "execution_failed",
      "Could not check the app connection. Nothing was run."
    );
  }

  try {
    const result = await session.executeMeta(
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      multiExecuteArguments(
        tool.slug,
        arguments_,
        workflowSessionId,
        account.accountId
      )
    );

    if (result?.resultType === "blocked") {
      if (result.blockReason?.type === "request_blocked") {
        return fail(
          "not_allowed_action",
          "The app blocked this action before it ran."
        );
      }
      return fail(
        "execution_failed",
        "The app blocked the result. Check the app before trying again."
      );
    }
    if (result?.resultType === "failed") {
      return fail(
        "execution_failed",
        "The app reported a failure. Check the app before trying again."
      );
    }
    if (result?.resultType !== "completed") {
      return fail(
        "execution_failed",
        "The app did not confirm that the action completed. Check the app before trying again."
      );
    }

    return {
      status: "completed",
      toolSlug: tool.slug,
      toolkit: tool.toolkit,
      data: projectActionResult(
        tool.toolkit,
        tool.slug,
        extractActionResult(result.data, tool.slug)
      )
    };
  } catch (error) {
    const pending = inputRequiredState(error);
    if (pending) {
      const continuation = await saveInputRequired(
        deps,
        session,
        workflowSessionId,
        tool,
        arguments_,
        error,
        approvedWrite,
        account
      );
      if (continuation) return continuation;
      return fail(
        "input_required",
        "The app needs more information before it can run. Nothing was executed."
      );
    }
    if (error instanceof ComposioSetupError) throw error;
    return fail(
      "execution_failed",
      "The app did not return a confirmed result. Check the app before trying again."
    );
  }
}

/**
 * Resume a single-use input request in the same Composio router session.
 * The continuation is locked and consumed before the provider call, so a
 * retry cannot accidentally execute the same side effect twice.
 */
export async function resumeDiscoveredAction(
  deps: SessionAdapterDeps,
  continuationId: unknown,
  rawInputResponses: unknown
): Promise<SessionAdapterResult> {
  deps.registry.claim(deps.clerkUserId);
  composioUserId(deps.clerkUserId);
  const store = deps.continuationStore;
  if (
    typeof continuationId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(continuationId) ||
    !store?.withLock
  ) {
    return fail(
      "invalid_continuation",
      "That request can no longer be continued. Start the action again if it is still needed."
    );
  }

  const key = continuationKey(deps.clerkUserId, continuationId);
  return store.withLock(key, async () => {
    const record = await store.get(key);
    if (
      !record ||
      record.ownerUserId !== deps.clerkUserId ||
      record.expiresAt <= Date.now()
    ) {
      if (record) await store.delete(key);
      return fail(
        "invalid_continuation",
        "That request can no longer be continued. Start the action again if it is still needed."
      );
    }

    const allowlist = allowlistFromEnv(deps.env);
    const tool: DiscoveredTool = {
      slug: record.toolSlug,
      toolkit: record.toolkit,
      description: "",
      inputSchema: record.inputSchema,
      knownPitfalls: [],
      schemaAvailable: true
    };
    if (
      !Number.isFinite(record.expiresAt) ||
      !allowlist.includes(record.toolkit) ||
      !discoveredToolMatchesToolkit(tool) ||
      typeof record.accountRef !== "string" ||
      typeof record.accountId !== "string" ||
      !record.accountId ||
      executionPermissionFor(tool) === "blocked" ||
      (executionPermissionFor(tool) === "write" &&
        record.approvedWrite !== true)
    ) {
      return fail(
        "invalid_continuation",
        "The original app action is no longer available. Search for it again."
      );
    }
    try {
      validateExecutionArguments(record.inputSchema, record.arguments, {
        ...DEFAULT_SESSION_ADAPTER_LIMITS,
        ...deps.limits
      });
    } catch {
      return fail(
        "invalid_continuation",
        "The original app action details could not be confirmed. Search for it again."
      );
    }

    const inputResponses = validateInputResponses(
      record.inputRequests,
      rawInputResponses
    );
    if (!inputResponses) {
      return fail(
        "invalid_continuation",
        "The answers do not match the app's request. Nothing was run."
      );
    }

    if (!deps.sessionStore && !deps.createSession) {
      return fail(
        "session_failed",
        "The original app session could not be restored. Search for the action again."
      );
    }
    if (deps.limiter && !deps.limiter.tryTake()) {
      return fail(
        "rate_limited",
        "Too many app actions were requested. Please wait a moment and try again."
      );
    }

    // Consume before any provider execution. A failure after this point is
    // never retried automatically; the user must check the app or start over.
    await store.delete(key);

    let session: ComposioSession;
    try {
      const createSession = deps.createSession ?? createUserSession;
      const created = await createSession(
        deps.client,
        deps.clerkUserId,
        deps.env,
        {},
        deps.sessionStore
      );
      if (
        created.userId !== deps.clerkUserId ||
        created.session.sessionId !== record.sessionId
      ) {
        return fail(
          "invalid_identity",
          "The original app session could not be confirmed. Nothing was run."
        );
      }
      session = created.session;
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      return fail(
        "session_failed",
        "The original app session could not be restored. Start the action again."
      );
    }

    let account: { accountRef: string; accountId: string };
    try {
      const page = await session.toolkits({ toolkits: [record.toolkit] });
      const connected = page.items.some(
        (item) =>
          item.slug === record.toolkit && item.connection?.isActive === true
      );
      if (!connected) {
        return fail(
          "not_connected",
          "This app is no longer connected to your account. Connect it in the Apps tab."
        );
      }
      account = await resolveActiveAccount(
        deps.client,
        deps.clerkUserId,
        record.toolkit,
        record.accountRef
      );
      if (account.accountId !== record.accountId) {
        return fail(
          "invalid_account",
          "The selected account is no longer available. Choose the account again and start the action again."
        );
      }
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      return fail(
        "execution_failed",
        "Could not check the app connection. Nothing was run."
      );
    }

    try {
      const result = await session.executeMeta(
        "COMPOSIO_MULTI_EXECUTE_TOOL",
        multiExecuteArguments(
          record.toolSlug,
          record.arguments,
          record.workflowSessionId,
          account.accountId
        ),
        {
          inputResponses,
          requestState: record.requestState
        } as Parameters<ComposioSession["executeMeta"]>[2]
      );

      if (result?.resultType === "failed" || result?.resultType === "blocked") {
        return fail(
          "execution_failed",
          "The app did not confirm that the action completed. Check the app before trying again."
        );
      }
      if (result?.resultType !== "completed") {
        return fail(
          "execution_failed",
          "The app did not confirm that the action completed. Check the app before trying again."
        );
      }
      return {
        status: "completed",
        toolSlug: record.toolSlug,
        toolkit: record.toolkit,
        data: projectActionResult(
          record.toolkit,
          record.toolSlug,
          extractActionResult(result.data, record.toolSlug)
        )
      };
    } catch (error) {
      const pending = inputRequiredState(error);
      if (pending) {
        const continuation = await saveInputRequired(
          deps,
          session,
          record.workflowSessionId,
          tool,
          record.arguments,
          error,
          record.approvedWrite === true,
          account
        );
        if (continuation) return continuation;
        return fail(
          "input_required",
          "The app needs more information before it can continue. Nothing was executed."
        );
      }
      if (error instanceof ComposioSetupError) throw error;
      return fail(
        "execution_failed",
        "The app did not return a confirmed result. Check the app before trying again."
      );
    }
  });
}

// ── Multi-action plans ────────────────────────────────────────────────

export const MAX_PLAN_ACTIONS = 8;

export interface NormalizedPlanAction {
  id: string;
  toolSlug: string;
  arguments: Record<string, unknown>;
  accountRef?: string;
  dependsOn: string[];
}

export type PlanActionStatus =
  | "completed"
  | "failed"
  | "skipped"
  | "cancelled"
  | "input_required";

export interface PlanActionOutcome {
  id: string;
  toolSlug: string;
  toolkit?: string;
  status: PlanActionStatus;
  data?: unknown;
  error?: string;
  message?: string;
  continuationId?: string;
  inputRequests?: Record<string, unknown>;
  accountRef?: string;
}

export interface SessionPlanResult {
  status:
    | "completed"
    | "partially_completed"
    | "failed"
    | "cancelled"
    | "input_required";
  results: PlanActionOutcome[];
}

export interface ExecutePlanOptions {
  approvedWrite?: boolean;
  signal?: AbortSignal;
}

function planFailure(): never {
  return fail(
    "invalid_arguments",
    "The action plan is not valid. Nothing was run."
  );
}

/** Validate the shape of a multi-action plan and its dependency order. */
export function normalizeActionPlan(raw: unknown): NormalizedPlanAction[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_PLAN_ACTIONS
  ) {
    return planFailure();
  }
  const actions: NormalizedPlanAction[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (!plainRecord(item)) return planFailure();
    const id = item.id;
    const toolSlug = item.toolSlug;
    if (
      typeof id !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id) ||
      ids.has(id) ||
      typeof toolSlug !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(toolSlug)
    ) {
      return planFailure();
    }
    ids.add(id);
    const args = item.arguments ?? {};
    if (!plainRecord(args)) return planFailure();
    const accountRef = item.accountRef;
    if (
      accountRef !== undefined &&
      (typeof accountRef !== "string" ||
        !/^acct_[0-9a-f]{16}$/.test(accountRef))
    ) {
      return planFailure();
    }
    const rawDepends = item.dependsOn ?? [];
    if (!Array.isArray(rawDepends) || rawDepends.length > MAX_PLAN_ACTIONS) {
      return planFailure();
    }
    const dependsOn: string[] = [];
    for (const dep of rawDepends) {
      if (typeof dep !== "string" || dep === id || dependsOn.includes(dep)) {
        return planFailure();
      }
      dependsOn.push(dep);
    }
    actions.push({
      id,
      toolSlug,
      arguments: args,
      ...(accountRef ? { accountRef } : {}),
      dependsOn
    });
  }
  for (const action of actions) {
    for (const dep of action.dependsOn) {
      if (!ids.has(dep)) return planFailure();
    }
  }
  // Reject cycles before any provider access.
  const byId = new Map(actions.map((action) => [action.id, action]));
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const current = state.get(id) ?? 0;
    if (current === 1) return planFailure();
    if (current === 2) return;
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) visit(dep);
    state.set(id, 2);
  };
  for (const action of actions) visit(action.id);
  return actions;
}

interface PreparedPlanAction {
  action: NormalizedPlanAction;
  tool: DiscoveredTool;
  account: { accountRef: string; accountId: string };
  workflowSessionId: string;
  permission: ExecutionPermission;
}

function extractBatchOutcome(
  envelopeData: unknown,
  group: PreparedPlanAction[]
): Array<{ ok: true; data: unknown } | { ok: false }> {
  const failAll = (): Array<{ ok: false }> =>
    group.map(() => ({ ok: false as const }));
  if (!plainRecord(envelopeData)) return failAll();
  const envelope = envelopeData;
  if (!Array.isArray(envelope.results)) return failAll();
  const rows = envelope.results;
  // A missing, duplicate or unexpected row can mis-correlate outcomes. Require
  // exactly one result for every action in the batch before trusting any row.
  if (rows.length !== group.length) return failAll();
  if (!rows.every((row) => plainRecord(row))) return failAll();
  const typedRows = rows as Array<Record<string, unknown>>;

  const hasAnyIndex = typedRows.some((row) => row.index !== undefined);
  if (
    hasAnyIndex &&
    typedRows.some(
      (row) =>
        typeof row.index !== "number" ||
        !Number.isInteger(row.index) ||
        row.index < 0 ||
        row.index >= group.length
    )
  ) {
    return failAll();
  }
  const seenIndexes = new Set<number>();
  if (hasAnyIndex) {
    for (const row of typedRows) {
      const index = row.index as number;
      if (seenIndexes.has(index)) return failAll();
      seenIndexes.add(index);
    }
    if (seenIndexes.size !== group.length) return failAll();
  }

  const rowSlug = (row: Record<string, unknown>): unknown =>
    row.tool_slug ?? row.toolSlug ?? row.slug;
  const used = new Set<number>();
  const aligned: Array<Record<string, unknown>> = [];
  for (const [index, prepared] of group.entries()) {
    let rowIndex = -1;
    if (hasAnyIndex) {
      rowIndex = typedRows.findIndex((row) => row.index === index);
      if (rowIndex === -1) return failAll();
    } else {
      for (let i = 0; i < typedRows.length; i += 1) {
        if (used.has(i)) continue;
        if (rowSlug(typedRows[i]!) === prepared.tool.slug) {
          rowIndex = i;
          break;
        }
      }
    }
    if (rowIndex === -1 || used.has(rowIndex)) return failAll();
    const row = typedRows[rowIndex]!;
    if (rowSlug(row) !== prepared.tool.slug) return failAll();
    used.add(rowIndex);
    aligned.push(row);
  }
  if (used.size !== group.length) return failAll();
  return group.map((prepared, index) => {
    try {
      return {
        ok: true as const,
        data: extractRowData(aligned[index]!, prepared.tool.slug)
      };
    } catch {
      return { ok: false as const };
    }
  });
}

/**
 * Execute several discovered actions as one approved plan.
 *
 * - Every action is checked against the registry, server policy, toolkit
 *   allowlist, schema and exact active account before anything runs.
 * - Independent actions in the same workflow run together in one
 *   `COMPOSIO_MULTI_EXECUTE_TOOL` call. Actions with dependencies wait for
 *   their dependency to complete.
 * - A failed, skipped or cancelled dependency blocks its dependents.
 * - Partial success is reported per action and never inflated to full success.
 */
export async function executeDiscoveredActionPlan(
  deps: SessionAdapterDeps,
  rawPlan: unknown,
  options: ExecutePlanOptions = {}
): Promise<SessionPlanResult> {
  deps.registry.claim(deps.clerkUserId);
  composioUserId(deps.clerkUserId);
  const signal = options.signal ?? deps.signal;
  if (signal?.aborted) {
    return fail("cancelled", "This task was cancelled. Nothing was run.");
  }
  const allowlist = allowlistFromEnv(deps.env);
  const actions = normalizeActionPlan(rawPlan);

  const tools = new Map<string, DiscoveredTool>();
  const permissions = new Map<string, ExecutionPermission>();
  let anyWrite = false;
  for (const action of actions) {
    const tool = deps.registry.get(action.toolSlug);
    if (!tool || !allowlist.includes(tool.toolkit)) {
      return fail(
        "invalid_tool",
        "An app action in the plan was not found in this user's recent search. Search again before running it."
      );
    }
    if (!discoveredToolMatchesToolkit(tool)) {
      return fail(
        "not_allowed_action",
        "An action in the plan does not belong to its discovered app. Nothing was run."
      );
    }
    const permission = executionPermissionFor(tool);
    if (permission === "blocked") {
      return fail(
        "not_allowed_action",
        "An action in the plan is not permitted to run. Nothing was run."
      );
    }
    if (permission === "write") anyWrite = true;
    if (!tool.inputSchema) {
      return fail(
        "schema_unavailable",
        "An action's input schema is not available. Nothing was run."
      );
    }
    try {
      validateExecutionArguments(tool.inputSchema, action.arguments, {
        ...DEFAULT_SESSION_ADAPTER_LIMITS,
        ...deps.limits
      });
    } catch (error) {
      if (error instanceof ExecutionSchemaError) {
        return fail(
          error.code,
          error.code === "schema_unavailable"
            ? "An action's input schema cannot be safely checked. Nothing was run."
            : "An action's arguments do not match its app action. Nothing was run."
        );
      }
      return fail(
        "invalid_arguments",
        "An action's arguments are not valid for its app action. Nothing was run."
      );
    }
    tools.set(action.id, tool);
    permissions.set(action.id, permission);
  }

  if (anyWrite && options.approvedWrite !== true) {
    return fail(
      "approval_required",
      "This plan includes a change outside Zorqen. It needs your approval before it can run. Nothing was run."
    );
  }

  const prepared: PreparedPlanAction[] = [];
  const accountCache = new Map<
    string,
    Promise<{ accountRef: string; accountId: string }>
  >();
  const resolveAccount = (
    toolkit: string,
    accountRef?: string
  ): Promise<{ accountRef: string; accountId: string }> => {
    const cacheKey = `${toolkit}:${accountRef ?? ""}`;
    const cached = accountCache.get(cacheKey);
    if (cached) return cached;
    const pending = resolveActiveAccount(
      deps.client,
      deps.clerkUserId,
      toolkit,
      accountRef
    );
    accountCache.set(cacheKey, pending);
    return pending;
  };

  for (const action of actions) {
    const tool = tools.get(action.id)!;
    const workflowSessionId =
      deps.registry.getWorkflowSessionIdForTool(tool.slug) ??
      deps.registry.getWorkflowSessionId();
    if (!workflowSessionId) {
      return fail(
        "schema_unavailable",
        "The app workflow expired. Search for the action again before running it."
      );
    }
    let account: { accountRef: string; accountId: string };
    try {
      account = await resolveAccount(tool.toolkit, action.accountRef);
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      return fail(
        "execution_failed",
        "Could not check the app connection. Nothing was run."
      );
    }
    prepared.push({
      action,
      tool,
      account,
      workflowSessionId,
      permission: permissions.get(action.id)!
    });
  }

  if (!deps.sessionStore && !deps.createSession) {
    return fail(
      "session_failed",
      "The discovery session could not be restored. Search for the action again."
    );
  }

  let session: ComposioSession;
  try {
    const createSession = deps.createSession ?? createUserSession;
    const created = await createSession(
      deps.client,
      deps.clerkUserId,
      deps.env,
      {},
      deps.sessionStore
    );
    if (created.userId !== deps.clerkUserId) {
      return fail(
        "invalid_identity",
        "We could not confirm the app session belongs to your account. Nothing was run."
      );
    }
    session = created.session;
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    return fail(
      "session_failed",
      "Could not open a session for your apps. Please try again later."
    );
  }

  const uniqueToolkits = [
    ...new Set(prepared.map((item) => item.tool.toolkit))
  ];
  try {
    const page = await session.toolkits({ toolkits: uniqueToolkits });
    for (const toolkit of uniqueToolkits) {
      const connected = page.items.some(
        (item) => item.slug === toolkit && item.connection?.isActive === true
      );
      if (!connected) {
        return fail(
          "not_connected",
          "An app in the plan is not connected to your account. Connect it in the Apps tab."
        );
      }
    }
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    return fail(
      "execution_failed",
      "Could not check the app connection. Nothing was run."
    );
  }

  const byId = new Map(prepared.map((item) => [item.action.id, item]));
  const outcomes = new Map<string, PlanActionOutcome>();
  const pending = new Set(prepared.map((item) => item.action.id));

  const setOutcome = (outcome: PlanActionOutcome) => {
    outcomes.set(outcome.id, outcome);
    pending.delete(outcome.id);
  };

  while (pending.size > 0) {
    // Skip actions whose dependency did not complete.
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const id of [...pending]) {
        const item = byId.get(id)!;
        const blocked = item.action.dependsOn.find((dep) => {
          const outcome = outcomes.get(dep);
          return outcome !== undefined && outcome.status !== "completed";
        });
        if (blocked) {
          setOutcome({
            id,
            toolSlug: item.tool.slug,
            toolkit: item.tool.toolkit,
            status: "skipped",
            error: "dependency_failed",
            message:
              "This step did not run because the step it depends on did not complete.",
            accountRef: item.account.accountRef
          });
          progressed = true;
        }
      }
    }
    if (pending.size === 0) break;

    const ready = [...pending]
      .map((id) => byId.get(id)!)
      .filter((item) =>
        item.action.dependsOn.every(
          (dep) => outcomes.get(dep)?.status === "completed"
        )
      );
    if (ready.length === 0) {
      // A cycle should already be rejected. Fail closed if one appears.
      for (const id of [...pending]) {
        const item = byId.get(id)!;
        setOutcome({
          id,
          toolSlug: item.tool.slug,
          toolkit: item.tool.toolkit,
          status: "skipped",
          error: "dependency_failed",
          message: "This step could not be ordered safely and did not run.",
          accountRef: item.account.accountRef
        });
      }
      break;
    }

    if (signal?.aborted) {
      for (const item of ready) {
        setOutcome({
          id: item.action.id,
          toolSlug: item.tool.slug,
          toolkit: item.tool.toolkit,
          status: "cancelled",
          error: "cancelled",
          message: "This task was cancelled. Nothing else will run.",
          accountRef: item.account.accountRef
        });
      }
      continue;
    }

    // Independent steps from the same discovery workflow run together.
    const groups = new Map<string, PreparedPlanAction[]>();
    for (const item of ready) {
      const group = groups.get(item.workflowSessionId) ?? [];
      group.push(item);
      groups.set(item.workflowSessionId, group);
    }

    for (const [workflowSessionId, group] of groups) {
      if (signal?.aborted) {
        for (const item of group) {
          setOutcome({
            id: item.action.id,
            toolSlug: item.tool.slug,
            toolkit: item.tool.toolkit,
            status: "cancelled",
            error: "cancelled",
            message: "This task was cancelled. Nothing else will run.",
            accountRef: item.account.accountRef
          });
        }
        continue;
      }
      const runnable: PreparedPlanAction[] = [];
      for (const item of group) {
        if (deps.limiter && !deps.limiter.tryTake()) {
          setOutcome({
            id: item.action.id,
            toolSlug: item.tool.slug,
            toolkit: item.tool.toolkit,
            status: "failed",
            error: "rate_limited",
            message:
              "Too many app actions were requested. Please wait a moment and try again.",
            accountRef: item.account.accountRef
          });
        } else {
          runnable.push(item);
        }
      }
      if (runnable.length === 0) continue;

      const markGroupFailed = (error: string, message: string) => {
        for (const item of runnable) {
          setOutcome({
            id: item.action.id,
            toolSlug: item.tool.slug,
            toolkit: item.tool.toolkit,
            status: "failed",
            error,
            message,
            accountRef: item.account.accountRef
          });
        }
      };

      try {
        const rows = runnable.map((item) => ({
          tool_slug: item.tool.slug,
          arguments: item.action.arguments,
          account: item.account.accountId
        }));
        const result = await session.executeMeta(
          "COMPOSIO_MULTI_EXECUTE_TOOL",
          {
            tools: rows,
            thought:
              "Execute the user-requested independent actions after Zorqen policy checks.",
            sync_response_to_workbench: false,
            current_step: "EXECUTING_ACTIONS",
            current_step_metric: `${runnable.length}/${prepared.length} actions`,
            session_id: workflowSessionId
          }
        );
        if (result?.resultType === "blocked") {
          markGroupFailed(
            result.blockReason?.type === "request_blocked"
              ? "not_allowed_action"
              : "execution_failed",
            result.blockReason?.type === "request_blocked"
              ? "The app blocked an action before it ran."
              : "The app blocked the result. Check the app before trying again."
          );
          continue;
        }
        if (result?.resultType !== "completed") {
          markGroupFailed(
            "execution_failed",
            "The app reported a failure. Check the app before trying again."
          );
          continue;
        }
        const extracted = extractBatchOutcome(result.data, runnable);
        extracted.forEach((outcome, index) => {
          const item = runnable[index]!;
          if (outcome.ok) {
            setOutcome({
              id: item.action.id,
              toolSlug: item.tool.slug,
              toolkit: item.tool.toolkit,
              status: "completed",
              data: projectActionResult(
                item.tool.toolkit,
                item.tool.slug,
                outcome.data
              ),
              accountRef: item.account.accountRef
            });
          } else {
            setOutcome({
              id: item.action.id,
              toolSlug: item.tool.slug,
              toolkit: item.tool.toolkit,
              status: "failed",
              error: "execution_failed",
              message:
                "The app did not confirm that this action completed. Check the app before trying again.",
              accountRef: item.account.accountRef
            });
          }
        });
      } catch (error) {
        const pending = inputRequiredState(error);
        if (pending) {
          if (runnable.length === 1) {
            const item = runnable[0]!;
            const continuation = await saveInputRequired(
              deps,
              session,
              workflowSessionId,
              item.tool,
              item.action.arguments,
              error,
              item.permission === "write" && options.approvedWrite === true,
              item.account
            );
            if (continuation) {
              setOutcome({
                id: item.action.id,
                toolSlug: item.tool.slug,
                toolkit: item.tool.toolkit,
                status: "input_required",
                error: "input_required",
                message:
                  "The app needs more information before this action can run. Nothing was executed.",
                continuationId: continuation.continuationId,
                inputRequests: continuation.inputRequests,
                accountRef: item.account.accountRef
              });
            } else {
              markGroupFailed(
                "input_required",
                "The app needs more information before this action can run. Nothing was executed."
              );
            }
          } else {
            markGroupFailed(
              "input_required",
              "An action needs more information before it can run. Ask the user to run that action separately so Zorqen can ask for their answer."
            );
          }
          continue;
        }
        if (error instanceof ComposioSetupError) {
          markGroupFailed(error.code, error.message);
          continue;
        }
        markGroupFailed(
          "execution_failed",
          "The app did not return a confirmed result. Check the app before trying again."
        );
      }
    }
  }

  for (const item of prepared) {
    if (outcomes.has(item.action.id)) continue;
    setOutcome({
      id: item.action.id,
      toolSlug: item.tool.slug,
      toolkit: item.tool.toolkit,
      status: signal?.aborted ? "cancelled" : "failed",
      error: signal?.aborted ? "cancelled" : "execution_failed",
      message: signal?.aborted
        ? "This task was cancelled. Nothing else will run."
        : "The app did not confirm that this action completed.",
      accountRef: item.account.accountRef
    });
  }

  const results = prepared.map(
    (item) =>
      outcomes.get(item.action.id) ?? {
        id: item.action.id,
        toolSlug: item.tool.slug,
        toolkit: item.tool.toolkit,
        status: "failed" as const,
        error: "execution_failed",
        message: "The app did not confirm that this action completed.",
        accountRef: item.account.accountRef
      }
  );
  const completed = results.filter(
    (item) => item.status === "completed"
  ).length;
  const anyInput = results.some((item) => item.status === "input_required");
  const anyFailed = results.some((item) => item.status === "failed");
  const anySkipped = results.some((item) => item.status === "skipped");
  const anyCancelled = results.some((item) => item.status === "cancelled");
  let status: SessionPlanResult["status"];
  if (completed === results.length) status = "completed";
  else if (completed > 0) status = "partially_completed";
  else if (anyInput) status = "input_required";
  else if (anyCancelled && !anyFailed && !anySkipped) status = "cancelled";
  else status = "failed";

  return { status, results };
}

/** One validated action contract stored privately for a scheduled workflow. */
export interface ScheduledActionRecord {
  id: string;
  toolSlug: string;
  toolkit: string;
  arguments: Record<string, unknown>;
  accountRef: string;
  dependsOn: string[];
  inputSchema: Record<string, unknown>;
  workflowSessionId: string;
}

/**
 * Validate a plan at scheduling time without running anything.
 *
 * The stored contract keeps the exact schema, workflow and account reference
 * so the scheduled run uses the shared execution engine. Writes require the
 * caller to pass server-verified approval; no provider execution happens
 * here.
 */
export async function validatePlanForSchedule(
  deps: SessionAdapterDeps,
  rawPlan: unknown,
  options: { approvedWrite?: boolean } = {}
): Promise<ScheduledActionRecord[]> {
  deps.registry.claim(deps.clerkUserId);
  composioUserId(deps.clerkUserId);
  const allowlist = allowlistFromEnv(deps.env);
  const actions = normalizeActionPlan(rawPlan);
  const records: ScheduledActionRecord[] = [];
  const anyWrite = actions.some((action) => {
    const tool = deps.registry.get(action.toolSlug);
    return (
      tool !== undefined &&
      allowlist.includes(tool.toolkit) &&
      discoveredToolMatchesToolkit(tool) &&
      executionPermissionFor(tool) === "write"
    );
  });
  if (anyWrite && options.approvedWrite !== true) {
    return fail(
      "approval_required",
      "This workflow includes a change outside Zorqen. It needs your approval before it can be scheduled. Nothing was scheduled."
    );
  }
  for (const action of actions) {
    const tool = deps.registry.get(action.toolSlug);
    if (!tool || !allowlist.includes(tool.toolkit)) {
      return fail(
        "invalid_tool",
        "An app action in the plan was not found in this user's recent search. Search again before scheduling it."
      );
    }
    if (!discoveredToolMatchesToolkit(tool)) {
      return fail(
        "not_allowed_action",
        "An action in the plan does not belong to its discovered app. Nothing was scheduled."
      );
    }
    const permission = executionPermissionFor(tool);
    if (permission === "blocked") {
      return fail(
        "not_allowed_action",
        "An action in the plan is not permitted to run. Nothing was scheduled."
      );
    }
    if (!tool.inputSchema) {
      return fail(
        "schema_unavailable",
        "An action's input schema is not available. Nothing was scheduled."
      );
    }
    try {
      validateExecutionArguments(tool.inputSchema, action.arguments, {
        ...DEFAULT_SESSION_ADAPTER_LIMITS,
        ...deps.limits
      });
    } catch (error) {
      if (error instanceof ExecutionSchemaError) {
        return fail(
          error.code,
          error.code === "schema_unavailable"
            ? "An action's input schema cannot be safely checked. Nothing was scheduled."
            : "An action's arguments do not match its app action. Nothing was scheduled."
        );
      }
      return fail(
        "invalid_arguments",
        "An action's arguments are not valid for its app action. Nothing was scheduled."
      );
    }
    const workflowSessionId =
      deps.registry.getWorkflowSessionIdForTool(tool.slug) ??
      deps.registry.getWorkflowSessionId();
    if (!workflowSessionId) {
      return fail(
        "schema_unavailable",
        "The app workflow expired. Search for the action again before scheduling it."
      );
    }
    let account: { accountRef: string; accountId: string };
    try {
      account = await resolveActiveAccount(
        deps.client,
        deps.clerkUserId,
        tool.toolkit,
        action.accountRef
      );
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      return fail(
        "execution_failed",
        "Could not check the app connection. Nothing was scheduled."
      );
    }
    records.push({
      id: action.id,
      toolSlug: tool.slug,
      toolkit: tool.toolkit,
      arguments: action.arguments,
      accountRef: account.accountRef,
      dependsOn: action.dependsOn,
      inputSchema: tool.inputSchema,
      workflowSessionId
    });
  }
  return records;
}
