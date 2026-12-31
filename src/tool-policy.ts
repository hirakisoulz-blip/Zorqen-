// Server-controlled app action policy for Zorqen execution.
//
// One policy profile per app toolkit. The profile says which read actions are
// explicitly approved, and which other actions are known writes or
// destructive actions. It grants read execution permission: discovery finds
// tools, but discovery never grants permission to run them.
//
// Rules for this module:
// - The table is a constant in code. It is not read from the environment, the
//   browser, the model or provider data.
// - Only an action listed here as `read` on an enabled profile may run as a
//   read. A read-looking slug that is not listed is not trusted.
// - Exact `directExecute` writes may run only after a clear user request.
//   Exact `approvalRequired` writes use the per-call signed approval flow.
//   Every other write, including unlisted write slugs, is refused.
// - Destructive actions have no enabled path. They stay blocked.
// - Unlisted, ambiguous or unknown actions are refused.
// - Adding a new app read means adding its exact slug here and its tests. The
//   execution core does not change.
// - The profile may name a result projector. Projection is the privacy
//   boundary for provider output, so it lives with the app policy and is
//   chosen by the server, never by the model.
// - The pure lookup functions accept a policy table, so tests can prove that a
//   new profile works without touching the engine. The live execution path
//   always uses the built-in table.
import {
  projectGmailResult,
  projectGoogleCalendarResult
} from "./result-projection";
import { projectGitHubResult } from "./github-projection";

/** How risky one app action is. */
export type ToolKind = "read" | "write" | "destructive";

/**
 * Turn one provider result into a small, safe object for the model.
 *
 * A projector must be pure and must not throw for a result it cannot read.
 */
export type ResultProjector = (toolSlug: string, data: unknown) => unknown;

/** One app toolkit's execution policy. */
export interface ToolkitPolicy {
  /** Composio toolkit slug, lowercase. */
  toolkit: string;
  /** True only when this profile may run actions in the current stage. */
  executionEnabled: boolean;
  /** Every known action and its risk. An unlisted action is refused. */
  tools: Record<string, ToolKind>;
  /** Exact low-risk writes that run immediately after a clear user request. */
  directExecute?: readonly string[];
  /** Exact write actions that may run only after user approval. */
  approvalRequired?: readonly string[];
  /** Optional server-side projection of this app's provider results. */
  projectResult?: ResultProjector;
}

/**
 * Gmail: the first approved profile.
 *
 * Five exact read actions run without approval. Creating a draft is a
 * low-impact, non-delivering write that runs directly after a clear request.
 * Sending an email still uses the per-call signed approval flow. Other
 * mailbox changes remain blocked.
 */
const GMAIL_POLICY: ToolkitPolicy = {
  toolkit: "gmail",
  executionEnabled: true,
  projectResult: projectGmailResult,
  directExecute: ["GMAIL_CREATE_EMAIL_DRAFT"],
  approvalRequired: ["GMAIL_SEND_EMAIL"],
  tools: {
    // Read-only. Explicitly approved.
    GMAIL_FETCH_EMAILS: "read",
    GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: "read",
    GMAIL_GET_PROFILE: "read",
    GMAIL_LIST_LABELS: "read",
    GMAIL_LIST_THREADS: "read",

    // Other write-capable actions remain disabled.
    GMAIL_SEND_EMAIL: "write",
    GMAIL_REPLY_TO_THREAD: "write",
    GMAIL_FORWARD_EMAIL: "write",
    // Sole low-risk direct write; it creates a draft but never sends it.
    GMAIL_CREATE_EMAIL_DRAFT: "write",
    GMAIL_SEND_DRAFT: "write",
    GMAIL_ADD_LABEL_TO_EMAIL: "write",
    GMAIL_CREATE_LABEL: "write",
    GMAIL_UPDATE_LABEL: "write",
    GMAIL_CREATE_FILTER: "write",
    GMAIL_UPDATE_SETTINGS: "write",

    // Destructive. Not enabled.
    GMAIL_DELETE_MESSAGE: "destructive",
    GMAIL_DELETE_THREAD: "destructive",
    GMAIL_BATCH_DELETE_MESSAGES: "destructive",
    GMAIL_DELETE_DRAFT: "destructive",
    GMAIL_DELETE_LABEL: "destructive",
    GMAIL_DELETE_FILTER: "destructive",
    GMAIL_MOVE_TO_TRASH: "destructive"
  }
};

/**
 * Google Calendar: the second approved profile.
 *
 * Four exact read actions can run without approval: list calendars, list
 * events in one calendar, read one event and read the connected account.
 * Creating one event is approval-gated. Editing, moving, importing, sharing,
 * clearing or deleting anything on a calendar remains blocked. Other
 * read-only Calendar actions (free/busy, settings, ACLs, colors) are not
 * listed, so they stay unknown and refused.
 */
