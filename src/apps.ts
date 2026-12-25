// Apps API routes for Zorqen.
//
// Every route starts from one verified identity: the Clerk bearer token or the
// signed Zorqen session cookie. Nothing in the body, the query string or the
// path names a user. The Composio user ID is derived from that identity, and
// the toolkit allowlist is read from the Worker environment.
import { getSessionUserId, verifyClerkRequest } from "./auth";
import {
  APPS_CALLBACK_PATH,
  type AppSummary,
  type ComposioClient,
  ComposioSetupError,
  allowlistFromEnv,
  assertAllowedToolkit,
  completeAppAuth,
  createComposioClient,
  describeComposioError,
  disconnectApp,
  isVerifierConfigured,
  listAppsForUser,
  requireVerifierUrl,
  startAppConnection
} from "./composio";

export interface AppsDeps {
  /** Build the server-side Composio client. Replaced in tests. */
  createClient: (env: Env) => ComposioClient;
}

const defaultDeps: AppsDeps = { createClient: createComposioClient };

const CALLBACK_PATH = APPS_CALLBACK_PATH;

// ── Responses ─────────────────────────────────────────────────────────

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store"
    }
  });
}

/** A safe error body: a code and a plain message, never provider detail. */
function fail(error: unknown): Response {
  const { code, message } = describeComposioError(error);
  return json({ error: code, message }, statusFor(code));
}

function statusFor(code: string): number {
  switch (code) {
    case "not_configured":
    case "invalid_allowlist":
    case "verifier_not_configured":
      return 503;
    case "not_connected":
      return 404;
    case "already_connected":
      return 409;
    case "invalid_identity":
      return 401;
    case "unsupported_toolkit":
      return 400;
    default:
      return 502;
  }
}

/** Send the browser back to the Apps tab with a plain result code only. */
function backToApps(app: string, result: string): Response {
  const query = new URLSearchParams();
  query.set("tab", "apps");
  if (app) query.set("app", app.slice(0, 63));
  query.set("result", result);
  return new Response(null, {
    status: 303,
    headers: { location: `/?${query.toString()}`, "cache-control": "no-store" }
  });
}

// ── Authentication ────────────────────────────────────────────────────

/**
 * The only identity function for the Apps routes.
 *
 * It accepts a Clerk session token that `@clerk/backend` verifies, or the
 * signed Zorqen cookie that the Worker itself issued after that check. A
 * browser-supplied user ID is never read.
 */
async function authenticatedUserId(
  request: Request,
  env: Env
): Promise<string | null> {
  return (
    (await verifyClerkRequest(request, env)) ??
    (await getSessionUserId(request, env))
  );
}

function missingSecrets(env: Env): Response | null {
  if (!env.CLERK_SECRET_KEY || !env.CHAT_SESSION_SECRET) {
    return json(
      {
        error: "server_not_configured",
        message: "App connections are not set up on this server yet."
      },
      503
    );
  }
  return null;
}

// ── Routes ────────────────────────────────────────────────────────────

/** GET /api/apps: the enabled apps and this user's connection state. */
async function handleList(
  request: Request,
  env: Env,
  url: URL,
  deps: AppsDeps
): Promise<Response> {
  const userId = await authenticatedUserId(request, env);
  if (!userId) return json({ error: "unauthorized" }, 401);

  try {
    // Parse the allowlist before the client, so a bad configuration fails
    // closed even when the key exists.
    allowlistFromEnv(env);
    const client = deps.createClient(env);
    const apps: AppSummary[] = await listAppsForUser(client, userId, env);
    // Connecting needs the owner-configured verifier. Disconnecting stays
    // available, so a user can always remove an account.
    const connectEnabled = isVerifierConfigured(env, url.origin);
    return json({ apps, connectEnabled });
  } catch (error) {
    return fail(error);
  }
}

/** POST /api/apps/:slug/connect: start the provider's hosted sign-in. */
async function handleConnect(
  request: Request,
  env: Env,
  url: URL,
  slug: string,
  deps: AppsDeps
): Promise<Response> {
  const userId = await authenticatedUserId(request, env);
  if (!userId) return json({ error: "unauthorized" }, 401);

  try {
    assertAllowedToolkit(env, slug);
    // Verified completion is mandatory. The verifier URL is checked against
    // this Worker's own origin before any link is created.
    requireVerifierUrl(env, url.origin);
    const client = deps.createClient(env);
    const result = await startAppConnection(
      client,
      userId,
      slug,
      env,
      url.origin
    );
    return json(result);
  } catch (error) {
    return fail(error);
  }
}

