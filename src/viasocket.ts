// Server-only viaSocket Apps API adapter for Zorqen.
//
// This module deliberately contains no Composio code and no app-specific
// execution branches. A verified Clerk user ID is the only identity input.
// Provider credentials and script IDs must remain server-side.
import { isVerifiedClerkUserId } from "./auth";

const API_ORIGIN = "https://flow-api.viasocket.com";
const ACTION_ORIGIN = "https://flow.sokt.io";
const encoder = new TextEncoder();

export type ViaSocketErrorCode =
  | "not_configured"
  | "invalid_identity"
  | "invalid_request"
  | "connection_not_owned"
  | "provider_unavailable"
  | "provider_rejected";

export class ViaSocketError extends Error {
  readonly code: ViaSocketErrorCode;

  constructor(code: ViaSocketErrorCode, message: string) {
    super(message);
    this.name = "ViaSocketError";
    this.code = code;
  }
}

export interface ViaSocketConfig {
  VIASOCKET_ORG_ID?: string;
  VIASOCKET_PROJECT_ID?: string;
  VIASOCKET_EMBED_SECRET?: string;
}

export interface ViaSocketConnection {
  id: string;
  service_id?: string;
  serviceId?: string;
  app?: string;
  [key: string]: unknown;
}

export interface ViaSocketConnectLink {
  url: string;
  expires_at?: string;
}

export type FetchLike = typeof fetch;

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\\+/g, "-")
    .replace(/\\//g, "_")
    .replace(/=+$/, "");
}

function configuredValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requireConfig(env: ViaSocketConfig): {
  orgId: string;
  projectId: string;
  secret: string;
} {
  if (
    !configuredValue(env.VIASOCKET_ORG_ID) ||
    !configuredValue(env.VIASOCKET_PROJECT_ID) ||
    !configuredValue(env.VIASOCKET_EMBED_SECRET)
  ) {
    throw new ViaSocketError(
      "not_configured",
      "App connections are not configured on this server yet."
    );
  }
  return {
    orgId: env.VIASOCKET_ORG_ID.trim(),
    projectId: env.VIASOCKET_PROJECT_ID.trim(),
    secret: env.VIASOCKET_EMBED_SECRET.trim()
  };
}

