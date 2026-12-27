import assert from "node:assert/strict";
import { test } from "node:test";
import { projectSlackResult } from "../src/slack-projection.ts";
import {
  classifyTool,
  executableToolSlugs,
  isExecutableTool,
  projectToolResult
} from "../src/tool-policy.ts";

const READS = [
  "SLACK_FIND_CHANNELS",
  "SLACK_FETCH_CONVERSATION_HISTORY",
  "SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION"
];

test("Slack enables only the three approved read actions", () => {
  assert.deepEqual(executableToolSlugs("slack").sort(), [...READS].sort());
  for (const slug of READS) {
    assert.equal(classifyTool("slack", slug), "read", slug);
    assert.equal(isExecutableTool("slack", slug), true, slug);
  }
});

test("Slack writes and channel-management actions remain blocked", () => {
  for (const slug of [
    "SLACK_CHAT_POST_MESSAGE",
    "SLACK_SEND_MESSAGE",
    "SLACK_UPDATES_A_SLACK_MESSAGE",
    "SLACK_CREATE_CHANNEL",
    "SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK",
    "SLACK_ARCHIVE_CONVERSATION",
    "SLACK_DELETE_MESSAGE",
    "SLACK_NOT_A_REAL_ACTION"
  ]) {
    assert.equal(isExecutableTool("slack", slug), false, slug);
  }
  assert.equal(classifyTool("slack", "SLACK_SEND_MESSAGE"), "write");
  assert.equal(
    classifyTool("slack", "SLACK_ARCHIVE_CONVERSATION"),
    "destructive"
  );
});

test("Slack channel projection keeps public channels only", () => {
  const result = projectSlackResult("SLACK_FIND_CHANNELS", {
    channels: [
      {
        id: "C1",
        name: "general",
        is_private: false,
        purpose: { value: "Team updates" }
      },
      { id: "G1", name: "private", is_private: true },
      {
        id: "C2",
        name: "random",
        is_private: false,
        creator: "hidden",
        token: "secret"
      }
    ]
  }) as { channels: Array<Record<string, unknown>>; count: number };
  assert.equal(result.count, 2);
  assert.deepEqual(
    result.channels.map((item) => item.name),
    ["general", "random"]
  );
  assert.equal("creator" in result.channels[1]!, false);
  assert.equal("token" in result.channels[1]!, false);
});

test("Slack message projection clips text and removes links and email addresses", () => {
  const result = projectSlackResult("SLACK_FETCH_CONVERSATION_HISTORY", {
    messages: [
      {
        ts: "123.456",
        thread_ts: "123.000",
        channel: "C1",
        user_name: "Alex",
        text: "Contact alex@example.com or visit https://example.com/private",
        files: [{ private_url: "https://example.com/file" }],
        blocks: [{ type: "secret" }]
      }
    ]
  }) as { messages: Array<Record<string, unknown>> };
  assert.equal(result.messages[0]?.timestamp, "123.456");
  assert.equal(result.messages[0]?.user, "Alex");
  assert.equal(
    String(result.messages[0]?.text).includes("@example.com"),
    false
  );
  assert.equal(String(result.messages[0]?.text).includes("https://"), false);
  assert.equal("files" in result.messages[0]!, false);
  assert.equal("blocks" in result.messages[0]!, false);
});

test("unknown Slack actions never expose raw provider data", () => {
  const raw = { secret: "do not show" };
  assert.deepEqual(projectSlackResult("SLACK_SEND_MESSAGE", raw), {
    note: "This result was not shown in a safe form."
  });
  const projected = projectToolResult("slack", "SLACK_SEND_MESSAGE", raw);
  assert.equal(projected.projected, true);
  assert.deepEqual(projected.data, {
    note: "This result was not shown in a safe form."
  });
});
