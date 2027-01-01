// Server-side GitHub result projection (Stage 3F).
//
// GitHub data is untrusted. Only explicitly named, bounded display fields pass
// to the model; tokens, email addresses, API URLs and unknown provider fields
// are discarded. Repository file contents are intentionally not projected.

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

function get(source: unknown, ...keys: string[]): unknown {
  const item = record(source);
  if (!item) return undefined;
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function text(value: unknown, limit = 240): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const clean = String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      "[email removed]"
    )
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  const head = space > limit / 2 ? cut.slice(0, space) : cut;
  return head.trimEnd() + "…";
}

function safeContent(value: unknown, limit = 1200): string {
  // Redact before clipping so a long credential or API URL cannot be cut into
  // a shorter fragment that no longer matches the secret-detection pattern.
  if (typeof value !== "string" && typeof value !== "number") return "";
  const redacted = String(value)
    .replace(/https?:\/\/api\.github\.com\/[^\s)]+/gi, "[link removed]")
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
      "[credential removed]"
    );
  return text(redacted, limit);
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function login(value: unknown): string {
  return text(get(value, "login", "name"), 80);
}

function rows(data: unknown, keys: string[]): unknown[] {
  const queue: unknown[] = [data];
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && queue.length; depth++) {
    const next: unknown[] = [];
    for (const node of queue) {
      if (seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) return node.filter((entry) => record(entry));
      const item = record(node);
      if (!item) continue;
      for (const key of keys) {
        if (Array.isArray(item[key]))
          return (item[key] as unknown[]).filter((entry) => record(entry));
      }
      for (const key of [
        "data",
        "result",
        "response_data",
        "response",
        "payload"
      ]) {
        if (item[key] !== undefined) next.push(item[key]);
      }
    }
    queue.splice(0, queue.length, ...next);
  }
  return [];
}

function one(data: unknown, keys: string[], identifying: string[]): unknown {
  const queue: unknown[] = [data];
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 6 && queue.length; depth++) {
    const next: unknown[] = [];
    for (const node of queue) {
      if (seen.has(node)) continue;
      seen.add(node);
      const item = record(node);
      if (!item) continue;
      for (const key of keys) {
        const candidate = item[key];
        if (record(candidate)) return candidate;
      }
      if (identifying.some((key) => item[key] !== undefined)) return item;
      for (const key of [
        "data",
        "result",
        "response_data",
        "response",
        "payload"
      ]) {
        if (item[key] !== undefined) next.push(item[key]);
      }
    }
    queue.splice(0, queue.length, ...next);
  }
  return null;
}

function labels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 10)
    .map((entry) => text(get(entry, "name"), 60))
    .filter(Boolean);
}

function names(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map(login).filter(Boolean);
}

function repository(row: unknown): RecordValue {
  return {
    name: text(get(row, "name"), 100),
    fullName: text(
      get(row, "full_name", "fullName", "repository_full_name"),
      160
    ),
    description: text(get(row, "description"), 300),
    isPrivate: bool(get(row, "private", "is_private")),
    defaultBranch: text(get(row, "default_branch", "defaultBranch"), 100),
    url: text(get(row, "html_url", "htmlUrl"), 300),
    stars: number(get(row, "stargazers_count", "stars")),
    forks: number(get(row, "forks_count", "forks")),
    openIssues: number(get(row, "open_issues_count", "openIssues")),
    language: text(get(row, "language"), 60),
    updatedAt: text(get(row, "updated_at", "updatedAt"), 40),
    archived: bool(get(row, "archived"))
  };
}

function issue(row: unknown): RecordValue {
  return {
    number: number(get(row, "number")),
    title: text(get(row, "title"), 200),
    state: text(get(row, "state"), 30),
    body: safeContent(get(row, "body"), 1200),
    labels: labels(get(row, "labels")),
    assignees: names(get(row, "assignees")),
    author: login(get(row, "user", "author")),
    url: text(get(row, "html_url", "htmlUrl"), 300),
    comments: number(get(row, "comments")),
    createdAt: text(get(row, "created_at", "createdAt"), 40),
    updatedAt: text(get(row, "updated_at", "updatedAt"), 40),
    closedAt: text(get(row, "closed_at", "closedAt"), 40)
  };
}

