// Generic risk classification for Composio-discovered actions.
// This classifies risk only; it never grants execution permission. Provider
// metadata is untrusted and ambiguous signals fail closed.
import type { DiscoveredTool } from "./discovery";

export type DiscoveredToolKind = "read" | "write" | "destructive";

const READ_VERBS = new Set([
  "get",
  "list",
  "fetch",
  "search",
  "find",
  "read",
  "retrieve",
  "lookup",
  "describe",
  "view",
  "show",
  "check",
  "inspect"
]);
const WRITE_VERBS = new Set([
  "create",
  "send",
  "reply",
  "forward",
  "post",
  "publish",
  "update",
  "edit",
  "modify",
  "patch",
  "add",
  "assign",
  "move",
  "rename",
  "mark",
  "label",
  "upload",
  "insert",
  "import",
  "share",
  "invite",
  "subscribe",
  "enable",
  "restore",
  "draft"
]);
const DESTRUCTIVE_VERBS = new Set([
  "delete",
  "remove",
  "destroy",
  "purge",
  "revoke",
  "terminate",
  "erase",
  "wipe",
  "clear",
  "drop",
  "cancel",
  "close",
  "archive",
  "merge",
  "shutdown",
  "deactivate",
  "disable",
  "ban",
  "suspend",
  "uninstall",
  "unlink",
  "disconnect",
  "reset"
]);

function words(value: string): string[] {
  return (
    value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").match(/[A-Za-z0-9]+/g) ?? []
  ).map((part) => part.toLowerCase());
}

/**
 * Classify one discovered action without a per-app action catalogue.
 * Explicit destructive signals win; conflicting or missing signals deny.
 * Description phrases are considered alongside the action slug, but never
 * override a destructive slug or make an otherwise ambiguous action safe.
 */
export function classifyDiscoveredTool(
  tool: Pick<DiscoveredTool, "slug" | "description">
): DiscoveredToolKind | null {
  if (
    !tool ||
    typeof tool.slug !== "string" ||
    typeof tool.description !== "string"
  ) {
    return null;
  }
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(tool.slug)) {
    return null;
  }
  const normalizedSlug = tool.slug.toUpperCase();
  // Meta-router and local tools are never app actions, even when their names
  // contain words such as SEARCH or READ.
  if (
    normalizedSlug.startsWith("COMPOSIO_") ||
    normalizedSlug.startsWith("LOCAL_")
  ) {
    return null;
  }
  const slugWords = words(tool.slug.replace(/[-_]+/g, " "));
  const descriptionWords = words(tool.description.slice(0, 2000));
  if (slugWords.some((word) => DESTRUCTIVE_VERBS.has(word))) {
    return "destructive";
  }
  const write = slugWords.some((word) => WRITE_VERBS.has(word));
  const read = slugWords.some((word) => READ_VERBS.has(word));
  // The slug is the primary action identity. Description may veto a read if it
  // clearly advertises a mutation, but cannot promote an unknown slug.
  const descriptionWrite = descriptionWords.some((word) =>
    WRITE_VERBS.has(word)
  );
  const descriptionDestructive = descriptionWords.some((word) =>
    DESTRUCTIVE_VERBS.has(word)
  );
  if (descriptionDestructive) return "destructive";
  if (write && read) return null;
  if (write || descriptionWrite) return write ? "write" : null;
  if (read && !descriptionWrite) return "read";
  return null;
}

/**
 * A slug-only hint used solely to decide whether a read-only recovery search
 * is safe.
 */
export function isReadCandidateSlug(slug: unknown): boolean {
  if (
    typeof slug !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(slug)
  ) {
    return false;
  }
  const normalized = slug.toUpperCase();
  // Meta-router and local tools are never app actions, even during recovery.
  if (normalized.startsWith("COMPOSIO_") || normalized.startsWith("LOCAL_")) {
    return false;
  }
  const parts = words(slug.replace(/[-_]+/g, " "));
  if (
    parts.some((word) => DESTRUCTIVE_VERBS.has(word) || WRITE_VERBS.has(word))
  )
    return false;
  return parts.some((word) => READ_VERBS.has(word));
}

/**
 * Verify the provider action slug belongs to the toolkit recorded by discovery.
 * Composio action slugs use the canonical toolkit slug as their prefix. This
 * prevents a corrupted registry entry from borrowing another app's action
 * name while allowing new toolkits without a hand-maintained policy profile.
 */
export function discoveredToolMatchesToolkit(
  tool: Pick<DiscoveredTool, "slug" | "toolkit">
): boolean {
  if (
    !tool ||
    typeof tool.slug !== "string" ||
    typeof tool.toolkit !== "string" ||
    !/^[a-z0-9_-]{1,80}$/i.test(tool.toolkit)
  ) {
    return false;
  }
  const prefix = tool.toolkit.replace(/[^a-z0-9]/gi, "").toUpperCase();
  return Boolean(prefix) && tool.slug.toUpperCase().startsWith(`${prefix}_`);
}
