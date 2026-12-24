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

/** One ChatAgent instance per verified Clerk user ID. */
export function agentNameForUser(userId: string): string {
  return `clerk_${userId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}