/** Sign the documented HS256 customer token using Worker-native Web Crypto. */
export async function signViaSocketToken(
  clerkUserId: string,
  env: ViaSocketConfig
): Promise<string> {
  if (!isVerifiedClerkUserId(clerkUserId)) {
    throw new ViaSocketError(
      "invalid_identity",
      "We could not confirm your account. Please sign in again."
    );
  }
  const config = requireConfig(env);
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64Url(
    encoder.encode(
      JSON.stringify({
        org_id: config.orgId,
        project_id: config.projectId,
        unique_identifier: clerkUserId
      })
    )
  );
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(config.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(signingInput)
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const root = asRecord(value);
  if (!root) return [];
  if (Array.isArray(root.data)) return root.data;
  const data = asRecord(root.data);
  if (data && Array.isArray(data.rows)) return data.rows;
  if (Array.isArray(root.rows)) return root.rows;
  if (Array.isArray(root.authentications)) return root.authentications;
  return [];
}

function safeProviderMessage(status: number): ViaSocketError {
  if (status >= 500 || status === 429) {
    return new ViaSocketError(
      "provider_unavailable",
      "The app connection service is temporarily unavailable. Please try again."
    );
  }
  return new ViaSocketError(
    "provider_rejected",
    "The app connection request could not be completed. Please try again."
  );
}

export class ViaSocketClient {
  readonly #env: ViaSocketConfig;
  readonly #fetch: FetchLike;

  constructor(env: ViaSocketConfig, fetcher: FetchLike = fetch) {
    this.#env = env;
    this.#fetch = fetcher;
  }

  async #api<T>(
    clerkUserId: string,
    path: string,
    init: RequestInit = {}
  ): Promise<T> {
    const token = await signViaSocketToken(clerkUserId, this.#env);
    let response: Response;
    try {
      const headers = new Headers(init.headers);
      headers.set("authorization", token);
      if (init.body && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      response = await this.#fetch(`${API_ORIGIN}${path}`, {
        ...init,
        headers
      });
    } catch {
      throw new ViaSocketError(
        "provider_unavailable",
        "The app connection service could not be reached. Please try again."
      );
    }
    if (!response.ok) throw safeProviderMessage(response.status);
    try {
      return (await response.json()) as T;
    } catch {
      throw new ViaSocketError(
        "provider_unavailable",
        "The app connection service returned an unreadable response. Please try again."
      );
    }
  }

  /** Create a short-lived connect URL. The caller must bind state to the user. */
  async createConnectLink(
    clerkUserId: string,
    appSlug: string,
    returnTo: string,
    state: string
  ): Promise<ViaSocketConnectLink> {
    if (
      !/^[a-z][a-z0-9_-]{0,62}$/.test(appSlug) ||
      !state ||
      state.length > 200
    ) {
      throw new ViaSocketError("invalid_request", "That app connection request is invalid.");
    }
    let callback: URL;
    try {
      callback = new URL(returnTo);
    } catch {
      throw new ViaSocketError("invalid_request", "That app connection request is invalid.");
    }
    if (callback.protocol !== "https:") {
      throw new ViaSocketError("invalid_request", "That app connection request is invalid.");
    }
    const result = await this.#api<unknown>(clerkUserId, "/embed/connect-link", {
      method: "POST",
      body: JSON.stringify({ app: appSlug, return_to: callback.toString(), state })
    });
    const root = asRecord(result);
    const data = asRecord(root?.data) ?? root;
    if (typeof data?.url !== "string") {
      throw new ViaSocketError(
        "provider_unavailable",
        "The app connection service did not return a sign-in link. Please try again."
      );
    }
    let target: URL;
    try {
      target = new URL(data.url);
    } catch {
      throw new ViaSocketError("provider_unavailable", "The sign-in link was invalid. Please try again.");
    }
    if (target.protocol !== "https:") {
      throw new ViaSocketError("provider_unavailable", "The sign-in link was invalid. Please try again.");
    }
    return {
      url: target.toString(),
      ...(typeof data.expires_at === "string" ? { expires_at: data.expires_at } : {})
    };
  }

  /** Return only connections scoped by the signed Clerk identity. */
  async listConnections(clerkUserId: string): Promise<ViaSocketConnection[]> {
    const result = await this.#api<unknown>(clerkUserId, "/embed/authentications");
    return extractArray(result).flatMap((item) => {
      const row = asRecord(item);
      if (!row) return [];
      const id = row.id ?? row.auth_id;
      if (typeof id !== "string" || !id) return [];
      return [{ ...row, id } as ViaSocketConnection];
    });
  }

  /** Never trust an auth_id returned by the browser until this check passes. */
  async assertOwnsConnection(
    clerkUserId: string,
    authId: string
  ): Promise<ViaSocketConnection> {
    if (typeof authId !== "string" || authId.length < 1 || authId.length > 256) {
      throw new ViaSocketError("connection_not_owned", "That app connection could not be verified.");
    }
    const connections = await this.listConnections(clerkUserId);
    const owned = connections.find((connection) => connection.id === authId);
    if (!owned) {
      throw new ViaSocketError("connection_not_owned", "That app connection could not be verified.");
    }
    return owned;
  }

  /** Fetch the live action catalogue for one app, scoped to this customer. */
  async listActions(clerkUserId: string, appSlug: string): Promise<unknown> {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(appSlug)) {
      throw new ViaSocketError("invalid_request", "That app is not available.");
    }
    return this.#api(clerkUserId, `/embed/services/${encodeURIComponent(appSlug)}/actions`);
  }

  /** Execute one version-pinned action. scriptId is a server-only credential. */
  async runAction(
    scriptId: string,
    action: string,
    version: string,
    inputData: Record<string, unknown>
  ): Promise<unknown> {
    if (
      typeof scriptId !== "string" || !scriptId || scriptId.length > 512 ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(action) ||
      !/^v[0-9]+$/.test(version) ||
      !asRecord(inputData)
    ) {
      throw new ViaSocketError("invalid_request", "That app action request is invalid.");
    }
    let response: Response;
    try {
      response = await this.#fetch(`${ACTION_ORIGIN}/func/${encodeURIComponent(scriptId)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, version, inputData })
      });
    } catch {
      throw new ViaSocketError("provider_unavailable", "The app action service could not be reached. Please try again.");
    }
    if (!response.ok) throw safeProviderMessage(response.status);
    let result: unknown;
    try {
      result = await response.json();
    } catch {
      throw new ViaSocketError("provider_unavailable", "The app action service returned an unreadable result.");
    }
    if (asRecord(result)?.success === false) {
      throw new ViaSocketError("provider_rejected", "The connected app could not complete that action.");
    }
    return result;
  }
}
