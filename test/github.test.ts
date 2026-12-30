import assert from "node:assert/strict";
import { test } from "node:test";
import { projectGitHubResult } from "../src/github-projection.ts";
import { progressMessage } from "../src/presentation.ts";
import {
  classifyTool,
  executableToolSlugs,
  isExecutableTool,
  isReadActionAnywhere,
  isApprovalGatedTool,
  approvalRequiredToolSlugs,
  projectToolResult
} from "../src/tool-policy.ts";

const READS = [
  "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
  "GITHUB_GET_A_REPOSITORY",
  "GITHUB_LIST_REPOSITORY_ISSUES",
  "GITHUB_GET_AN_ISSUE",
  "GITHUB_LIST_PULL_REQUESTS",
  "GITHUB_GET_A_PULL_REQUEST",
  "GITHUB_LIST_COMMITS",
  "GITHUB_GET_A_COMMIT",
  "GITHUB_LIST_BRANCHES",
  "GITHUB_GET_A_TREE"
];

test("GitHub enables only the exact approved read actions", () => {
  assert.deepEqual(executableToolSlugs("github").sort(), [...READS].sort());
  for (const slug of READS) {
    assert.equal(classifyTool("github", slug), "read", slug);
    assert.equal(isExecutableTool("github", slug), true, slug);
    assert.equal(isReadActionAnywhere(slug), true, slug);
  }
});

test("GitHub PR creation requires approval while other writes remain blocked", () => {
  const forbidden = [
    "GITHUB_CREATE_AN_ISSUE",
    "GITHUB_CREATE_A_PULL_REQUEST",
    "GITHUB_MERGE_A_PULL_REQUEST",
    "GITHUB_COMMIT_MULTIPLE_FILES",
    "GITHUB_CREATE_A_BRANCH",
    "GITHUB_DELETE_A_BRANCH",
    "GITHUB_CREATE_AN_ISSUE_COMMENT",
    "GITHUB_ADD_A_REVIEW_TO_A_PULL_REQUEST",
    "GITHUB_NOT_A_REAL_ACTION"
  ];
  assert.deepEqual(approvalRequiredToolSlugs("github"), [
    "GITHUB_CREATE_A_PULL_REQUEST"
  ]);
  assert.equal(
    isApprovalGatedTool("github", "GITHUB_CREATE_A_PULL_REQUEST"),
    true
  );
  for (const slug of forbidden.filter(
    (slug) => slug !== "GITHUB_CREATE_A_PULL_REQUEST"
  )) {
    assert.equal(isExecutableTool("github", slug), false, slug);
    assert.equal(isReadActionAnywhere(slug), false, slug);
  }
  assert.equal(classifyTool("github", "GITHUB_CREATE_AN_ISSUE"), "write");
  assert.equal(
    classifyTool("github", "GITHUB_MERGE_A_PULL_REQUEST"),
    "destructive"
  );
  assert.equal(classifyTool("slack", READS[0]!), null);
});

test("GitHub repository projection keeps an allowlist and drops unknown fields", () => {
  const result = projectGitHubResult("GITHUB_GET_A_REPOSITORY", {
    repository: {
      name: "Zorqen-",
      full_name: "hirakisoulz-blip/Zorqen-",
      description: "An AI builder",
      private: false,
      default_branch: "main",
      html_url: "https://github.com/hirakisoulz-blip/Zorqen-",
      stargazers_count: 5,
      owner: { login: "hirakisoulz-blip", email: "private@example.com" },
      token: "secret-token",
      permissions: { push: true }
    }
  }) as { repository: Record<string, unknown> };
  assert.equal(result.repository.fullName, "hirakisoulz-blip/Zorqen-");
  assert.equal("token" in result.repository, false);
  assert.equal("owner" in result.repository, false);
  assert.equal("permissions" in result.repository, false);
});

test("GitHub issue projection clips text and drops private provider fields", () => {
  const body = "Useful details ".repeat(200);
  const result = projectGitHubResult("GITHUB_GET_AN_ISSUE", {
    issue: {
      number: 12,
      title: "Bug report",
      body:
        "Contact dev@example.com and use token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456. API https://api.github.com/private. " +
        body,
      state: "open",
      labels: [{ name: "bug", id: 99 }],
      assignees: [{ login: "dev", email: "dev@example.com" }],
      user: { login: "reporter", email: "reporter@example.com" },
      html_url: "https://github.com/example/repo/issues/12",
      node_id: "private-node",
      pull_request: { url: "https://api.github.com/private" }
    }
  }) as { issue: Record<string, unknown> };
  assert.equal(result.issue.number, 12);
  assert.ok(String(result.issue.body).length <= 1200);
  assert.deepEqual(result.issue.labels, ["bug"]);
  assert.deepEqual(result.issue.assignees, ["dev"]);
  assert.equal(result.issue.author, "reporter");
  assert.equal("node_id" in result.issue, false);
  assert.equal(JSON.stringify(result).includes("@example.com"), false);
  assert.equal(JSON.stringify(result).includes("ghp_"), false);
  assert.equal(JSON.stringify(result).includes("api.github.com"), false);
  assert.equal(JSON.stringify(result).includes("api.github.com"), false);
});

