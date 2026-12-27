// Server-controlled tool policy for Zorqen execution (Stage 3C).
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
// - The pure lookup functions accept a policy table, so tests can prove that a
//   new profile works without touching the engine. The live execution path
//   always uses the built-in table.

/** How risky one app action is. */
export type ToolKind = "read" | "write" | "destructive";

/** One app toolkit's execution policy. */
export interface ToolkitPolicy {
  /** Composio toolkit slug, lowercase. */
  toolkit: string;
  /** True only when this profile may run actions in the current stage. */
  executionEnabled: boolean;
  /** Every known action and its risk. An unlisted action is refused. */
  tools: Record<string, ToolKind>;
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

/** Every profile the server knows. Add new apps here. */
export const TOOL_POLICIES: readonly ToolkitPolicy[] = [GMAIL_POLICY];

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