const GOOGLECALENDAR_POLICY: ToolkitPolicy = {
  toolkit: "googlecalendar",
  executionEnabled: true,
  approvalRequired: ["GOOGLECALENDAR_CREATE_EVENT"],
  projectResult: projectGoogleCalendarResult,
  tools: {
    // Read-only. Approved for Stage 3E.
    GOOGLECALENDAR_LIST_CALENDARS: "read",
    GOOGLECALENDAR_EVENTS_LIST: "read",
    GOOGLECALENDAR_EVENTS_GET: "read",
    GOOGLECALENDAR_GET_CURRENT_USER: "read",

    // Write-capable. Not enabled.
    GOOGLECALENDAR_ACL_INSERT: "write",
    GOOGLECALENDAR_ACL_PATCH: "write",
    GOOGLECALENDAR_ACL_UPDATE: "write",
    GOOGLECALENDAR_ACL_WATCH: "write",
    GOOGLECALENDAR_BATCH_EVENTS: "write",
    GOOGLECALENDAR_CALENDARS_UPDATE: "write",
    GOOGLECALENDAR_CALENDAR_LIST_INSERT: "write",
    GOOGLECALENDAR_CALENDAR_LIST_PATCH: "write",
    GOOGLECALENDAR_CALENDAR_LIST_UPDATE: "write",
    GOOGLECALENDAR_CALENDAR_LIST_WATCH: "write",
    GOOGLECALENDAR_CREATE_CALENDAR: "write",
    GOOGLECALENDAR_CREATE_EVENT: "write",
    GOOGLECALENDAR_DUPLICATE_CALENDAR: "write",
    GOOGLECALENDAR_EVENTS_IMPORT: "write",
    GOOGLECALENDAR_EVENTS_MOVE: "write",
    GOOGLECALENDAR_EVENTS_WATCH: "write",
    GOOGLECALENDAR_PATCH_CALENDAR: "write",
    GOOGLECALENDAR_PATCH_EVENT: "write",
    GOOGLECALENDAR_QUICK_ADD: "write",
    GOOGLECALENDAR_SETTINGS_WATCH: "write",
    GOOGLECALENDAR_UPDATE_EVENT: "write",

    // Destructive. Not enabled.
    GOOGLECALENDAR_ACL_DELETE: "destructive",
    GOOGLECALENDAR_CALENDARS_DELETE: "destructive",
    GOOGLECALENDAR_CALENDAR_LIST_DELETE: "destructive",
    GOOGLECALENDAR_CHANNELS_STOP: "destructive",
    GOOGLECALENDAR_CLEAR_CALENDAR: "destructive",
    GOOGLECALENDAR_DELETE_EVENT: "destructive",
    GOOGLECALENDAR_REMOVE_ATTENDEE: "destructive"
  }
};

/**
 * GitHub: read-only profile.
 *
 * Only the exact repository, issue, pull-request, commit, branch and tree
 * reads below can execute without approval. Creating a pull request is the
 * sole approval-gated GitHub write. Other writes, destructive and unknown
 * actions remain refused.
 */
const GITHUB_POLICY: ToolkitPolicy = {
  toolkit: "github",
  executionEnabled: true,
  approvalRequired: ["GITHUB_CREATE_A_PULL_REQUEST"],
  projectResult: projectGitHubResult,
  tools: {
    GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER: "read",
    GITHUB_GET_A_REPOSITORY: "read",
    GITHUB_LIST_REPOSITORY_ISSUES: "read",
    GITHUB_GET_AN_ISSUE: "read",
    GITHUB_LIST_PULL_REQUESTS: "read",
    GITHUB_GET_A_PULL_REQUEST: "read",
    GITHUB_LIST_COMMITS: "read",
    GITHUB_GET_A_COMMIT: "read",
    GITHUB_LIST_BRANCHES: "read",
    GITHUB_GET_A_TREE: "read",

    // No GitHub write is in approvalRequired. Every write fails closed.
    GITHUB_CREATE_AN_ISSUE: "write",
    GITHUB_CREATE_A_PULL_REQUEST: "write",
    GITHUB_CREATE_AN_ISSUE_COMMENT: "write",
    GITHUB_ADD_A_REVIEW_TO_A_PULL_REQUEST: "write",
    GITHUB_COMMIT_MULTIPLE_FILES: "write",
    GITHUB_CREATE_A_BRANCH: "write",
    GITHUB_UPDATE_A_FILE: "write",
    GITHUB_UPDATE_AN_ISSUE: "write",
    GITHUB_UPDATE_A_PULL_REQUEST: "write",
    GITHUB_ADD_LABELS_TO_AN_ISSUE: "write",

    GITHUB_MERGE_A_PULL_REQUEST: "destructive",
    GITHUB_DELETE_A_BRANCH: "destructive",
    GITHUB_DELETE_A_FILE: "destructive",
    GITHUB_CLOSE_AN_ISSUE: "destructive",
    GITHUB_CLOSE_A_PULL_REQUEST: "destructive"
  }
};

