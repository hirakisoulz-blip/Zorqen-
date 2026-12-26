// Server-only, read-only tool discovery for Zorqen.
//
// Rules for this module:
// - Identity comes only from the verified Clerk user ID that the chat agent
//   derived from its own server-side name. Nothing here reads a body, a header
//   or a model argument as identity.
// - The toolkit allowlist is always read from the Worker environment.
// - The only provider call is `session.search()`. It is a read-only lookup.
//   There is no execute, no meta-tool call, no connection change, no proxy and
//   no sandbox in this module, so discovery can never run an app action.
// - Provider data is untrusted. Only a small set of named fields is copied,
//   each one is length limited, and descriptions are data for the model, not
//   instructions.
// - Discovered tools are remembered in a per-user registry. A later schema
//   request is answered from that registry only, so one user's discovery
//   results cannot be reused for another user.
import {
  type ComposioClient,
  type ComposioSession,
  ComposioSetupError,
  allowlistFromEnv,
  composioUserId,
  createUserSession
} from "./composio";

// ── Limits ────────────────────────────────────────────────────────────

/** A search query is one short natural-language request. */
export const MAX_QUERY_LENGTH = 200;
export const MAX_QUERY_WORDS = 40;

/** How many tools one search may remember and return. */
export const MAX_SEARCH_TOOLS = 10;

/** How many tool names one schema request may ask about. */
export const MAX_SCHEMA_REQUESTS = 10;

/** How many tools the per-user registry keeps. */
export const MAX_REGISTRY_ENTRIES = 200;

const MAX_DESCRIPTION_LENGTH = 300;
const MAX_GUIDANCE_LENGTH = 500;
const MAX_PITFALL_LENGTH = 200;
const MAX_PITFALLS = 4;
const MAX_GUIDANCE_STEPS = 5;
const MAX_SCHEMA_CHARACTERS = 4000;

/** Tool slugs look like `GMAIL_SEND_EMAIL`. Nothing else is accepted. */
const TOOL_SLUG_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

// ── Types ─────────────────────────────────────────────────────────────

/** One tool that this user discovered. Safe, provider-free fields only. */
export interface DiscoveredTool {
  slug: string;
  toolkit: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  executionGuidance?: string;
  knownPitfalls: string[];
  /** False when the provider returned only a schema reference. */
  schemaAvailable: boolean;
}

/** What one toolkit's connection state means for the model. */
export interface DiscoveredToolkit {
  slug: string;
  connected: boolean;
}

/** The safe result of one search. */
export interface DiscoverySearchResult {
  query: string;
  tools: DiscoveredTool[];
  toolkits: DiscoveredToolkit[];
  guidance: string[];
  /** True when the provider returned more tools than the limit allows. */
  truncated: boolean;
}

/** The safe result of one schema lookup. */
export interface DiscoverySchemaResult {
  schemas: DiscoveredTool[];
  /** Slugs that were never discovered for this user. */
  unknownSlugs: string[];
}

// ── Input validation ──────────────────────────────────────────────────

/**
 * Clean one search query, or refuse it.
 *
 * Whitespace is collapsed so a padded or multi-line query becomes one short
 * line. Length and word limits keep one request from becoming a large prompt.
 */
export function sanitizeQuery(value: unknown): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) {
    throw new ComposioSetupError(
      "invalid_query",
      "Please give a short description of what you want to find."
    );
  }
  if (text.length > MAX_QUERY_LENGTH) {
    throw new ComposioSetupError(
      "invalid_query",
      "That search is too long. Please use a shorter request."
    );
  }
  if (text.split(" ").length > MAX_QUERY_WORDS) {
    throw new ComposioSetupError(
      "invalid_query",
      "That search has too many words. Please use a shorter request."
    );
  }
  return text;
}

/**
 * Clean a list of tool identifiers, or refuse it.
 *
 * Only names that were discovered earlier can be read, but the format is
 * checked first so a bad value never reaches the registry or the model.
 */
