/**
 * Chat presentation helpers.
 *
 * The chat shows answers, not machinery. These pure functions turn internal
 * tool names, slugs, raw results and error codes into short, natural text.
 * They are the output boundary: nothing internal should reach a user bubble.
 */

/** Friendly display names. Keyed by the lower-case slug prefix. */
const APP_NAMES: Record<string, string> = {
  gmail: "Gmail",
  slack: "Slack",
  notion: "Notion",
  github: "GitHub",
  calendar: "Google Calendar",
  googledrive: "Google Drive",
  googlecalendar: "Google Calendar",
  google_drive: "Google Drive",
  linear: "Linear",
  jira: "Jira",
  hubspot: "HubSpot",
  salesforce: "Salesforce",
  dropbox: "Dropbox",
  outlook: "Outlook",
  discord: "Discord",
  twitter: "X",
  linkedin: "LinkedIn",
  sheets: "Google Sheets",
  excel: "Excel"
};

/** The app part of a tool slug, such as GMAIL in GMAIL_FETCH_EMAILS. */
export function appOfSlug(slug: unknown): string | null {
  if (typeof slug !== "string") return null;
  const match = /^([A-Za-z][A-Za-z0-9]*)_[A-Za-z0-9_]+$/.exec(slug.trim());
  if (!match) return null;
  return (match[1] ?? "").toLowerCase() || null;
}

/** A friendly app name, or null when the app is not known. */
export function appName(slug: unknown): string | null {
  const app = appOfSlug(slug);
  if (!app) return null;
  const known = APP_NAMES[app];
  if (known) return known;
  return app.charAt(0).toUpperCase() + app.slice(1);
}

/**
 * True only for a message part a user may see.
 *
 * Internal reasoning is kept for the model and never rendered, not even while
 * it streams. Tool parts are handled by their own components.
 */
export function isVisibleChatPart(type: string): boolean {
  return type !== "reasoning";
}

/** Read the tool slug from a tool input, when the model sent one. */
export function slugFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = (input as Record<string, unknown>).toolSlug;
  return typeof value === "string" ? value : null;
}

export type ActivityPhase = "running" | "done" | "failed";

/** What one action is doing, by the action part of its slug. */
const ACTION_PROGRESS: {
  match: RegExp;
  running: string;
  done: string;
  failed: string;
}[] = [
  {
    match: /(FETCH|SEARCH|LIST|GET|FIND|QUERY)[A-Z_]*(EMAILS|INBOX|MAILS)/i,
    running: "Checking your inbox…",
    done: "Checked your inbox",
    failed: "Could not check your inbox"
  },
  {
    match: /MESSAGE|THREAD|CONVERSATION|EMAIL/i,
    running: "Opening your email…",
    done: "Opened your email",
    failed: "Could not open your email"
  },
  {
    match: /LABEL|FOLDER/i,
    running: "Looking at your labels…",
    done: "Looked at your labels",
    failed: "Could not read your labels"
  },
  {
    match: /PROFILE|ACCOUNT|ME$/i,
    running: "Checking your account…",
    done: "Checked your account",
    failed: "Could not check your account"
  },
  {
    match: /CONTACT/i,
    running: "Looking through your contacts…",
    done: "Looked through your contacts",
    failed: "Could not read your contacts"
  },
  {
    match: /EVENT|CALENDAR|MEETING/i,
    running: "Checking your calendar…",
    done: "Checked your calendar",
    failed: "Could not check your calendar"
  },
  {
    match: /FILE|DRIVE|DOC|SHEET|ATTACHMENT/i,
    running: "Looking through your files…",
    done: "Looked through your files",
    failed: "Could not read your files"
  }
];

/**
 * What one Google Calendar action is doing, by its exact action part.
 *
 * Calendar wording is separate from the Gmail wording: an event is not an
 * email, and "opening an event" is not "opening your email".
 */
