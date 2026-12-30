// Stage 0 spike only. Not imported by the app and not deployed.
// Checks that Composio loads on workerd, then (only when a key is present)
// measures one live session for a three-app allowlist.
//   /probe              -> tool router meta tools only (default session)
//   /probe?preload=all  -> direct app tools preloaded for the allowlist
import { Composio } from "@composio/core";
import { VercelProvider } from "@composio/vercel";

const ALLOWLIST = ["github", "gmail", "slack"] as const;
const PROBE_USER = "zorqen_stage0_probe";

interface SpikeEnv {
  COMPOSIO_API_KEY?: string;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Group tool definitions by the allowlist toolkit that owns each prefix. */
function perToolkit(tools: Record<string, unknown>) {
  const groups: Record<string, { count: number; bytes: number }> = {};
  for (const slug of ALLOWLIST) groups[slug.toUpperCase()] = { count: 0, bytes: 0 };

  for (const [name, definition] of Object.entries(tools)) {
    const owner = Object.keys(groups).find((prefix) =>
      name.startsWith(`${prefix}_`)
    );
    const key = owner ?? "OTHER";
    groups[key] ??= { count: 0, bytes: 0 };
    groups[key].count += 1;
    groups[key].bytes += bytes({ [name]: definition });
  }

  // Report bare toolkit slugs in the response.
  return Object.fromEntries(
    Object.entries(groups).map(([key, value]) => [key.toLowerCase(), value])
  );
}

export default {
  async fetch(request: Request, env: SpikeEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return json({
        ok: true,
        allowlist: ALLOWLIST,
        hasKey: Boolean(env.COMPOSIO_API_KEY)
      });
    }

    if (url.pathname !== "/probe") return json({ error: "not_found" }, 404);
    if (!env.COMPOSIO_API_KEY) {
      return json({ ok: false, error: "no_composio_key" }, 503);
    }

    const preloadAll = url.searchParams.get("preload") === "all";
    const started = Date.now();
    try {
      const composio = new Composio({
        apiKey: env.COMPOSIO_API_KEY,
        provider: new VercelProvider()
      });

      const sessionStart = Date.now();
      const session = await composio.create(PROBE_USER, {
        toolkits: [...ALLOWLIST],
        ...(preloadAll ? { preload: { tools: "all" as const } } : {})
      });
      const sessionMs = Date.now() - sessionStart;

      const toolkitsStart = Date.now();
      const toolkitPage = await session.toolkits({ limit: 50 });
      const toolkitsMs = Date.now() - toolkitsStart;

      const toolsStart = Date.now();
      const tools = (await session.tools()) as unknown as Record<
        string,
        unknown
      >;
      const toolsMs = Date.now() - toolsStart;

      const names = Object.keys(tools);

      return json({
        ok: true,
        mode: preloadAll ? "preload_all" : "router",
        allowlist: ALLOWLIST,
        engine: {
          runtime: typeof (globalThis as { WebSocketPair?: unknown })
            .WebSocketPair,
          node: typeof process !== "undefined" ? process.version : "n/a"
        },
        timingsMs: {
          session: sessionMs,
          toolkits: toolkitsMs,
          tools: toolsMs,
          total: Date.now() - started
        },
        toolkitPage: {
          count: toolkitPage.items.length,
          totalPages: toolkitPage.totalPages,
          items: toolkitPage.items.map((item) => ({
            slug: item.slug,
            name: item.name,
            hasLogo: Boolean(item.logo),
            isNoAuth: item.isNoAuth,
            isActive: item.connection?.isActive ?? false,
            status: item.connection?.connectedAccount?.status ?? null,
            hasAuthConfig: Boolean(item.connection?.authConfig?.id),
            isComposioManaged:
              item.connection?.authConfig?.isComposioManaged ?? null
          }))
        },
        tools: {
          count: names.length,
          names,
          jsonBytes: bytes(tools),
          perToolkit: perToolkit(tools)
        }
      });
    } catch (error) {
      return json(
        {
          ok: false,
          error: error instanceof Error ? error.name : "unknown",
          message:
            error instanceof Error ? error.message.slice(0, 300) : "unknown"
        },
        500
      );
    }
  }
};