/** POST or DELETE /api/apps/:slug/disconnect: revoke this user's account. */
async function handleDisconnect(
  request: Request,
  env: Env,
  slug: string,
  deps: AppsDeps
): Promise<Response> {
  const userId = await authenticatedUserId(request, env);
  if (!userId) return json({ error: "unauthorized" }, 401);

  try {
    assertAllowedToolkit(env, slug);
    const client = deps.createClient(env);
    const result = await disconnectApp(client, userId, slug, env);
    return json({ ok: true, slug: result.slug });
  } catch (error) {
    return fail(error);
  }
}

/**
 * GET /api/apps/callback: the provider's return trip.
 *
 * Identity comes from the verified session only. Completion is mandatory and
 * verified: it needs the one-time verifier URI and only succeeds when the
 * pending connection belongs to the signed-in user. The hosted direct return
 * is not accepted, so `status`, `user_id` and `connected_account_id` in the
 * query are ignored. The app state is then re-read for this user.
 */
async function handleCallback(
  request: Request,
  env: Env,
  url: URL,
  deps: AppsDeps
): Promise<Response> {
  const userId = await authenticatedUserId(request, env);
  if (!userId) return backToApps("", "signin");

  const sessionUri = url.searchParams.get("session_uri");
  let slug = "";
  let result = "error";

  try {
    requireVerifierUrl(env, url.origin);
    if (!sessionUri) {
      throw new ComposioSetupError(
        "callback_failed",
        "This sign-in link is not complete. Please start again from the Apps tab."
      );
    }

    const client = deps.createClient(env);
    const completed = await completeAppAuth(
      client,
      userId,
      sessionUri,
      env,
      url.origin
    );
    slug = completed.slug;

    const apps = await listAppsForUser(client, userId, env);
    const app = apps.find((item) => item.slug === slug);
    if (app?.state === "connected") result = "connected";
    else if (app?.state === "pending") result = "pending";
  } catch (error) {
    // Keep the reason on the server, and send a plain result code back.
    const code = describeComposioError(error).code;
    if (code === "unsupported_toolkit") result = "unsupported";
  }

  return backToApps(slug, result);
}

// ── Entry point ───────────────────────────────────────────────────────

/**
 * Route `/api/apps`, `/api/apps/<slug>/connect`,
 * `/api/apps/<slug>/disconnect` and `/api/apps/callback`.
 *
 * Returns `null` for any other path, so the Worker can keep routing.
 */
export async function handleAppsRequest(
  request: Request,
  env: Env,
  url: URL,
  deps: AppsDeps = defaultDeps
): Promise<Response | null> {
  const path = url.pathname;

  if (path === "/api/apps") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const missing = missingSecrets(env);
    if (missing) return missing;
    return handleList(request, env, url, deps);
  }

  if (path === CALLBACK_PATH) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const missing = missingSecrets(env);
    if (missing) return backToApps("", "error");
    return handleCallback(request, env, url, deps);
  }

  const parts = path.split("/").filter(Boolean);
  // ["api", "apps", slug, action]
  if (parts.length !== 4 || parts[0] !== "api" || parts[1] !== "apps") {
    return null;
  }
  let slug: string;
  try {
    slug = decodeURIComponent(parts[2] ?? "");
  } catch {
    // Malformed percent-encoding is a bad request, never a crash.
    return json({ error: "invalid_request" }, 400);
  }
  const action = parts[3];
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(slug)) return null;

  const missing = missingSecrets(env);
  if (missing) return missing;

  if (action === "connect") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return handleConnect(request, env, url, slug, deps);
  }
  if (action === "disconnect") {
    if (request.method !== "POST" && request.method !== "DELETE") {
      return methodNotAllowed("POST, DELETE");
    }
    return handleDisconnect(request, env, slug, deps);
  }

  return null;
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: "method_not_allowed" }), {
    status: 405,
    headers: { "content-type": "application/json", allow }
  });
}
