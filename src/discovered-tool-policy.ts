// Generic risk classification and execution permission for discovered actions.
// Provider metadata is untrusted and ambiguous signals fail closed.
//
// Risk comes from the provider action slug only. Composio descriptions are
// written for an AI agent and regularly mention related actions, cautions and
// field names (for example "label filtering" on GMAIL_FETCH_EMAILS or
// "update-time" on GOOGLECALENDAR_EVENTS_LIST). Scanning that prose denied
// real read actions. The slug is the stable action identity, so only its
// words decide read/write/destructive. A description can never grant, widen
// or downgrade permission.
//
// The owner-controlled Composio toolkit allowlist is the app boundary. An
// unambiguous read-only action can run across any allowlisted toolkit. Writes
// still require an exact per-toolkit approval policy. Destructive, ambiguous,
// unlisted and unknown actions are blocked.
import type { DiscoveredTool } from "./discovery";
import {
  TOOL_POLICIES,
  type ToolkitPolicy,
  classifyTool,
  isApprovalGatedTool
} from "./tool-policy";

export type DiscoveredToolKind = "read" | "write" | "destructive";

/** What the server allows for one discovered action. */
export type ExecutionPermission = "read" | "approval_required" | "blocked";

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
  "write",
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
 * Explicit destructive slug words win; conflicting or missing slug words
 * deny. Description text is never read for risk, so it cannot deny a valid
 * read action or grant permission to an unknown one.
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
  if (slugWords.some((word) => DESTRUCTIVE_VERBS.has(word))) {
    return "destructive";
  }
  const write = slugWords.some((word) => WRITE_VERBS.has(word));
  const read = slugWords.some((word) => READ_VERBS.has(word));
  // A slug with both read and write words is ambiguous and fails closed.
  // An unknown slug fails closed even when its description sounds harmless.
  if (write && read) return null;
  if (write) return "write";
  if (read) return "read";
  return null;
}

/**
 * Decide whether one discovered action may run, and how.
 *
 * - Explicitly listed read actions on an enabled profile may run as reads.
 * - Only an exact write slug listed in that toolkit's `approvalRequired`
 *   policy may ask for approval and later consume it.
 * - Destructive actions, conflicting signals, unlisted read-looking actions,
 *   unlisted writes, ambiguous slugs and unknown actions are blocked.
 *
 * Descriptions are never read here either. Only the slug and the server
 * policy decide. A policy read that the slug classifier sees as a write is a
 * conflict and fails closed.
 */
export function executionPermissionFor(
  tool: Pick<DiscoveredTool, "slug" | "toolkit" | "description">,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): ExecutionPermission {
  const risk = classifyDiscoveredTool(tool);
  const explicit = classifyTool(tool.toolkit, tool.slug, policies);
  if (risk === "destructive" || explicit === "destructive") return "blocked";
  if (explicit === "read") return risk === "write" ? "blocked" : "read";
  // An explicitly classified write can never fall through to the generic
  // read path, even if its slug contains a read-looking word.
  // A write needs an exact approvalRequired policy entry for this toolkit.
  // An explicit write outside approvalRequired, an unlisted write slug and
  // every other case fail closed.
  if (
    risk !== "read" &&
    isApprovalGatedTool(tool.toolkit, tool.slug, policies)
  ) {
    return "approval_required";
  }
  return "blocked";
  // Connected apps share the same read-only path. The slug classifier must
  // identify an unambiguous read; toolkit ownership and the server allowlist
  // are checked again by runAppTool before a provider session is opened.
  if (risk === "read") return "read";
  // Unlisted writes, destructive, ambiguous and unknown actions fail closed.
  return "blocked";
}

/**
 * Recovery may search for an unambiguous read action. The toolkit must still
 * be owner-allowlisted, match the discovered slug prefix, and pass the full
 * policy gate after recovery. This is only a provider-call gate.
 */
export function isReadCandidateSlug(slug: unknown): boolean {
  return (
    typeof slug === "string" &&
    classifyDiscoveredTool({ slug, description: "" }) === "read"
  );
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
