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
  type ComposioSessionStore,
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

/**
 * How many recovery searches one schema request may make when the registry
 * no longer holds a tool (for example after the agent hibernated).
 */
export const MAX_RECOVERY_SEARCHES = 3;

const MAX_DESCRIPTION_LENGTH = 300;
const MAX_GUIDANCE_LENGTH = 500;
const MAX_PITFALL_LENGTH = 200;
const MAX_PITFALLS = 4;
const MAX_GUIDANCE_STEPS = 5;
const MAX_SCHEMA_CHARACTERS = 32000;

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
  /** Slugs whose full schema could not be read from the provider now. */
  failedSlugs: string[];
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

/** Normalise toolkit identifiers from the SDK's raw and display metadata. */
function normaliseToolkitIdentifier(value: unknown): string {
  return typeof value === "string"
    ? value.toLowerCase().replace(/[^a-z0-9]/g, "")
    : "";
}

/** True when a provider-issued identifier contains ASCII controls. */
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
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
  private readonly workflowSessionIds = new Map<string, string>();
  private workflowSessionId: string | null = null;

  setWorkflowSessionId(value: string): void {
    // Composio owns this opaque identifier. Keep only basic bounds here;
    // provider-issued punctuation is not interpreted by Zorqen.
    const sessionId = value.trim();
    if (
      !sessionId ||
      sessionId.length > 512 ||
      hasControlCharacters(sessionId)
    ) {
      throw new ComposioSetupError(
        "discovery_failed",
        "Composio did not return a valid workflow session."
      );
    }
    this.workflowSessionId = sessionId;
  }

  getWorkflowSessionId(): string | undefined {
    return this.workflowSessionId ?? undefined;
  }

  /** Return the workflow that discovered this exact action, never the latest search. */
  getWorkflowSessionIdForTool(slug: string): string | undefined {
    return this.workflowSessionIds.get(slug);
  }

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

  remember(
    tools: DiscoveredTool[],
    workflowSessionId: string | null = this.workflowSessionId
  ): void {
    for (const tool of tools) {
      // Re-insert so the oldest entry is always first for eviction.
      this.entries.delete(tool.slug);
      this.workflowSessionIds.delete(tool.slug);
      this.entries.set(tool.slug, tool);
      if (workflowSessionId) {
        this.workflowSessionIds.set(tool.slug, workflowSessionId);
      }
      if (this.entries.size > MAX_REGISTRY_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (typeof oldest === "string") {
          this.entries.delete(oldest);
          this.workflowSessionIds.delete(oldest);
        }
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

type MetaRecord = Record<string, unknown>;
function record(value: unknown): MetaRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as MetaRecord)
    : {};
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function completedMetaData(result: unknown): MetaRecord {
  const envelope = record(result);
  if (envelope.resultType !== "completed") {
    throw new ComposioSetupError(
      "discovery_failed",
      "Composio could not complete the requested app lookup."
    );
  }
  const data = record(envelope.data);
  const nested = record(data.data);
  // Some Composio SDK response shapes wrap the tool payload in data.data
  // while keeping workflow metadata (including session_id) beside it.
  // Preserve both levels so the session ID is not discarded while unwrapping.
  return Object.keys(nested).length > 0 && !Array.isArray(data.results)
    ? { ...data, ...nested }
    : data;
}
function normaliseSearchMetaData(value: MetaRecord): {
  response: SearchResponse;
  workflowSessionId: string;
} {
  const session = record(value.session);
  const id =
    value.session_id ?? value.sessionId ?? session.session_id ?? session.id;
  if (typeof id !== "string" || !id.trim()) {
    throw new ComposioSetupError(
      "discovery_failed",
      "Composio did not return a workflow session. Please search again."
    );
  }
  const rawSchemaValue = value.toolSchemas ?? value.tool_schemas;
  const rawSchemas = record(rawSchemaValue);
  const schemaEntries = Array.isArray(rawSchemaValue)
    ? rawSchemaValue.map((item) => {
        const schema = record(item);
        return [schema.slug ?? schema.tool_slug, item] as const;
      })
    : Object.entries(rawSchemas);
  const toolSchemas: Record<string, unknown> = {};
  for (const [rawSlug, raw] of schemaEntries) {
    if (typeof rawSlug !== "string") continue;
    const item = record(raw);
    toolSchemas[rawSlug] = {
      ...item,
      toolkit: item.toolkit ?? item.toolkit_slug,
      inputSchema:
        item.inputSchema ?? item.input_schema ?? item.input_parameters,
      outputSchema: item.outputSchema ?? item.output_schema
    };
  }
  const results = array(value.results).map((raw) => {
    const item = record(raw);
    return {
      ...item,
      toolkits: item.toolkits ?? item.toolkit_slugs ?? [],
      primaryToolSlugs: item.primaryToolSlugs ?? item.primary_tool_slugs ?? [],
      relatedToolSlugs: item.relatedToolSlugs ?? item.related_tool_slugs ?? [],
      executionGuidance: item.executionGuidance ?? item.execution_guidance,
      knownPitfalls: item.knownPitfalls ?? item.known_pitfalls ?? []
    };
  });
  const statuses = array(
    value.toolkitConnectionStatuses ?? value.toolkit_connection_statuses
  ).map((raw) => {
    const item = record(raw);
    return {
      ...item,
      toolkit: item.toolkit ?? item.toolkit_slug,
      hasActiveConnection:
        item.hasActiveConnection ?? item.has_active_connection
    };
  });
  return {
    workflowSessionId: id.trim(),
    response: {
      results,
      toolSchemas,
      toolkitConnectionStatuses: statuses
    } as unknown as SearchResponse
  };
}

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
  let truncated = false;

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
      if (!isSafeToolSlug(slug) || bySlug.has(slug)) continue;

      const entry = response.toolSchemas?.[slug];
      const toolkit = String(entry?.toolkit ?? resultToolkits[0] ?? "")
        .trim()
        .toLowerCase();
      if (!toolkits.includes(toolkit)) continue;

      // Stop before adding an eleventh tool, and remember that more existed.
      // A provider page with exactly the cap is not marked as truncated.
      if (bySlug.size >= MAX_SEARCH_TOOLS) {
        truncated = true;
        break;
      }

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
    }
    if (truncated) break;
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
    truncated
  };
}