const CALENDAR_PROGRESS: {
  match: RegExp;
  running: string;
  done: string;
  failed: string;
}[] = [
  {
    match: /^GOOGLECALENDAR_EVENTS_GET$/i,
    running: "Opening that event…",
    done: "Opened that event",
    failed: "Could not open that event"
  },
  {
    match:
      /^GOOGLECALENDAR_(EVENTS_LIST|FIND_EVENT|EVENTS_LIST_ALL_CALENDARS|SYNC_EVENTS|FREE_BUSY_QUERY|FIND_FREE_SLOTS|EVENTS_INSTANCES)$/i,
    running: "Checking your calendar…",
    done: "Checked your calendar",
    failed: "Could not check your calendar"
  },
  {
    match:
      /^GOOGLECALENDAR_(LIST_CALENDARS|GET_CALENDAR|CALENDAR_LIST_GET|CALENDAR_LIST_LIST)$/i,
    running: "Looking at your calendars…",
    done: "Looked at your calendars",
    failed: "Could not read your calendars"
  },
  {
    match: /^GOOGLECALENDAR_(GET_CURRENT_USER|GET_CALENDAR_PROFILE)$/i,
    running: "Checking your account…",
    done: "Checked your account",
    failed: "Could not check your account"
  }
];

/** GitHub-specific progress wording; no provider action names reach the UI. */
const GITHUB_PROGRESS: {
  match: RegExp;
  running: string;
  done: string;
  failed: string;
}[] = [
  {
    match:
      /^GITHUB_(GET_AN_ISSUE|GET_A_PULL_REQUEST|GET_A_COMMIT|GET_A_REPOSITORY)$/i,
    running: "Opening that GitHub item…",
    done: "Opened that GitHub item",
    failed: "Could not open that GitHub item"
  },
  {
    match:
      /^GITHUB_(LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER|LIST_BRANCHES|GET_A_TREE)$/i,
    running: "Looking through your repositories…",
    done: "Looked through your repositories",
    failed: "Could not read your repositories"
  },
  {
    match: /^GITHUB_(LIST_REPOSITORY_ISSUES|LIST_PULL_REQUESTS|LIST_COMMITS)$/i,
    running: "Checking your GitHub activity…",
    done: "Checked your GitHub activity",
    failed: "Could not check your GitHub activity"
  }
];

/** Built-in tools, which have no app slug. */
const LOCAL_PROGRESS: Record<string, Record<ActivityPhase, string>> = {
  getWeather: {
    running: "Checking the weather…",
    done: "Checked the weather",
    failed: "Could not check the weather"
  },
  calculate: {
    running: "Working that out…",
    done: "Finished the calculation",
    failed: "Could not finish the calculation"
  },
  scheduleTask: {
    running: "Setting that up…",
    done: "Set that up",
    failed: "Could not set that up"
  },
  getScheduledTasks: {
    running: "Checking your reminders…",
    done: "Checked your reminders",
    failed: "Could not read your reminders"
  },
  cancelScheduledTask: {
    running: "Cancelling that reminder…",
    done: "Cancelled that reminder",
    failed: "Could not cancel that reminder"
  },
  getUserTimezone: {
    running: "Checking your local time…",
    done: "Checked your local time",
    failed: "Could not check your local time"
  }
};

/**
 * A short, natural progress line for one step.
 *
 * Discovery and schema lookup get the same neutral wording, so a user never
 * sees how many internal calls a task needs.
 */
export function progressMessage(
  tool: string,
  slug: unknown,
  phase: ActivityPhase
): string {
  if (tool === "searchAppTools" || tool === "getAppToolSchemas") {
    if (phase === "running") return "Finding the right way to help…";
    if (phase === "done") return "Found what I need";
    return "Could not look that up";
  }

  const local = LOCAL_PROGRESS[tool];
  if (local) return local[phase];

  const name = appName(slug);
  const cleanSlug = typeof slug === "string" ? slug : "";
  if (cleanSlug === "GMAIL_CREATE_EMAIL_DRAFT") {
    if (phase === "running") return "Saving your email draft…";
    if (phase === "done") return "Saved your email draft";
    return "Could not save your email draft";
  }
  if (name === "GitHub") {
    const github = GITHUB_PROGRESS.find((entry) => entry.match.test(cleanSlug));
    if (github) return github[phase];
  }
  if (name === "Google Calendar") {
    const calendar = CALENDAR_PROGRESS.find((entry) =>
      entry.match.test(cleanSlug)
    );
    if (calendar) return calendar[phase];
  }
  const action = ACTION_PROGRESS.find((entry) =>
    entry.match.test(cleanSlug.replace(/^[A-Za-z0-9]+_/, ""))
  );

  if (action) {
    if (name === "Gmail") return action[phase];
    if (phase === "running") return `Working in ${name ?? "your app"}…`;
    if (phase === "done") return `Finished in ${name ?? "your app"}`;
    return `Could not finish in ${name ?? "your app"}`;
  }

  if (phase === "running") {
    if (name) return `Working in ${name}…`;
    return "Working on that…";
  }
  if (phase === "done") {
    if (name) return `Finished in ${name}`;
    return "Finished that step";
  }
  return "That step did not finish";
}

