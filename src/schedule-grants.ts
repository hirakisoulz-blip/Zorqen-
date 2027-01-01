// Server-only signed grants for scheduled app workflows.
//
// A client can never create a grant. The conversation server tool validates a
// plan against its own discovery registry and then signs the exact request
// with the Worker secret. The account Agent verifies the signature, the user
// binding, the expiration, the request fingerprint and single-use nonce before
// it stores or schedules anything.
import type { ScheduledActionRecord } from "./execution-core/session-adapter";
import { isVerifiedClerkUserId } from "./auth";

export type ScheduleWhenInput =
  | { type: "scheduled"; date: string }
  | { type: "delayed"; delayInSeconds: number }
  | { type: "cron"; cron: string };

/** Default lifetime for one server-issued schedule grant. */
export const SCHEDULE_GRANT_TTL_MS = 5 * 60 * 1000;

/** The server-internal request the account Agent receives. */
export interface ScheduleGrantEnvelope {
  token: string;
  description: string;
  when: ScheduleWhenInput;
  actions: ScheduledActionRecord[];
  approvedWrite: boolean;
}

export interface VerifiedScheduleGrant {
  userId: string;
  fingerprint: string;
  approvedWrite: boolean;
  nonce: string;
  expiresAt: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/** Deterministic JSON for fingerprints and signatures. */
export function canonicalScheduleJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalScheduleJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalScheduleJson(record[key])}`
    )
    .join(",")}}`;
}

function normaliseWhen(when: ScheduleWhenInput): unknown {
  if (!when || typeof when !== "object") return when;
  if (when.type === "scheduled") {
    return {
      type: "scheduled",
      date: typeof when.date === "string" ? when.date.trim() : when.date
    };
  }
  if (when.type === "delayed") {
    return { type: "delayed", delayInSeconds: when.delayInSeconds };
  }
  if (when.type === "cron") {
    return {
      type: "cron",
      cron: typeof when.cron === "string" ? when.cron.trim() : when.cron
    };
  }
  return when;
}

function normaliseAction(action: ScheduledActionRecord): unknown {
  return {
    accountRef: action.accountRef,
    arguments: action.arguments,
    dependsOn: [...action.dependsOn].sort(),
    id: action.id,
    inputSchema: action.inputSchema,
    toolkit: action.toolkit,
    toolSlug: action.toolSlug,
    workflowSessionId: action.workflowSessionId
  };
}

/** Fingerprint of the exact workflow plan, accounts, schemas and dependencies. */
export function scheduleActionsFingerprint(
  actions: ScheduledActionRecord[]
): string {
  return canonicalScheduleJson(actions.map(normaliseAction));
}

/** Fingerprint of the full schedule request. */
export function scheduleRequestFingerprint(input: {
  description: string;
  when: ScheduleWhenInput;
  actions: ScheduledActionRecord[];
}): string {
  return canonicalScheduleJson({
    description:
      typeof input.description === "string"
        ? input.description.trim().slice(0, 500)
        : input.description,
    when: normaliseWhen(input.when),
    actions: input.actions.map(normaliseAction)
  });
}

/**
 * Create one server-issued, short-lived schedule grant.
 * The secret is the server-only Worker secret; callers never pass client data
 * as proof of authorization.
 */
export async function createScheduleGrant(
  secret: string,
  input: {
    userId: string;
    description: string;
    when: ScheduleWhenInput;
    actions: ScheduledActionRecord[];
    approvedWrite: boolean;
    now?: number;
    ttlMs?: number;
  }
): Promise<{
  token: string;
  nonce: string;
  expiresAt: number;
  fingerprint: string;
}> {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("Missing schedule signing secret");
  }
  const userId = input.userId;
  if (!isVerifiedClerkUserId(userId)) {
    throw new Error("Invalid schedule owner");
  }
  const now = input.now ?? Date.now();
  const expiresAt = now + (input.ttlMs ?? SCHEDULE_GRANT_TTL_MS);
  const nonce = crypto.randomUUID();
  const fingerprint = scheduleRequestFingerprint({
    description: input.description,
    when: input.when,
    actions: input.actions
  });
  const payload = toBase64Url(
    encoder.encode(
      JSON.stringify({
        v: 1,
        sub: userId,
        fp: fingerprint,
        approvedWrite: input.approvedWrite === true,
        nonce,
        exp: expiresAt
      })
    )
  );
  const key = await importKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload)
  );
  return {
    token: `${payload}.${toBase64Url(new Uint8Array(signature))}`,
    nonce,
    expiresAt,
    fingerprint
  };
}

/** Verify a server-issued schedule grant. Returns null for any invalid token. */
export async function verifyScheduleGrant(
  token: unknown,
  secret: string,
  expectedUserId: string,
  now = Date.now()
): Promise<VerifiedScheduleGrant | null> {
  if (
    typeof token !== "string" ||
    token.length > 8192 ||
    typeof secret !== "string" ||
    !secret ||
    !isVerifiedClerkUserId(expectedUserId)
  ) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts as [string, string];
  const signatureBytes = fromBase64Url(signature);
  if (!signatureBytes) return null;
  let valid = false;
  try {
    const key = await importKey(secret);
    valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBytes as unknown as BufferSource,
      encoder.encode(payload)
    );
  } catch {
    return null;
  }
  if (!valid) return null;
  const payloadBytes = fromBase64Url(payload);
  if (!payloadBytes) return null;
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(payloadBytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (
    data.v !== 1 ||
    data.sub !== expectedUserId ||
    typeof data.fp !== "string" ||
    !data.fp ||
    data.fp.length > 40000 ||
    typeof data.approvedWrite !== "boolean" ||
    typeof data.nonce !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(data.nonce) ||
    typeof data.exp !== "number" ||
    !Number.isFinite(data.exp) ||
    data.exp <= now
  ) {
    return null;
  }
  return {
    userId: expectedUserId,
    fingerprint: data.fp,
    approvedWrite: data.approvedWrite,
    nonce: data.nonce,
    expiresAt: data.exp
  };
}

/** Verify a grant against the exact request it claims to authorize. */
export async function verifyScheduleGrantForRequest(
  token: unknown,
  secret: string,
  expectedUserId: string,
  request: {
    description: string;
    when: ScheduleWhenInput;
    actions: ScheduledActionRecord[];
    approvedWrite: boolean;
  },
  now = Date.now()
): Promise<VerifiedScheduleGrant | null> {
  const grant = await verifyScheduleGrant(token, secret, expectedUserId, now);
  if (!grant) return null;
  if (grant.approvedWrite !== request.approvedWrite) return null;
  const fingerprint = scheduleRequestFingerprint({
    description: request.description,
    when: request.when,
    actions: request.actions
  });
  return fingerprint === grant.fingerprint ? grant : null;
}