function pullRequest(row: unknown): RecordValue {
  const base = get(row, "base");
  const head = get(row, "head");
  return {
    number: number(get(row, "number")),
    title: text(get(row, "title"), 200),
    state: text(get(row, "state"), 30),
    draft: bool(get(row, "draft")),
    merged: bool(get(row, "merged")),
    body: safeContent(get(row, "body"), 1200),
    baseBranch: text(
      get(base, "ref") ?? get(row, "base_branch", "baseBranch"),
      100
    ),
    headBranch: text(
      get(head, "ref") ?? get(row, "head_branch", "headBranch"),
      100
    ),
    author: login(get(row, "user", "author")),
    url: text(get(row, "html_url", "htmlUrl"), 300),
    additions: number(get(row, "additions")),
    deletions: number(get(row, "deletions")),
    changedFiles: number(get(row, "changed_files", "changedFiles")),
    comments: number(get(row, "comments")),
    reviewComments: number(get(row, "review_comments", "reviewComments")),
    createdAt: text(get(row, "created_at", "createdAt"), 40),
    updatedAt: text(get(row, "updated_at", "updatedAt"), 40),
    mergedAt: text(get(row, "merged_at", "mergedAt"), 40)
  };
}

function commit(row: unknown): RecordValue {
  const commitData = get(row, "commit") ?? row;
  const author = get(commitData, "author");
  const user = get(row, "author");
  const stats = get(row, "stats");
  return {
    sha: text(get(row, "sha"), 64),
    message: safeContent(get(commitData, "message"), 500),
    author: text(get(author, "name") ?? login(user), 100),
    date: text(get(author, "date"), 40),
    url: text(get(row, "html_url", "htmlUrl"), 300),
    additions: number(get(stats, "additions")),
    deletions: number(get(stats, "deletions")),
    total: number(get(stats, "total"))
  };
}

/** Project one GitHub read result. Unknown actions always return a safe note. */
export function projectGitHubResult(toolSlug: string, data: unknown): unknown {
  try {
    if (toolSlug === "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER") {
      const found = rows(data, ["repositories", "repos", "items"]);
      const kept = found.slice(0, 20);
      return {
        repositories: kept.map(repository),
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    if (toolSlug === "GITHUB_GET_A_REPOSITORY") {
      const row = one(
        data,
        ["repository", "repo"],
        ["full_name", "fullName", "name"]
      );
      return { repository: row ? repository(row) : null };
    }
    if (toolSlug === "GITHUB_LIST_REPOSITORY_ISSUES") {
      const found = rows(data, ["issues", "items"]);
      const kept = found.slice(0, 20);
      return {
        issues: kept.map(issue),
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    if (toolSlug === "GITHUB_GET_AN_ISSUE") {
      const row = one(data, ["issue"], ["number", "title"]);
      return { issue: row ? issue(row) : null };
    }
    if (toolSlug === "GITHUB_LIST_PULL_REQUESTS") {
      const found = rows(data, [
        "pull_requests",
        "pullRequests",
        "prs",
        "items"
      ]);
      const kept = found.slice(0, 20);
      return {
        pullRequests: kept.map(pullRequest),
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    if (toolSlug === "GITHUB_GET_A_PULL_REQUEST") {
      const row = one(
        data,
        ["pull_request", "pullRequest", "pr"],
        ["number", "title"]
      );
      return { pullRequest: row ? pullRequest(row) : null };
    }
    if (toolSlug === "GITHUB_LIST_COMMITS") {
      const found = rows(data, ["commits", "items"]);
      const kept = found.slice(0, 20);
      return {
        commits: kept.map(commit),
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    if (toolSlug === "GITHUB_GET_A_COMMIT") {
      const wrapped = one(data, ["commit"], ["sha"]);
      const row =
        get(wrapped, "sha") !== undefined ? wrapped : one(data, [], ["sha"]);
      return { commit: row ? commit(row) : null };
    }
    if (toolSlug === "GITHUB_LIST_BRANCHES") {
      const found = rows(data, ["branches", "items"]);
      const kept = found.slice(0, 30).map((entry) => ({
        name: text(get(entry, "name"), 120),
        protected: bool(get(entry, "protected")),
        sha: text(get(get(entry, "commit"), "sha"), 12)
      }));
      return {
        branches: kept,
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    if (toolSlug === "GITHUB_GET_A_TREE") {
      const found = rows(data, ["tree", "items"]);
      const kept = found.slice(0, 100).map((entry) => ({
        path: text(get(entry, "path"), 240),
        type: text(get(entry, "type"), 20),
        sha: text(get(entry, "sha"), 12)
      }));
      return {
        entries: kept,
        count: kept.length,
        hasMore: found.length > kept.length
      };
    }
    return { note: "This result was not shown in a safe form." };
  } catch {
    return { note: "This result could not be read in a safe form." };
  }
}