export function sanitizeToolSlugs(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ComposioSetupError(
      "invalid_tool",
      "Please give at least one tool name from a search."
    );
  }
  if (value.length > MAX_SCHEMA_REQUESTS) {
    throw new ComposioSetupError(
      "invalid_tool",
      `Please ask about at most ${MAX_SCHEMA_REQUESTS} tools at a time.`
    );
  }
  const slugs: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !TOOL_SLUG_PATTERN.test(entry)) {
      throw new ComposioSetupError(
        "invalid_tool",
        "That tool name is not valid."
      );
    }
    if (!slugs.includes(entry)) slugs.push(entry);
  }
  return slugs;
}

/** True only for a value that sanitizeToolSlugs would keep. */
export function isSafeToolSlug(value: unknown): value is string {
  return typeof value === "string" && TOOL_SLUG_PATTERN.test(value);
}

// ── Safe field helpers ────────────────────────────────────────────────

function shortText(value: unknown, limit: number): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function shortGuidanceStep(value: unknown): string | null {
  const text = shortText(value, MAX_GUIDANCE_LENGTH);
  return text ? text : null;
}

/** Keep a schema only when it is an object and not too large. */
function boundedSchema(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  try {
    if (JSON.stringify(value).length > MAX_SCHEMA_CHARACTERS) return undefined;
  } catch {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// ── Per-user registry ─────────────────────────────────────────────────

/**
 * Remember what one verified user discovered.
 *
 * One ChatAgent instance belongs to one Clerk user, so one registry cannot
 * hold another user's tools. The owner check below is a second line of
 * defence: a function that is handed a different user ID fails closed.
 */
export class DiscoveryRegistry {
  readonly userId: string;
  private readonly entries = new Map<string, DiscoveredTool>();

  constructor(userId: string) {
    this.userId = userId;
  }

  /** Refuse any call that does not name this registry's owner. */
  claim(userId: string): void {
    if (userId !== this.userId) {
      throw new ComposioSetupError(
        "invalid_identity",
        "We could not confirm your account. Please sign in again."
      );
    }
  }

  remember(tools: DiscoveredTool[]): void {
    for (const tool of tools) {
      // Re-insert so the oldest entry is always first for eviction.
      this.entries.delete(tool.slug);
      this.entries.set(tool.slug, tool);
      if (this.entries.size > MAX_REGISTRY_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (typeof oldest === "string") this.entries.delete(oldest);
      }
    }
  }

  get(slug: string): DiscoveredTool | undefined {
    return this.entries.get(slug);
  }

  get size(): number {
    return this.entries.size;
  }
}

// ── Search ────────────────────────────────────────────────────────────

type SearchResponse = Awaited<ReturnType<ComposioSession["search"]>>;

/**
 * Copy the safe part of one provider search response.
 *
 * Every toolkit is checked against the server allowlist again, and every slug
 * must have a provider-declared toolkit that is allowlisted. Anything else is
 * dropped, so a provider or session change cannot widen the result.
 */
function mapSearchResponse(
  response: SearchResponse,
  toolkits: string[]
): {
  tools: DiscoveredTool[];
  statuses: DiscoveredToolkit[];
  guidance: string[];
  truncated: boolean;
} {
  const bySlug = new Map<string, DiscoveredTool>();
  const guidance: string[] = [];

  for (const result of response.results ?? []) {
    const resultToolkits = (result.toolkits ?? []).map((value) =>
      String(value).toLowerCase()
    );
    const step = shortGuidanceStep(result.executionGuidance);
    if (step && guidance.length < MAX_GUIDANCE_STEPS) guidance.push(step);

    for (const slug of [
      ...(result.primaryToolSlugs ?? []),
      ...(result.relatedToolSlugs ?? [])
    ]) {
      if (bySlug.size > MAX_SEARCH_TOOLS) break;
      if (!isSafeToolSlug(slug) || bySlug.has(slug)) continue;

      const entry = response.toolSchemas?.[slug];
      const toolkit = String(entry?.toolkit ?? resultToolkits[0] ?? "")
        .trim()
        .toLowerCase();
      if (!toolkits.includes(toolkit)) continue;

      const inputSchema = boundedSchema(entry?.inputSchema);
      const outputSchema = boundedSchema(entry?.outputSchema);

      bySlug.set(slug, {
        slug,
        toolkit,
        description: shortText(entry?.description, MAX_DESCRIPTION_LENGTH),
        ...(inputSchema ? { inputSchema } : {}),
        ...(outputSchema ? { outputSchema } : {}),
        ...(step ? { executionGuidance: step } : {}),
        knownPitfalls: (result.knownPitfalls ?? [])
          .slice(0, MAX_PITFALLS)
          .map((value) => shortText(value, MAX_PITFALL_LENGTH))
          .filter(Boolean),
        schemaAvailable: Boolean(inputSchema)
      });
      if (bySlug.size >= MAX_SEARCH_TOOLS) break;
    }
  }

  const statuses: DiscoveredToolkit[] = [];
  for (const status of response.toolkitConnectionStatuses ?? []) {
    const slug = String(status.toolkit ?? "")
      .trim()
      .toLowerCase();
    if (
      !toolkits.includes(slug) ||
      statuses.some((item) => item.slug === slug)
    ) {
      continue;
    }
    statuses.push({ slug, connected: status.hasActiveConnection === true });
  }

  return {
    tools: [...bySlug.values()],
    statuses,
    guidance,
    truncated: bySlug.size >= MAX_SEARCH_TOOLS
  };
}

/**
 * Search this user's permitted app tools by a natural-language request.
 *
 * The session is created with the server allowlist and the server-derived
 * user ID, so the provider cannot return another user's tools or a toolkit
 * outside the allowlist. Only `session.search()` is called.
 */
export async function searchAppTools(
  client: ComposioClient,
  clerkUserId: string,
  query: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  registry: DiscoveryRegistry
): Promise<DiscoverySearchResult> {
  registry.claim(clerkUserId);
  const toolkits = allowlistFromEnv(env);
  // Validate the identity before any request, so a bad ID fails closed.
  composioUserId(clerkUserId);
  const cleanQuery = sanitizeQuery(query);

  let response: SearchResponse;
  try {
    const { session } = await createUserSession(client, clerkUserId, env);
    response = await session.search({ query: cleanQuery, toolkits });
  } catch (error) {
    if (error instanceof ComposioSetupError) throw error;
    throw new ComposioSetupError(
      "discovery_failed",
      "Could not search your apps right now. Please try again later."
    );
  }

  const mapped = mapSearchResponse(response, toolkits);
  registry.remember(mapped.tools);

  return {
    query: cleanQuery,
    tools: mapped.tools.map(publicTool),
    toolkits: mapped.statuses,
    guidance: mapped.guidance,
    truncated: mapped.truncated
  };
}

/**
 * Read the schema of tools that this user discovered earlier.
 *
 * This is a pure registry read: no provider call, no execution and no
 * connection change. A slug from another user, another session or a toolkit
 * that the owner removed is reported as unknown, never returned.
 */
export function getAppToolSchemas(
  clerkUserId: string,
  slugs: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  registry: DiscoveryRegistry
): DiscoverySchemaResult {
  registry.claim(clerkUserId);
  const toolkits = allowlistFromEnv(env);
  const requested = sanitizeToolSlugs(slugs);

  const schemas: DiscoveredTool[] = [];
  const unknownSlugs: string[] = [];
  for (const slug of requested) {
    const entry = registry.get(slug);
    if (!entry || !toolkits.includes(entry.toolkit)) {
      unknownSlugs.push(slug);
      continue;
    }
    schemas.push(publicTool(entry));
  }
  return { schemas, unknownSlugs };
}

/** The exact fields that may reach the model. No provider IDs or secrets. */
function publicTool(tool: DiscoveredTool): DiscoveredTool {
  return {
    slug: tool.slug,
    toolkit: tool.toolkit,
    description: tool.description,
    ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.executionGuidance
      ? { executionGuidance: tool.executionGuidance }
      : {}),
    knownPitfalls: [...tool.knownPitfalls],
    schemaAvailable: tool.schemaAvailable
  };
}