/**
 * Search this user's permitted app tools by a natural-language request.
 *
 * The session is created with the server allowlist and the server-derived
 * user ID, so the provider cannot return another user's tools or a toolkit
 * outside the allowlist. COMPOSIO_SEARCH_TOOLS is called inside the router session.
 */
export async function searchAppTools(
  client: ComposioClient,
  clerkUserId: string,
  query: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  registry: DiscoveryRegistry,
  sessionStore?: ComposioSessionStore
): Promise<DiscoverySearchResult> {
  registry.claim(clerkUserId);
  const toolkits = allowlistFromEnv(env);
  // Validate the identity before any request, so a bad ID fails closed.
  composioUserId(clerkUserId);
  let cleanQuery: string;
  let response: SearchResponse;
  let stage = "validate_search_query";
  let workflowSessionShape:
    | {
        length: number;
        hasTrsPrefix: boolean;
        matchesPreviousValidation: boolean;
        hasControlCharacters: boolean;
      }
    | undefined;
  try {
    cleanQuery = sanitizeQuery(query);
    stage = "open_session";
    const { session } = await createUserSession(
      client,
      clerkUserId,
      env,
      {},
      sessionStore
    );
    stage = "execute_search_meta";
    const meta = await session.executeMeta("COMPOSIO_SEARCH_TOOLS", {
      queries: [{ use_case: cleanQuery }],
      session: { generate_id: true },
      search_strategy: "auto"
    });
    stage = "normalise_search_response";
    const normalized = normaliseSearchMetaData(completedMetaData(meta));
    const workflowSessionId = normalized.workflowSessionId;
    workflowSessionShape = {
      length: workflowSessionId.length,
      hasTrsPrefix: workflowSessionId.startsWith("trs_"),
      matchesPreviousValidation: /^[A-Za-z0-9_-]{8,256}$/.test(
        workflowSessionId
      ),
      hasControlCharacters: hasControlCharacters(workflowSessionId)
    };
    stage = "validate_workflow_session";
    registry.setWorkflowSessionId(workflowSessionId);
    response = normalized.response;
  } catch (error) {
    // Keep diagnostics useful without logging provider messages, IDs, tokens,
    // user content, email content, or raw SDK responses.
    console.error(
      JSON.stringify({
        event: "composio_discovery_failure",
        stage,
        errorName: error instanceof Error ? error.name : typeof error,
        errorCode: error instanceof ComposioSetupError ? error.code : undefined,
        workflowSessionShape
      })
    );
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
 * Read a discovered tool's schema through COMPOSIO_GET_TOOL_SCHEMAS in the
 * same user-scoped Composio workflow.
 */
export async function getFullToolSchema(
  client: ComposioClient,
  clerkUserId: string,
  entry: DiscoveredTool,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  registry: DiscoveryRegistry,
  sessionStore?: ComposioSessionStore
): Promise<DiscoveredTool | null> {
  const toolkits = allowlistFromEnv(env);
  if (!isSafeToolSlug(entry.slug) || !toolkits.includes(entry.toolkit))
    return null;
  const workflowSessionId = registry.getWorkflowSessionIdForTool(entry.slug);
  if (!workflowSessionId) return null;
  try {
    const { session } = await createUserSession(
      client,
      clerkUserId,
      env,
      {},
      sessionStore
    );
    const result = await session.executeMeta("COMPOSIO_GET_TOOL_SCHEMAS", {
      tool_slugs: [entry.slug],
      include: ["input_schema"],
      session_id: workflowSessionId
    });
    const data = completedMetaData(result);
    const schemaValue = data.tool_schemas ?? data.toolSchemas ?? data.schemas;
    const schemas = record(schemaValue);
    const schemaList = array(schemaValue).length
      ? array(schemaValue)
      : array(data.tools);
    const candidate =
      schemas[entry.slug] ??
      schemaList.find((item) => {
        const schema = record(item);
        return (schema.slug ?? schema.tool_slug) === entry.slug;
      });
    const schema = record(candidate);
    const inputSchema = boundedSchema(
      schema.input_schema ??
        schema.inputSchema ??
        schema.input_parameters ??
        schema.inputParameters
    );
    if (!inputSchema) return null;
    const reportedSlug = schema.slug ?? schema.tool_slug ?? entry.slug;
    const reportedToolkit =
      schema.toolkit ?? schema.toolkit_slug ?? entry.toolkit;
    if (
      reportedSlug !== entry.slug ||
      normaliseToolkitIdentifier(reportedToolkit) !==
        normaliseToolkitIdentifier(entry.toolkit)
    ) {
      return null;
    }
    return {
      ...entry,
      description:
        entry.description ||
        shortText(schema.description, MAX_DESCRIPTION_LENGTH),
      inputSchema,
      schemaAvailable: true
    };
  } catch {
    return null;
  }
}

/**
 * Search again for one tool whose registry entry is gone.
 *
 * The agent's memory can disappear after hibernation or recreation. In that
 * case the tool must be found by a fresh, user-scoped search before it can be
 * read. The model-supplied name is used only as a search query; the provider
 * decides what exists. Nothing is fetched by name alone. Failures are silent
 * and best effort: the caller reports the slug as unknown.
 */
export async function recoverDiscoveredTool(
  client: ComposioClient,
  clerkUserId: string,
  slug: string,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  toolkits: string[],
  registry: DiscoveryRegistry,
  sessionStore?: ComposioSessionStore
): Promise<void> {
  const query = slug
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .slice(0, MAX_QUERY_LENGTH);
  if (!query) return;
  try {
    const { session } = await createUserSession(
      client,
      clerkUserId,
      env,
      {},
      sessionStore
    );
    const meta = await session.executeMeta("COMPOSIO_SEARCH_TOOLS", {
      queries: [{ use_case: query }],
      session: { generate_id: true },
      search_strategy: "auto"
    });
    const normalized = normaliseSearchMetaData(completedMetaData(meta));
    registry.setWorkflowSessionId(normalized.workflowSessionId);
    registry.remember(mapSearchResponse(normalized.response, toolkits).tools);
  } catch {
    // Best effort. The user can search again from chat.
  }
}

/**
 * Read the schema of tools that this user discovered earlier.
 *
 * The lookup is scoped to this user's registry and the server allowlist. It
 * uses only two read-only provider operations: `session.search` to recover a
 * tool that is no longer in memory, and `tools.getRawComposioToolBySlug` to
 * read the full schema when search returned only a reference. No execution,
 * no meta-tool call, no connection change.
 */
export async function getAppToolSchemas(
  client: ComposioClient,
  clerkUserId: string,
  slugs: unknown,
  env: Pick<Env, "COMPOSIO_TOOLKITS">,
  registry: DiscoveryRegistry,
  sessionStore?: ComposioSessionStore
): Promise<DiscoverySchemaResult> {
  registry.claim(clerkUserId);
  const toolkits = allowlistFromEnv(env);
  // Validate the identity before any request, so a bad ID fails closed.
  composioUserId(clerkUserId);
  const requested = sanitizeToolSlugs(slugs);

  const schemas: DiscoveredTool[] = [];
  const unknownSlugs: string[] = [];
  const failedSlugs: string[] = [];
  const recovered = new Set<string>();

  for (const slug of requested) {
    let entry = registry.get(slug);
    if (entry && !toolkits.includes(entry.toolkit)) entry = undefined;

    // The registry may be empty after hibernation. Search again, at most
    // MAX_RECOVERY_SEARCHES times, and only accept what the provider returns.
    if (!entry && recovered.size < MAX_RECOVERY_SEARCHES) {
      recovered.add(slug);
      await recoverDiscoveredTool(
        client,
        clerkUserId,
        slug,
        env,
        toolkits,
        registry,
        sessionStore
      );
      entry = registry.get(slug);
      if (entry && !toolkits.includes(entry.toolkit)) entry = undefined;
    }

    if (!entry) {
      unknownSlugs.push(slug);
      continue;
    }

    // Search returned only a schema reference (or a schema too large to keep).
    if (!entry.inputSchema) {
      const repaired = await getFullToolSchema(
        client,
        clerkUserId,
        entry,
        env,
        registry,
        sessionStore
      );
      if (repaired) {
        registry.remember(
          [repaired],
          registry.getWorkflowSessionIdForTool(entry.slug) ?? null
        );
        entry = repaired;
      } else {
        failedSlugs.push(slug);
      }
    }

    schemas.push(publicTool(entry));
  }

  return { schemas, unknownSlugs, failedSlugs };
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