/** A short, plain description of what needs approval, or null. */
export function approvalDetail(tool: string, input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  if (tool === "calculate") {
    const a = record.a;
    const b = record.b;
    const operator = record.operator;
    if (
      (typeof a === "number" || typeof a === "string") &&
      (typeof b === "number" || typeof b === "string") &&
      typeof operator === "string"
    ) {
      return `Calculate ${a} ${operator} ${b}`;
    }
    return null;
  }
  if (tool === "scheduleTask" || tool === "scheduleAppWorkflow") {
    const description = record.description;
    return typeof description === "string" && description.trim()
      ? `Schedule: ${clipPlain(description, 120)}`
      : "Schedule a reminder";
  }
  if (tool === "runAppActions") {
    const actions = Array.isArray(record.actions) ? record.actions : [];
    if (actions.length === 0) return "Run a plan of app actions";
    if (actions.length === 1) {
      const only =
        actions[0] && typeof actions[0] === "object"
          ? (actions[0] as Record<string, unknown>)
          : {};
      const slug = typeof only.toolSlug === "string" ? only.toolSlug : "";
      const detail = approvalDetail("runAppTool", only);
      if (detail) return detail;
      const app = appName(slug);
      return app ? `Change something in ${app}` : "Run one app action";
    }
    return `Run ${actions.length} app actions`;
  }
  if (tool === "runAppTool") {
    const slug = typeof record.toolSlug === "string" ? record.toolSlug : "";
    if (
      /(^|_)(FETCH|LIST|GET|SEARCH|FIND|READ|LOOKUP|DESCRIBE|VIEW|SHOW|CHECK|INSPECT)(_|$)/i.test(
        slug
      )
    ) {
      return null;
    }
    if (slug === "GMAIL_CREATE_EMAIL_DRAFT") return "Create a Gmail draft";
    if (slug === "GMAIL_SEND_EMAIL") return "Send an email";
    const args =
      record.arguments &&
      typeof record.arguments === "object" &&
      !Array.isArray(record.arguments)
        ? (record.arguments as Record<string, unknown>)
        : {};
    const target = [
      args.to,
      args.recipient_email,
      args.channel,
      args.owner && args.repo
        ? `${String(args.owner)}/${String(args.repo)}`
        : undefined,
      args.repository,
      args.title,
      args.summary,
      args.subject
    ].find((value) => typeof value === "string" && value.trim());
    const app = appName(slug);
    if (typeof target === "string") {
      return `In ${app ?? "your app"}: ${clipPlain(target, 140)}`;
    }
    return app ? `Change something in ${app}` : null;
  }
  return null;
}