test("GitHub redacts secrets before clipping and keeps tree SHAs", () => {
  const tokenNearLimit =
    "x".repeat(1190) + "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
  const issue = projectGitHubResult("GITHUB_GET_AN_ISSUE", {
    issue: { number: 4, title: "Boundary test", body: tokenNearLimit }
  }) as { issue: Record<string, unknown> };
  assert.equal(String(issue.issue.body).includes("ghp_"), false);

  const apiUrlNearLimit =
    "x".repeat(1190) + "https://api.github.com/repos/private/repo";
  const issueWithUrl = projectGitHubResult("GITHUB_GET_AN_ISSUE", {
    issue: { number: 5, title: "URL boundary test", body: apiUrlNearLimit }
  });
  assert.equal(JSON.stringify(issueWithUrl).includes("api.github.com"), false);

  const tree = projectGitHubResult("GITHUB_GET_A_TREE", {
    tree: [
      {
        path: "src/index.ts",
        type: "blob",
        sha: "1234567890abcdef",
        url: "https://api.github.com/private"
      }
    ]
  }) as { entries: Array<Record<string, unknown>> };
  assert.deepEqual(tree.entries, [
    { path: "src/index.ts", type: "blob", sha: "1234567890ab…" }
  ]);
});

test("GitHub pull request and commit summaries keep only bounded display data", () => {
  const pr = projectGitHubResult("GITHUB_GET_A_PULL_REQUEST", {
    pull_request: {
      number: 8,
      title: "Add feature",
      body: "Summary",
      state: "open",
      draft: true,
      merged: false,
      base: { ref: "main", sha: "base-secret" },
      head: { ref: "feature", sha: "head-secret" },
      user: { login: "author", email: "author@example.com" },
      html_url: "https://github.com/example/repo/pull/8",
      merge_commit_sha: "hidden"
    }
  }) as { pullRequest: Record<string, unknown> };
  assert.equal(pr.pullRequest.baseBranch, "main");
  assert.equal(pr.pullRequest.headBranch, "feature");
  assert.equal("merge_commit_sha" in pr.pullRequest, false);
  assert.equal(JSON.stringify(pr).includes("@example.com"), false);

  const commit = projectGitHubResult("GITHUB_GET_A_COMMIT", {
    commit: {
      sha: "1234567890abcdef",
      commit: {
        message: "Fix bug",
        author: { name: "Dev", email: "dev@example.com", date: "2026-12-27" }
      },
      author: { login: "dev", email: "dev@example.com" },
      stats: { additions: 2, deletions: 1, total: 3 },
      html_url: "https://github.com/example/repo/commit/123"
    }
  }) as { commit: Record<string, unknown> };
  assert.equal(commit.commit.message, "Fix bug");
  assert.equal(commit.commit.author, "Dev");
  assert.equal("email" in commit.commit, false);
  assert.equal(JSON.stringify(commit).includes("@example.com"), false);
});

test("GitHub lists are capped and unknown projector actions never pass raw data", () => {
  const items = Array.from({ length: 25 }, (_, i) => ({
    name: `repo-${i}`,
    full_name: `owner/repo-${i}`,
    token: "secret"
  }));
  const listed = projectGitHubResult(
    "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
    { repositories: items }
  ) as { repositories: unknown[]; hasMore: boolean };
  assert.equal(listed.repositories.length, 20);
  assert.equal(listed.hasMore, true);
  assert.equal(JSON.stringify(listed).includes("secret"), false);
  assert.deepEqual(
    projectGitHubResult("GITHUB_UNAPPROVED_ACTION", { token: "secret" }),
    {
      note: "This result was not shown in a safe form."
    }
  );
  assert.equal(
    projectToolResult("github", "GITHUB_GET_A_REPOSITORY", { token: "secret" })
      .projected,
    true
  );
});

test("GitHub progress uses friendly wording", () => {
  assert.equal(
    progressMessage("runAppTool", "GITHUB_LIST_PULL_REQUESTS", "running"),
    "Checking your GitHub activity…"
  );
  assert.equal(
    progressMessage("runAppTool", "GITHUB_GET_A_REPOSITORY", "done"),
    "Opened that GitHub item"
  );
});
