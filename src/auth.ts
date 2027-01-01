import { verifyToken } from "@clerk/backend";

// ── Settings ──────────────────────────────────────────────────────────

export const SESSION_COOKIE = "zorqen_session";
export const SESSION_TTL_SECONDS = 60 * 60;

// ── Base64url helpers ─────────────────────────────────────────────────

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

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ── Signed chat session cookie ────────────────────────────────────────

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/** Build a signed token that holds the verified Clerk user ID. */
export async function createSessionToken(
  userId: string,
  secret: string
): Promise<string> {
  const payload = toBase64Url(
    encoder.encode(
      JSON.stringify({
        sub: userId,
        exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
      })
    )
  );
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload)
  );
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/** Return the user ID from a signed token, or null if the token is invalid. */
export async function readSessionToken(
  token: string,
  secret: string
): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  let valid = false;
  try {
    const key = await importHmacKey(secret);
    valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(signature) as unknown as BufferSource,
      encoder.encode(payload)
    );
  } catch {
    return null;
  }
  if (!valid) return null;

  try {
    const data = JSON.parse(decoder.decode(fromBase64Url(payload))) as {
      sub?: unknown;
      exp?: unknown;
    };
    if (typeof data.sub !== "string" || data.sub.length === 0) return null;
    if (typeof data.exp !== "number" || data.exp * 1000 <= Date.now()) {
      return null;
    }
    return data.sub;
  } catch {
    return null;
  }
}

// ── Clerk token verification ──────────────────────────────────────────

/**
 * Verify a Clerk session token from the `Authorization: Bearer` header.
 * Uses `verifyToken` from `@clerk/backend`, which runs on Workers and checks
 * the signature against the instance JWKS, the expiry, and the issuer.
 */
export async function verifyClerkRequest(
  request: Request,
  env: Env
): Promise<string | null> {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  if (!env.CLERK_SECRET_KEY || !env.CHAT_SESSION_SECRET) return null;

  const authorizedParties = (env.CLERK_AUTHORIZED_PARTIES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  try {
    const payload = await verifyToken(token, {
      secretKey: env.CLERK_SECRET_KEY,
      ...(authorizedParties.length > 0 ? { authorizedParties } : {})
    });
    return payload.sub ?? null;
  } catch {
    return null;
  }
}

// ── Cookies ───────────────────────────────────────────────────────────

export function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    if (trimmed.slice(0, index) === name) return trimmed.slice(index + 1);
  }
  return null;
}

export function sessionCookie(
  token: string,
  requestUrl: URL,
  maxAge: number
): string {
  const secure = requestUrl.protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** Read and verify the signed chat session cookie. */
export async function getSessionUserId(
  request: Request,
  env: Env
): Promise<string | null> {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  return readSessionToken(token, env.CHAT_SESSION_SECRET);
}

// ── Agent naming ──────────────────────────────────────────────────────

/** Prefix for every Zorqen chat agent name. */
export const AGENT_NAME_PREFIX = "clerk_";

/**
 * The canonical Clerk user ID rule for the whole Worker.
 *
 * Chat routing (`agentNameForUser`) and Composio (`composioUserId` in
 * `src/composio.ts`) both call `isVerifiedClerkUserId`, so the two layers
 * always accept exactly the same IDs.
 *
 * Clerk user IDs are `user_` plus a base62 suffix, and a hyphen is allowed by
 * the Composio rule that shipped in Stage 2. Letters, digits, `_` and `-` are
 * kept unchanged. Every other character is refused instead of replaced:
 * replacing a dot or another unusual character with `_` would make two
 * different users share one name, and therefore one chat history and one set
 * of Composio connections.
 */
const VERIFIED_CLERK_ID_PATTERN = /^[A-Za-z0-9_-]{1,191}$/;

/** True only for a user ID that can map to one, unambiguous agent name. */
export function isVerifiedClerkUserId(value: unknown): value is string {
  return typeof value === "string" && VERIFIED_CLERK_ID_PATTERN.test(value);
}

/**
 * One ChatAgent instance per verified Clerk user ID.
 *
 * The mapping is a prefix plus the ID, with no rewriting. For every accepted
 * ID it is one-to-one, so two users can never share an agent. An ID outside
 * the accepted set throws instead of being cleaned up, and the chat routes
 * turn that into an unauthorized response (fail closed).
 */
export function agentNameForUser(userId: string): string {
  if (!isVerifiedClerkUserId(userId)) {
    throw new Error("Invalid Clerk user ID.");
  }
  return `${AGENT_NAME_PREFIX}${userId}`;
}

/**
 * Recover the user ID from an agent name, or null.
 *
 * This is the inverse used by server-side app tools. It accepts only names
 * that the strict mapping above could have produced, and checks the round
 * trip again, so a renamed or handcrafted route never yields an identity.
 * Never read a user ID from a request body or a query string.
 */
export function clerkUserIdFromAgentName(agentName: string): string | null {
  if (typeof agentName !== "string") return null;
  if (!agentName.startsWith(AGENT_NAME_PREFIX)) return null;
  const userId = agentName.slice(AGENT_NAME_PREFIX.length);
  if (!isVerifiedClerkUserId(userId)) return null;
  if (agentNameForUser(userId) !== agentName) return null;
  return userId;
}