/** Keep one short plain line, without tags. */
function clipPlain(value: string, limit: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit).trimEnd()}…` : clean;
}

/** A plain title for an approval or cancellation card. */
export function actionTitle(tool: string, slug: unknown): string {
  const name = appName(slug);
  const cleanSlug = typeof slug === "string" ? slug : "";
  const verb =
    /(SEND|CREATE|UPDATE|DELETE|REMOVE|ARCHIVE|MOVE|WRITE|REPLY|FORWARD|TRASH)/i.test(
      cleanSlug
    )
      ? "Change something"
      : "Read information";
  if (cleanSlug === "GMAIL_CREATE_EMAIL_DRAFT") {
    return "Create a draft in Gmail";
  }
  if (name) return `${verb} in ${name}`;
  if (tool === "runAppTool") return "Review this action";
  if (tool === "runAppActions") return "Review these actions";
  if (tool === "scheduleAppWorkflow") return "Review this scheduled action";
  return "Review this request";
}

/** Friendly, truthful wording for one error code. Never echoes the code. */
export function friendlyError(code: unknown): string {
  switch (code) {
    case "invalid_query":
      return "I couldn't prepare the app search. Please try asking for the app and information you want to find.";
    case "invalid_arguments":
      return "I found the app action, but its required details didn't match. I couldn't run it.";
    case "invalid_tool":
    case "schema_unavailable":
      return "I couldn't open that action right now. Please try again in a moment.";
    case "not_connected":
      return "That app is not connected to your account. Connect it in the Apps tab, then ask me again.";
    case "not_allowed_action":
      return "I'm not able to make that change. Only specifically approved actions are available.";
    case "approval_required":
      return "That change needs your approval before it can run. Nothing was run.";
    case "account_required":
      return "You have more than one connected account for that app. Tell me which account to use, then ask again.";
    case "invalid_account":
      return "That connected account is not available for that app. Choose one of your connected accounts and ask again.";
    case "cancelled":
      return "That task was cancelled. Nothing else will run.";
    case "rate_limited":
      return "That was a lot of requests at once. Please wait a minute, then ask me again.";
    case "discovery_failed":
      return "I couldn't search your connected apps right now. Please try again later.";
    case "not_configured":
    case "invalid_allowlist":
    case "unsupported_toolkit":
      return "Connected apps are not ready on this server yet.";
    case "invalid_identity":
      return "I could not confirm your account. Please sign in again.";
    default:
      return "That action did not finish. Please try again in a moment.";
  }
}

/** Read a safe failure from one tool result, or null when it succeeded. */
export function failureMessage(output: unknown): string | null {
  if (!output || typeof output !== "object" || Array.isArray(output))
    return null;
  const record = output as Record<string, unknown>;
  if (typeof record.error !== "string" || !record.error) return null;
  // Tool messages may contain provider diagnostics or internal validation
  // details. Never display them directly; map only the stable error code to
  // neutral, user-facing wording.
  return friendlyError(record.error);
}

/** List keys used by GitHub and other connected apps, with both word forms. */
const LIST_WORDS: Record<string, { one: string; many: string }> = {
  repositories: { one: "repository", many: "repositories" },
  items: { one: "item", many: "items" },
  branches: { one: "branch", many: "branches" },
  commits: { one: "commit", many: "commits" },
  pullRequests: { one: "pull request", many: "pull requests" },
  pull_requests: { one: "pull request", many: "pull requests" },
  issues: { one: "issue", many: "issues" },
  entries: { one: "entry", many: "entries" }
};

/** A plain record, or null for anything else. */
function plainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** One short quoted piece of provider text, safe to place in a sentence. */
function quotedText(value: unknown, limit = 80): string {
  if (typeof value !== "string") return "";
  const clean = clipPlain(value, limit);
  return clean && clean !== "…" ? clean : "";
}

/** "issue #16"-style label, or "" when there is no usable number. */
function numbered(kind: string, value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "";
  }
  return `${kind} #${Math.trunc(value)}`;
}

/**
 * A short answer for one GitHub object (repository, issue, pull request or
 * commit). Returns null when the record holds none of those keys.
 */
function singleGitHubItem(record: Record<string, unknown>): string | null {
  if (Object.hasOwn(record, "repository")) {
    const repository = plainRecord(record.repository);
    if (!repository) return "I couldn't find that repository.";
    const name =
      quotedText(repository.fullName) ||
      quotedText(repository.name) ||
      quotedText(repository.full_name);
    return name
      ? `I found the repository “${name}”.`
      : "I found that repository.";
  }
  if (Object.hasOwn(record, "issue")) {
    const issue = plainRecord(record.issue);
    if (!issue) return "I couldn't find that issue.";
    const label = numbered("issue", issue.number);
    const title = quotedText(issue.title);
    if (label && title) return `I found ${label} “${title}”.`;
    if (label) return `I found ${label}.`;
    if (title) return `I found the issue “${title}”.`;
    return "I found that issue.";
  }
  if (Object.hasOwn(record, "pullRequest")) {
    const pullRequest = plainRecord(record.pullRequest);
    if (!pullRequest) return "I couldn't find that pull request.";
    const label = numbered("pull request", pullRequest.number);
    const title = quotedText(pullRequest.title);
    if (label && title) return `I found ${label} “${title}”.`;
    if (label) return `I found ${label}.`;
    if (title) return `I found the pull request “${title}”.`;
    return "I found that pull request.";
  }
  if (Object.hasOwn(record, "commit")) {
    const commit = plainRecord(record.commit);
    if (!commit) return "I couldn't find that commit.";
    const message =
      typeof commit.message === "string"
        ? quotedText(commit.message.split(/\r?\n/)[0])
        : "";
    if (message) return `I found the commit “${message}”.`;
    const sha = typeof commit.sha === "string" ? commit.sha.trim() : "";
    if (/^[0-9a-f]{7,64}$/i.test(sha))
      return `I found commit ${sha.slice(0, 7)}.`;
    return "I found that commit.";
  }
  return null;
}

