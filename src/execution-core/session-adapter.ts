import {
  type ComposioClient,
  type ComposioSession,
  type ComposioSessionStore,
  ComposioSetupError,
  allowlistFromEnv,
  composioUserId,
  createUserSession,
  type SessionAccessOptions
} from "../composio";
import { type DiscoveredTool, type DiscoveryRegistry } from "../discovery";
import {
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
  workflowSessionId: string
): Record<string, unknown> {
  return {
    tools: [{ tool_slug: toolSlug, arguments: arguments_ }],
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

  const row =
    rows[0] && typeof rows[0] === "object" && !Array.isArray(rows[0])
      ? (rows[0] as Record<string, unknown>)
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

async function saveInputRequired(
  deps: SessionAdapterDeps,
  session: ComposioSession,
  workflowSessionId: string,
  tool: DiscoveredTool,
  arguments_: Record<string, unknown>,
  error: unknown,
  approvedWrite = false
): Promise<SessionInputRequiredResult | null> {
  const store = deps.continuationStore;
  const required = inputRequiredState(error);
  const requests = safeInputRequests(required?.inputRequests);
  if (!store || !required || !requests) return null;

  const continuationId = crypto.randomUUID();
  const record: SessionAdapterContinuation = {
    ownerUserId: deps.clerkUserId,
    sessionId: session.sessionId,
    workflowSessionId,
    toolSlug: tool.slug,
    toolkit: tool.toolkit,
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
      multiExecuteArguments(tool.slug, arguments_, workflowSessionId)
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
        approvedWrite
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
          record.workflowSessionId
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
          record.approvedWrite === true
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
