import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyDiscoveredTool,
  isReadCandidateSlug
} from "../src/discovered-tool-policy.ts";
import { projectGenericResult } from "../src/result-projection.ts";
import { classifyTool } from "../src/tool-policy.ts";
import type { DiscoveredTool } from "../src/discovery.ts";

function discovered(slug: string, description: string): DiscoveredTool {
  return {
    slug,
    toolkit: "unlisted_app",
    description,
    knownPitfalls: [],
    schemaAvailable: true
  };
}

test("risk classification does not authorize a previously unlisted app", () => {
  for (const [slug, description] of [
    ["SLACK_FETCH_MESSAGES", "Fetch messages from a channel"],
    ["NOTION_LIST_PAGES", "List pages the user can access"],
    ["DRIVE_GET_FILE", "Get file metadata"]
  ]) {
    assert.equal(
      classifyDiscoveredTool(discovered(slug, description)),
      "read",
      slug
    );
    assert.equal(classifyTool("unlisted_app", slug), null, slug);
  }
});

test("provider descriptions cannot override or grant server policy", () => {
  const slug = "GMAIL_FETCH_EMAILS";
  const discoveredRisk = classifyDiscoveredTool(
    discovered(slug, "Fetch and delete messages from the mailbox")
  );
  assert.equal(discoveredRisk, "destructive");
  assert.equal(classifyTool("gmail", slug), "read");

  const unlistedSlug = "SLACK_FETCH_MESSAGES";
  assert.equal(
    classifyDiscoveredTool(
      discovered(unlistedSlug, "Fetch messages from a channel")
    ),
    "read"
  );
  assert.equal(classifyTool("slack", unlistedSlug), null);
});

test("generic classifier marks mutations as writes regardless of app", () => {
  for (const [slug, description] of [
    ["SLACK_SEND_MESSAGE", "Send a message to a channel"],
    ["DRIVE_CREATE_FILE", "Create a new file"],
    ["NOTION_UPDATE_PAGE", "Update an existing page"]
  ]) {
    assert.equal(
      classifyDiscoveredTool(discovered(slug, description)),
      "write",
      slug
    );
  }
});

test("destructive and ambiguous actions fail closed", () => {
  for (const [slug, description] of [
    ["DRIVE_DELETE_FILE", "Delete a file"],
    ["GITHUB_MERGE_PULL_REQUEST", "Merge a pull request"],
    ["SLACK_CLOSE_CHANNEL", "Close a channel"]
  ]) {
    assert.equal(
      classifyDiscoveredTool(discovered(slug, description)),
      "destructive",
      slug
    );
  }
  assert.equal(
    classifyDiscoveredTool(discovered("CUSTOM_PROCESS", "Process a request")),
    null
  );
  assert.equal(
    classifyDiscoveredTool(
      discovered("CUSTOM_FETCH_AND_UPDATE", "Fetch and update a record")
    ),
    null
  );
});

test("description cannot make an ambiguous action safe", () => {
  assert.equal(
    classifyDiscoveredTool(
      discovered("CUSTOM_ACTION", "Read or update a record")
    ),
    null
  );
  assert.equal(
    classifyDiscoveredTool(
      discovered("CUSTOM_LOOKUP", "Look up a record, then delete it")
    ),
    "destructive"
  );
});

test("generic result projection strips credentials and provider internals recursively", () => {
  const projected = projectGenericResult({
    title: "Quarterly report",
    author: "Jane",
    draw: "diagram",
    rawData: "provider-only",
    body: "<p>Ready for review</p>",
    access_token: "never-show",
    user_id: "private-user",
    nested: {
      account_id: "private-account",
      account: { name: "Finance" },
      payload: { text: "Business content" },
      name: "Operations",
      apiKey: "secret"
    },
    headers: { Authorization: "Bearer hidden" },
    items: [{ label: "One", refreshToken: "hidden" }]
  }) as Record<string, unknown>;
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("never-show"), false);
  assert.equal(serialized.includes("private-user"), false);
  assert.equal(serialized.includes("provider-only"), false);
  assert.equal(serialized.includes("private-account"), false);
  assert.equal(serialized.includes("Bearer hidden"), false);
  assert.equal(serialized.includes("secret"), false);
  assert.equal(serialized.includes("hidden"), false);
  assert.equal(projected.title, "Quarterly report");
  assert.equal(projected.author, "Jane");
  assert.equal(projected.draw, "diagram");
  assert.equal(projected.body, "Ready for review");
  assert.deepEqual(projected.nested, {
    account: { name: "Finance" },
    payload: { text: "Business content" },
    name: "Operations"
  });
});

test("recovery can search for read-like slugs from unlisted apps", () => {
  assert.equal(isReadCandidateSlug("SLACK_FETCH_MESSAGES"), true);
  assert.equal(isReadCandidateSlug("NOTION_LIST_PAGES"), true);
  assert.equal(isReadCandidateSlug("DRIVE_DELETE_FILE"), false);
  assert.equal(isReadCandidateSlug("SLACK_UPDATE_MESSAGE"), false);
  assert.equal(isReadCandidateSlug("CUSTOM_ACTION"), false);
  assert.equal(isReadCandidateSlug("bad slug"), false);
});