/**
 * A truthful short answer for one finished result.
 *
 * Used only when the model wrote no text of its own. It never invents data
 * that the result does not hold.
 */
export function answerFallback(output: unknown): string {
  const failure = failureMessage(output);
  if (failure) return failure;
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return "The action completed, but no readable result was returned.";
  }

  // App execution wraps provider data with metadata. Unwrap known envelopes
  // before formatting so every connected app can reach its actual result.
  let record = output as Record<string, unknown>;
  for (let depth = 0; depth < 4; depth++) {
    let nested: unknown = record.data;
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
      nested = record.result;
    }
    if (!nested || typeof nested !== "object" || Array.isArray(nested)) {
      break;
    }
    const nestedRecord = nested as Record<string, unknown>;
    const nestedFailure = failureMessage(nestedRecord);
    if (nestedFailure) return nestedFailure;
    record = nestedRecord;
  }

  if (record.draftCreated === true) {
    return "Your email draft was saved in Gmail.";
  }
  if (record.draftCreated === false) {
    return "I couldn't confirm that your email draft was saved.";
  }
  if (Array.isArray(record.messages)) {
    const count = record.messages.length;
    if (count === 0) return "I couldn't find any emails that match.";
    if (count === 1) return "I found one matching email.";
    return `I found ${count} matching emails.`;
  }
  if (Array.isArray(record.events)) {
    const count = record.events.length;
    if (count === 0) return "I couldn't find any events that match.";
    if (count === 1) return "I found one matching event.";
    return `I found ${count} matching events.`;
  }
  if (Object.hasOwn(record, "event")) {
    const event = record.event;
    if (event === null || event === undefined) {
      return "I couldn't find that event.";
    }
    if (typeof event === "object" && !Array.isArray(event)) {
      const title = (event as Record<string, unknown>).title;
      if (typeof title === "string" && title) {
        return `I found the event “${title}”.`;
      }
    }
    return "I found that event.";
  }
  if (Array.isArray(record.calendars)) {
    const count = record.calendars.length;
    if (count === 0) return "I couldn't find any calendars.";
    if (count === 1) return "I found one calendar.";
    return `I found ${count} calendars.`;
  }
  if (
    typeof record.displayName === "string" &&
    typeof record.timeZone === "string"
  ) {
    return "I checked your calendar account.";
  }
  const single =
    record.message && typeof record.message === "object"
      ? (record.message as Record<string, unknown>)
      : record;
  const subject = single.subject;
  if (typeof subject === "string" && subject) {
    return `I found the email “${subject}”.`;
  }
  if (record.message && typeof record.message === "object") {
    return "I found that email.";
  }
  if (typeof record.body === "string" && record.body)
    return "I read that email.";
  if (typeof record.emailAddress === "string" && record.emailAddress) {
    return "I checked your account.";
  }
  if (Array.isArray(record.labels)) return "I found your labels.";

  // Common list response shapes used by GitHub and other connected apps.
  // One result is written in the singular ("1 item", never "1 items").
  for (const [key, words] of Object.entries(LIST_WORDS)) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    const count = list.length;
    if (count === 0) return `I couldn't find any ${words.many}.`;
    if (count === 1) return `I found 1 ${words.one}.`;
    return `I found ${count} ${words.many}.`;
  }

  // One GitHub item: name what was found, or say plainly it was missing.
  const githubItem = singleGitHubItem(record);
  if (githubItem) return githubItem;

  // Do not report success when the result shape is unknown or empty.
  const keys = Object.keys(record).filter(
    (key) =>
      ![
        "note",
        "untrustedData",
        "toolSlug",
        "toolkit",
        "truncated",
        "projected"
      ].includes(key)
  );
  return keys.length > 0
    ? "The action completed, but I couldn't format its result yet. Ask me for a specific field or list."
    : "The action completed, but no readable result was returned.";
}

/** Internal names, slugs and codes that must never reach a user bubble. */
const INTERNAL_TOOL_NAMES =
  /\b(?:runAppTool|runAppActions|resumeAppTool|scheduleAppWorkflow|searchAppTools|getAppToolSchemas|listAppAccounts)\b/gi;

