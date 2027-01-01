/**
 * Private durable state for resuming Composio session calls that request input.
 *
 * The opaque requestState and original arguments stay in the owning user's
 * Durable Object storage. Only a random continuation ID and sanitized
 * inputRequests are returned to the chat model.
 */
export interface ComposioInputContinuation {
  ownerUserId: string;
  sessionId: string;
  workflowSessionId: string;
  toolSlug: string;
  toolkit: string;
  arguments: Record<string, unknown>;
  requestState: unknown;
  inputRequests: Record<string, unknown>;
  expiresAt: number;
}

export interface ComposioContinuationStore {
  get(key: string): Promise<ComposioInputContinuation | undefined>;
  put(key: string, value: ComposioInputContinuation): Promise<void>;
  delete(key: string): Promise<void>;
  withLock?<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

export const COMPOSIO_CONTINUATION_TTL_MS = 10 * 60 * 1000;
export const MAX_CONTINUATION_RESPONSE_BYTES = 8000;

export function isPlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Keep only the fields needed to present Composio's elicitation request. */
export function publicInputRequests(
  value: unknown
): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;

  const result: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !isPlainRecord(raw)) {
      return null;
    }

    const request: Record<string, unknown> = {};
    for (const key of [
      "type",
      "mode",
      "message",
      "requestedSchema",
      "requested_schema"
    ]) {
      const field = raw[key];
      if (field !== undefined) request[key] = field;
    }

    if (
      typeof request.message !== "string" ||
      (!("requestedSchema" in request) && !("requested_schema" in request))
    ) {
      return null;
    }
    result[id] = request;
  }

  const encoded = JSON.stringify(result);
  if (!encoded || encoded.length > 12000) return null;
  return result;
}

/**
 * Responses are user-facing elicitation answers. Validate only their envelope
 * and size; preserve each answer unchanged for Composio (including decline or
 * cancel) rather than rewriting provider-defined content.
 */
export function validateInputResponses(
  requests: Record<string, unknown>,
  value: unknown
): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null;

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
    if (!isPlainRecord(answer)) return null;
    if (
      typeof answer.action !== "string" ||
      !["accept", "decline", "cancel"].includes(answer.action)
    ) {
      return null;
    }
    if (answer.action === "accept" && !isPlainRecord(answer.content)) {
      return null;
    }
  }

  try {
    const encoded = JSON.stringify(value);
    if (!encoded || encoded.length > MAX_CONTINUATION_RESPONSE_BYTES) {
      return null;
    }
  } catch {
    return null;
  }
  return value;
}