/** Every profile the server knows. Add new apps here. */
export const TOOL_POLICIES: readonly ToolkitPolicy[] = [
  GMAIL_POLICY,
  GOOGLECALENDAR_POLICY,
  GITHUB_POLICY
];

/** Find one toolkit's profile, or null. */
export function policyForToolkit(
  toolkit: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): ToolkitPolicy | null {
  if (typeof toolkit !== "string" || !toolkit) return null;
  return policies.find((policy) => policy.toolkit === toolkit) ?? null;
}

/**
 * Classify one action under its toolkit's profile.
 *
 * The toolkit and the slug must both match the same profile. A Gmail action
 * named under another toolkit returns null, so a wrong toolkit can never lend
 * its policy to a tool.
 */
export function classifyTool(
  toolkit: string,
  slug: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): ToolKind | null {
  const policy = policyForToolkit(toolkit, policies);
  if (!policy || !policy.executionEnabled || typeof slug !== "string") {
    return null;
  }
  if (!Object.hasOwn(policy.tools, slug)) return null;
  return policy.tools[slug] ?? null;
}

/**
 * The exact action names a session may enable for one toolkit.
 *
 * Only read actions of an enabled profile are returned. An empty list means
 * the toolkit cannot run anything.
 */
export function executableToolSlugs(
  toolkit: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): string[] {
  const policy = policyForToolkit(toolkit, policies);
  if (!policy || !policy.executionEnabled) return [];
  return Object.entries(policy.tools)
    .filter(([, kind]) => kind === "read")
    .map(([slug]) => slug);
}

/** Exact write actions enabled by policy and gated by user approval. */
export function approvalRequiredToolSlugs(
  toolkit: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): string[] {
  const policy = policyForToolkit(toolkit, policies);
  if (!policy?.executionEnabled) return [];
  return (policy.approvalRequired ?? []).filter(
    (slug) => policy.tools[slug] === "write"
  );
}

/** Exact low-risk writes enabled for direct execution. */
export function directExecuteToolSlugs(
  toolkit: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): string[] {
  const policy = policyForToolkit(toolkit, policies);
  if (!policy?.executionEnabled) return [];
  return (policy.directExecute ?? []).filter(
    (slug) => policy.tools[slug] === "write"
  );
}

/** Check whether one exact write may run directly after a clear user request. */
export function isDirectExecutionTool(
  toolkit: string,
  slug: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): boolean {
  return directExecuteToolSlugs(toolkit, policies).includes(slug);
}

/** Check whether one exact action is enabled for approval-gated execution. */
export function isApprovalGatedTool(
  toolkit: string,
  slug: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): boolean {
  const policy = policyForToolkit(toolkit, policies);
  return Boolean(
    policy?.executionEnabled &&
    policy.tools[slug] === "write" &&
    policy.approvalRequired?.includes(slug)
  );
}

/**
 * Project one provider result through its toolkit's server-side projector.
 *
 * A toolkit without a projector returns its data unchanged here; execution
 * applies the shared generic sanitizer and bounds before returning it. The
 * model never selects this.
 */
export function projectToolResult(
  toolkit: string,
  slug: string,
  data: unknown,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): { data: unknown; projected: boolean } {
  const policy = policyForToolkit(toolkit, policies);
  if (!policy?.projectResult) return { data, projected: false };
  return { data: policy.projectResult(slug, data), projected: true };
}

/**
 * True when any enabled profile explicitly lists this exact slug as a read.
 *
 * Used before recovery, when the toolkit is not known yet. It grants nothing:
 * the full policy gate still runs after recovery.
 */
export function isReadActionAnywhere(
  slug: unknown,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): boolean {
  if (typeof slug !== "string") return false;
  return policies.some(
    (policy) =>
      policy.executionEnabled &&
      Object.hasOwn(policy.tools, slug) &&
      policy.tools[slug] === "read"
  );
}

/** True only for an action that the current stage may run. */
export function isExecutableTool(
  toolkit: string,
  slug: string,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): boolean {
  return executableToolSlugs(toolkit, policies).includes(slug);
}

/** Toolkits that have at least one runnable action right now. */
export function executableToolkits(
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): string[] {
  return policies
    .filter(
      (policy) =>
        policy.executionEnabled &&
        (executableToolSlugs(policy.toolkit, policies).length > 0 ||
          directExecuteToolSlugs(policy.toolkit, policies).length > 0 ||
          approvalRequiredToolSlugs(policy.toolkit, policies).length > 0)
    )
    .map((policy) => policy.toolkit);
}