// A slug is an app prefix or an action verb, then more capitals. This pattern
// leaves normal identifiers such as ISO_8601, PR_12 or MY_CONSTANT_VALUE
// alone. A generic uppercase word is not a slug.
const SLUG_APP =
  "GMAIL|SLACK|NOTION|GITHUB|GOOGLEDRIVE|GOOGLE_DRIVE|GOOGLECALENDAR|GOOGLE_CALENDAR|GOOGLESHEETS|GOOGLE_SHEETS|LINEAR|JIRA|HUBSPOT|SALESFORCE|DROPBOX|OUTLOOK|DISCORD|TWITTER|LINKEDIN|SHEETS|EXCEL";
const SLUG_VERB =
  "FETCH|SEARCH|LIST|GET|SEND|CREATE|UPDATE|DELETE|ARCHIVE|MOVE|REPLY|FORWARD|READ|QUERY|REMOVE|TRASH";
const TOOL_SLUG = new RegExp(
  `\\b(?:(?:${SLUG_APP})_[A-Z0-9_]{2,}|(?:${SLUG_VERB})_[A-Z0-9_]{2,})\\b`,
  "g"
);
// Error codes only. A plain English word such as "toolkit" is not a code.
const ERROR_CODES =
  /\b(?:invalid_arguments|invalid_tool|schema_unavailable|not_connected|not_allowed_action|approval_required|account_required|invalid_account|cancelled|rate_limited|discovery_failed|execution_failed|unsupported_toolkit|invalid_allowlist|invalid_identity|not_configured|untrustedData|schemaAvailable|toolSlug|inputSchema|accountRef)\b/g;

const INTERNAL_MARKERS =
  /toolSlug|inputSchema|schemaAvailable|untrustedData|accountRef|"toolkit"|"arguments"|"hint"|"error":/;

/** True when a string still holds internal execution detail. */
export function hasInternalDetail(text: string): boolean {
  // Fresh patterns, because a global pattern keeps state between calls.
  return (
    /\b(?:runAppTool|runAppActions|resumeAppTool|scheduleAppWorkflow|searchAppTools|getAppToolSchemas|listAppAccounts)\b/i.test(
      text
    ) ||
    new RegExp(TOOL_SLUG.source).test(text) ||
    new RegExp(ERROR_CODES.source).test(text) ||
    /```json[\s\S]*?\b(toolSlug|toolkit|inputSchema)\b[\s\S]*?```/.test(text)
  );
}

/**
 * Clean one assistant answer.
 *
 * Fenced payloads are dropped, never shown. Internal names in prose become
 * "that action" so the sentence stays readable. Ordinary text, code the user
 * asked for, and quoted email content are kept unchanged.
 */
export function cleanAnswer(text: string): string {
  if (!text) return "";
  let out = text;

  // 1. Remove fenced blocks that hold a tool payload. A block that is still
  //    streaming has no closing fence yet, so its tail is removed as well.
  out = out.replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, (block, body: string) =>
    INTERNAL_MARKERS.test(body) ? "" : block
  );
  const openFence = out.indexOf("```");
  if (openFence !== -1 && out.indexOf("```", openFence + 3) === -1) {
    const tail = out.slice(openFence);
    // Only a tool payload is dropped. A normal code block the user asked for
    // shows as it streams.
    if (INTERNAL_MARKERS.test(tail)) {
      out = out.slice(0, openFence);
    }
  }

  // 2. Remove whole paragraphs that are only a tool payload.
  out = out
    .split(/\n{2,}/)
    .filter(
      (part) => !(INTERNAL_MARKERS.test(part) && part.trim().startsWith("{"))
    )
    .join("\n\n");

  // 3. Remove a bare one-line payload.
  out = out
    .split("\n")
    .filter(
      (line) =>
        !(line.trim().startsWith("{") && INTERNAL_MARKERS.test(line.trim()))
    )
    .join("\n");

  // 4. Replace internal names with a neutral phrase.
  out = out
    .replace(INTERNAL_TOOL_NAMES, "that action")
    .replace(TOOL_SLUG, "that action")
    .replace(ERROR_CODES, "an error");

  // 5. Tidy the result.
  out = out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\b(that action){2,}/gi, "that action")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return out;
}
