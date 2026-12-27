// Server-controlled tool policy for Zorqen execution (Stages 3C, 3E, 3F and 3G).
//
// One policy profile per app toolkit. The profile says which actions exist and
// how risky each one is. It is the only place that grants execution permission:
// discovery finds tools, but discovery never grants permission to run them.
//
// Rules for this module:
// - The table is a constant in code. It is not read from the environment, the
//   browser, the model or provider data.
// - Every action is classified as `read`, `write` or `destructive`. An action
//   that is not listed is unknown and is refused.
// - Only `read` actions can run in this stage. `write` and `destructive`
//   actions are listed so the policy is honest about risk, but they need a
//   separate approval design before they can be enabled.
// - Adding an app means adding a profile here and its tests. The execution
//   core does not change.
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
import { projectGoogleDriveResult } from "./drive-projection";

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
  /** Optional server-side projection of this app's provider results. */
  projectResult?: ResultProjector;
}

/**
 * Gmail: the first approved profile.
 *
 * The four read actions are the only Gmail actions that can run. Every other
 * listed action changes the mailbox, so it stays off until an approval design
 * exists.
 */
const GMAIL_POLICY: ToolkitPolicy = {
  toolkit: "gmail",
  executionEnabled: true,
  projectResult: projectGmailResult,
  tools: {
    // Read-only. Approved for Stage 3C.
    GMAIL_FETCH_EMAILS: "read",
    GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: "read",
    GMAIL_GET_PROFILE: "read",
    GMAIL_LIST_LABELS: "read",

    // Write-capable. Not enabled.
    GMAIL_SEND_EMAIL: "write",
    GMAIL_REPLY_TO_THREAD: "write",
    GMAIL_FORWARD_EMAIL: "write",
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
 * Google Calendar: the second approved profile (Stage 3E).
 *
 * Four read actions can run: list calendars, list events in one calendar, read
 * one event and read the connected account. Creating, editing, moving,
 * importing, sharing, clearing or deleting anything on a calendar stays off.
 * Other read-only Calendar actions (free/busy, settings, ACLs, colors) are
 * deliberately not listed, so they stay unknown and refused until a later
 * stage approves them with their own projector.
 */
const GOOGLECALENDAR_POLICY: ToolkitPolicy = {
  toolkit: "googlecalendar",
  executionEnabled: true,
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
 * GitHub: Stage 3F read-only profile.
 *
 * Only the exact repository, issue, pull-request, commit, branch and tree
 * reads below can execute. Unknown actions remain refused by default.
 */
const GITHUB_POLICY: ToolkitPolicy = {
  toolkit: "github",
  executionEnabled: true,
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

    // Known writes remain disabled. Unlisted actions are also refused.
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

/**
 * Google Drive: Stage 3G metadata-only reads.
 *
 * File and folder discovery plus file metadata are the only approved actions.
 * Document contents, downloads, exports, permissions, sharing and all writes
 * remain unavailable until a separate privacy and scope review.
 */
const GOOGLEDRIVE_POLICY: ToolkitPolicy = {
  toolkit: "googledrive",
  executionEnabled: true,
  projectResult: projectGoogleDriveResult,
  tools: {
    // Exact metadata reads approved for Stage 3G.
    GOOGLEDRIVE_FIND_FILE: "read",
    GOOGLEDRIVE_FIND_FOLDER: "read",
    GOOGLEDRIVE_GET_FILE_METADATA: "read",

    // Known write-capable actions remain disabled.
    GOOGLEDRIVE_ADD_FILE_SHARING_PREFERENCE: "write",
    GOOGLEDRIVE_ADD_PARENT: "write",
    GOOGLEDRIVE_ADD_PROPERTY: "write",
    GOOGLEDRIVE_BATCH_UPDATE_SPREADSHEET_VALUES: "write",
    GOOGLEDRIVE_CLEAR_SPREADSHEET_VALUES: "write",
    GOOGLEDRIVE_COPY_FILE: "write",
    GOOGLEDRIVE_COPY_FILE_ADVANCED: "write",
    GOOGLEDRIVE_CREATE_COMMENT: "write",
    GOOGLEDRIVE_CREATE_DRIVE: "write",
    GOOGLEDRIVE_CREATE_FILE: "write",
    GOOGLEDRIVE_CREATE_FILE_FROM_TEXT: "write",
    GOOGLEDRIVE_CREATE_FOLDER: "write",
    GOOGLEDRIVE_CREATE_PERMISSION: "write",
    GOOGLEDRIVE_CREATE_PERMISSIONS_BATCH: "write",
    GOOGLEDRIVE_CREATE_REPLY: "write",
    GOOGLEDRIVE_CREATE_SHORTCUT_TO_FILE: "write",
    GOOGLEDRIVE_CREATE_TEAM_DRIVE: "write",
    GOOGLEDRIVE_EDIT_FILE: "write",
    GOOGLEDRIVE_HIDE_DRIVE: "write",
    GOOGLEDRIVE_INSERT_CHILD: "write",
    GOOGLEDRIVE_MODIFY_FILE_LABELS: "write",
    GOOGLEDRIVE_MOVE_FILE: "write",
    GOOGLEDRIVE_PATCH_PERMISSION: "write",
    GOOGLEDRIVE_PATCH_PROPERTY: "write",
    GOOGLEDRIVE_RESUMABLE_UPLOAD: "write",
    GOOGLEDRIVE_UNHIDE_DRIVE: "write",
    GOOGLEDRIVE_UNTRASH_FILE: "write",
    GOOGLEDRIVE_UPDATE_COMMENT: "write",
    GOOGLEDRIVE_UPDATE_DRIVE: "write",
    GOOGLEDRIVE_UPDATE_FILE_METADATA_PATCH: "write",
    GOOGLEDRIVE_UPDATE_FILE_PROPERTY: "write",
    GOOGLEDRIVE_UPDATE_FILE_PUT: "write",
    GOOGLEDRIVE_UPDATE_FILE_REVISION_METADATA: "write",
    GOOGLEDRIVE_UPDATE_PERMISSION: "write",
    GOOGLEDRIVE_UPDATE_REPLY: "write",
    GOOGLEDRIVE_UPDATE_SPREADSHEET_VALUES: "write",
    GOOGLEDRIVE_UPDATE_TEAM_DRIVE: "write",
    GOOGLEDRIVE_UPLOAD_FILE: "write",
    GOOGLEDRIVE_UPLOAD_FROM_URL: "write",
    GOOGLEDRIVE_UPLOAD_UPDATE_FILE: "write",
    GOOGLEDRIVE_WATCH_CHANGES: "write",
    GOOGLEDRIVE_WATCH_FILE: "write",
    GOOGLEDRIVE_WRITE_SPREADSHEET_VALUES: "write",

    // Destructive actions remain disabled.
    GOOGLEDRIVE_DELETE_CHILD: "destructive",
    GOOGLEDRIVE_DELETE_COMMENT: "destructive",
    GOOGLEDRIVE_DELETE_DRIVE: "destructive",
    GOOGLEDRIVE_DELETE_FILE: "destructive",
    GOOGLEDRIVE_DELETE_FOLDER_OR_FILE_ACTION: "destructive",
    GOOGLEDRIVE_DELETE_PARENT: "destructive",
    GOOGLEDRIVE_DELETE_PERMISSION: "destructive",
    GOOGLEDRIVE_DELETE_PROPERTY: "destructive",
    GOOGLEDRIVE_DELETE_REPLY: "destructive",
    GOOGLEDRIVE_DELETE_REVISION: "destructive",
    GOOGLEDRIVE_DELETE_TEAM_DRIVE: "destructive",
    GOOGLEDRIVE_EMPTY_TRASH: "destructive",
    GOOGLEDRIVE_STOP_WATCH_CHANNEL: "destructive",
    GOOGLEDRIVE_TRASH_FILE: "destructive"
  }
};

/** Every profile the server knows. Add new apps here. */
export const TOOL_POLICIES: readonly ToolkitPolicy[] = [
  GMAIL_POLICY,
  GOOGLECALENDAR_POLICY,
  GITHUB_POLICY,
  GOOGLEDRIVE_POLICY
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
  if (!policy || typeof slug !== "string") return null;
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

/**
 * Project one provider result through its toolkit's server-side projector.
 *
 * A toolkit without a projector keeps the result unchanged, so the generic
 * bounds in `./execution` still protect it. The model never selects this.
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
 * True when any profile lists this exact slug as a read action.
 *
 * Recovery uses this before it searches, so a write or unknown slug never
 * causes a provider search. It grants nothing: the full policy gate still
 * runs after recovery.
 */
export function isReadActionAnywhere(
  slug: unknown,
  policies: readonly ToolkitPolicy[] = TOOL_POLICIES
): boolean {
  if (typeof slug !== "string") return false;
  return policies.some(
    (policy) =>
      Object.hasOwn(policy.tools, slug) && policy.tools[slug] === "read"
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
        executableToolSlugs(policy.toolkit, policies).length > 0
    )
    .map((policy) => policy.toolkit);
}
