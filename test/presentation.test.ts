// Stage 3D polish tests: the chat shows answers, not machinery.
//
// These tests cover the output boundary (src/presentation.ts and the chat
// components) and the policy rules it must not weaken. They do not test the
// model itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  actionTitle,
  answerFallback,
  appName,
  approvalDetail,
  cleanAnswer,
  failureMessage,
  friendlyError,
  hasInternalDetail,
  isVisibleChatPart,
  progressMessage,
  slugFromInput
} from "../src/presentation.ts";
import { projectGmailResult } from "../src/result-projection.ts";
import { projectGitHubResult } from "../src/github-projection.ts";
import { classifyTool, executableToolSlugs } from "../src/tool-policy.ts";
import { executionSystemPrompt } from "../src/execution-tools.ts";

const INTERNAL_NAMES = [
  "runAppTool",
  "searchAppTools",
  "getAppToolSchemas",
  "GMAIL_FETCH_EMAILS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_LIST_LABELS"
];

test("internal tool names never appear in a user-facing answer", () => {
  const leaked = [
    "I called runAppTool with GMAIL_FETCH_EMAILS and it worked.",
    "searchAppTools found GMAIL_LIST_LABELS, then getAppToolSchemas ran.",
    "The slug was GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID."
  ];
  for (const text of leaked) {
    const answer = cleanAnswer(text);
    for (const name of INTERNAL_NAMES) {
      assert.equal(
        answer.includes(name),
        false,
        `${name} must not survive in: ${answer}`
      );
    }
    assert.equal(hasInternalDetail(answer), false);
    assert.ok(answer.length > 0, "a readable sentence must remain");
  }
});

test("raw JSON arguments are never shown as an answer", () => {
  const leak = [
    "Here is the call:",
    "```json",
    '{"toolSlug":"GMAIL_FETCH_EMAILS","arguments":{"query":"is:unread"}}',
    "```",
    "Anything else?"
  ].join("\n");
  const answer = cleanAnswer(leak);
  assert.equal(answer.includes("toolSlug"), false);
  assert.equal(answer.includes("GMAIL_FETCH_EMAILS"), false);
  assert.equal(answer.includes("is:unread"), false);
  assert.ok(answer.includes("Anything else?"), "real text is kept");

  const bare = cleanAnswer(
    '{"toolSlug":"GMAIL_GET_PROFILE","toolkit":"gmail","output":{"emailAddress":"a@b.c"}}'
  );
  assert.equal(bare, "");

  // A payload that is still streaming must not flash on screen.
  const streaming = cleanAnswer(
    'I checked your inbox.\n```json\n{"toolSlug":"GMAIL_FETCH_EMAILS","argu'
  );
  assert.equal(streaming.includes("toolSlug"), false);
  assert.ok(streaming.startsWith("I checked your inbox."));
});

test("cleanAnswer keeps ordinary user-facing content unchanged", () => {
  const legit = [
    "This uses ISO_8601 dates.",
    "The toolkit is installed on the server.",
    "PR_12 is open for review.",
    "SCREAMING_SNAKE_CASE is a Python convention.",
    "My order number is ORDER_2024.",
    "The variable is MY_CONSTANT_VALUE.",
    "The header field is X_REQUEST_ID.",
    "COVID_19 changed travel.",
    "Backend_error handling needs a test.",
    "Use snake_case for field names.",
    "ZORQEN_STAGE_3D is deployed.",
    "The URL is https://example.com/a_b.",
    "A normal sentence with no machinery."
  ];
  for (const text of legit) {
    assert.equal(cleanAnswer(text), text);
  }

  // A code block the user asked for still renders, even while streaming.
  const codeBlock = 'Here is the body:\n```json\n{"name": "Ana"}';
  assert.equal(cleanAnswer(codeBlock), codeBlock);
  const closed = 'Example:\n```json\n{"name":"Ana"}\n```';
  assert.ok(cleanAnswer(closed).includes('"name"'));

  // The leak check keeps no state between calls.
  assert.equal(hasInternalDetail("a clean sentence"), false);
  assert.equal(hasInternalDetail("a clean sentence"), false);
  assert.equal(hasInternalDetail("GMAIL_FETCH_EMAILS"), true);
  assert.equal(hasInternalDetail("GMAIL_FETCH_EMAILS"), true);
});

test("approval cards describe the action in plain words", () => {
  assert.equal(
    approvalDetail("calculate", { a: 5000, b: 3, operator: "*" }),
    "Calculate 5000 * 3"
  );
  assert.equal(
    approvalDetail("scheduleTask", { description: "Take a break" }),
    "Schedule: Take a break"
  );
  assert.equal(approvalDetail("getWeather", { city: "Paris" }), null);
  assert.equal(approvalDetail("calculate", null), null);
  // No internal name or argument shape leaks through a detail line.
  assert.equal(
    approvalDetail("runAppTool", { toolSlug: "GMAIL_FETCH_EMAILS" }),
    null
  );
  assert.equal(
    approvalDetail("runAppTool", { toolSlug: "GMAIL_CREATE_EMAIL_DRAFT" }),
    "Create a Gmail draft"
  );
  assert.equal(
    actionTitle("runAppTool", "GMAIL_CREATE_EMAIL_DRAFT"),
    "Create a draft in Gmail"
  );
});

test("wrapped app results are unwrapped and never fall back to a generic completion", () => {
  const wrapped = {
    untrustedData: true,
    note: "External result",
    toolSlug: "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
    toolkit: "github",
    data: {
      repositories: [{ name: "Zorqen-" }, { name: "Zorqen-ai" }]
    }
  };
  assert.equal(answerFallback(wrapped), "I found 2 repositories.");

  // One result is written in the singular, never "1 items".
  assert.equal(
    answerFallback({ data: { items: [{ id: 1 }] } }),
    "I found 1 item."
  );
  assert.equal(
    answerFallback({ data: {} }),
    "The action completed, but no readable result was returned."
  );
  assert.equal(
    answerFallback({ unexpected: "shape" }),
    "The action completed, but I couldn't format its result yet. Ask me for a specific field or list."
  );
});

test("list answers use singular wording for one result and plural for more", () => {
  const cases: [string, string, string][] = [
    ["repositories", "repository", "repositories"],
    ["items", "item", "items"],
    ["branches", "branch", "branches"],
    ["commits", "commit", "commits"],
    ["pullRequests", "pull request", "pull requests"],
    ["pull_requests", "pull request", "pull requests"],
    ["issues", "issue", "issues"],
    ["entries", "entry", "entries"]
  ];
  for (const [key, one, many] of cases) {
    assert.equal(
      answerFallback({ data: { [key]: [{}] } }),
      `I found 1 ${one}.`,
      `${key} count 1`
    );
    assert.equal(
      answerFallback({ data: { [key]: [{}, {}, {}] } }),
      `I found 3 ${many}.`,
      `${key} count 3`
    );
    assert.equal(
      answerFallback({ data: { [key]: [] } }),
      `I couldn't find any ${many}.`,
      `${key} count 0`
    );
    // A plural word after "1" never reaches the user.
    const text = answerFallback({ data: { [key]: [{}] } });
    assert.equal(
      /\b1 (?:repositories|items|branches|commits|issues|entries|pull requests)\b/.test(
        text
      ),
      false,
      text
    );
  }
});

test("Gmail draft results hide provider identifiers", () => {
  const raw = {
    response_data: {
      id: "private_draft_id",
      message: { id: "private_message_id", labelIds: ["DRAFT"] }
    }
  };
  const projected = projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", raw);
  assert.deepEqual(projected, { draftCreated: true });
  assert.equal(JSON.stringify(projected).includes("private_draft_id"), false);
  assert.equal(JSON.stringify(projected).includes("private_message_id"), false);
  assert.deepEqual(projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", {}), {
    draftCreated: false
  });
  assert.deepEqual(
    projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", {
      error: { message: "provider failure" },
      data: { response_data: { id: "partial_draft_id" } }
    }),
    { draftCreated: false }
  );
  assert.deepEqual(
    projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", {
      successful: false,
      data: { response_data: { id: "partial_draft_id" } }
    }),
    { draftCreated: false }
  );
  assert.deepEqual(
    projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", {
      data: {
        response_data: {
          id: "partial_draft_id",
          error: { message: "nested provider failure" }
        }
      }
    }),
    { draftCreated: false }
  );
  assert.deepEqual(
    projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", {
      data: {
        response_data: {
          id: "partial_draft_id",
          successful: false
        }
      }
    }),
    { draftCreated: false }
  );
  assert.deepEqual(
    projectGmailResult("GMAIL_CREATE_EMAIL_DRAFT", {
      successfull: true,
      error: null
    }),
    { draftCreated: true }
  );
});

test("GitHub results through the app result envelope give useful text", () => {
  // Exactly what runAppTool returns to the chat: metadata around projected data.
  const envelope = (toolSlug: string, raw: unknown) => ({
    toolSlug,
    toolkit: "github",
    data: projectGitHubResult(toolSlug, raw),
    truncated: false,
    projected: true
  });
  const cases: [string, unknown, string][] = [
    [
      "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
      {
        repositories: [
          { name: "Zorqen-", full_name: "hirakisoulz-blip/Zorqen-" }
        ]
      },
      "I found 1 repository."
    ],
    [
      "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
      { repositories: [{ name: "Zorqen-" }, { name: "Zorqen-ai" }] },
      "I found 2 repositories."
    ],
    [
      "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER",
      { repositories: [] },
      "I couldn't find any repositories."
    ],
    [
      "GITHUB_LIST_REPOSITORY_ISSUES",
      {
        issues: [
          { number: 16, title: "Fix generic app action completion responses" }
        ]
      },
      "I found 1 issue."
    ],
    [
      "GITHUB_LIST_PULL_REQUESTS",
      {
        pull_requests: [
          { number: 16, title: "Fix" },
          { number: 15, title: "Other" }
        ]
      },
      "I found 2 pull requests."
    ],
    [
      "GITHUB_LIST_BRANCHES",
      { branches: [{ name: "main", commit: { sha: "4b9b8ae" } }] },
      "I found 1 branch."
    ],
    [
      "GITHUB_LIST_COMMITS",
      { commits: [{ sha: "bd6c24a", commit: { message: "Fix" } }] },
      "I found 1 commit."
    ],
    [
      "GITHUB_GET_A_REPOSITORY",
      {
        repository: {
          full_name: "hirakisoulz-blip/Zorqen-",
          name: "Zorqen-"
        }
      },
      "I found the repository “hirakisoulz-blip/Zorqen-”."
    ],
    ["GITHUB_GET_A_REPOSITORY", {}, "I couldn't find that repository."],
    [
      "GITHUB_GET_AN_ISSUE",
      { issue: { number: 16, title: "Fix generic app action responses" } },
      "I found issue #16 “Fix generic app action responses”."
    ],
    ["GITHUB_GET_AN_ISSUE", {}, "I couldn't find that issue."],
    [
      "GITHUB_GET_A_PULL_REQUEST",
      {
        pull_request: {
          number: 16,
          title: "Fix generic app action responses",
          base: { ref: "main" },
          head: { ref: "fix/action-result-responses" }
        }
      },
      "I found pull request #16 “Fix generic app action responses”."
    ],
    ["GITHUB_GET_A_PULL_REQUEST", {}, "I couldn't find that pull request."],
    [
      "GITHUB_GET_A_COMMIT",
      {
        commit: {
          sha: "bd6c24aedc2c42afb7095bd8caf7774eb50d9b8f",
          commit: { message: "Fix presentation test formatting\n\nMore detail" }
        }
      },
      "I found the commit “Fix presentation test formatting More detail”."
    ],
    ["GITHUB_GET_A_COMMIT", {}, "I couldn't find that commit."],
    [
      "GITHUB_GET_A_TREE",
      { tree: [{ path: "src/app.tsx", type: "blob" }] },
      "I found 1 entry."
    ]
  ];
  for (const [slug, raw, expected] of cases) {
    const text = answerFallback(envelope(slug, raw));
    assert.equal(text, expected, slug);
    for (const banned of [
      "Action finished",
      "That action finished",
      "couldn't format",
      "no readable result"
    ]) {
      assert.equal(text.includes(banned), false, `${slug}: ${text}`);
    }
    assert.equal(hasInternalDetail(text), false, text);
  }

  // An action whose result has no readable shape stays honest.
  assert.equal(
    answerFallback(envelope("GITHUB_UNKNOWN_ACTION", {})),
    "The action completed, but no readable result was returned."
  );
});

test("the chat notice path uses answerFallback, and no generic completion line remains", () => {
  // Trace: server streams tool output -> ActivityCard checks for real answer
  // text -> without text it shows answerFallback(latest.output) in a notice.
  const chatParts = readFileSync("src/chat-parts.tsx", "utf8");
  assert.ok(chatParts.includes("export function ActivityCard"));
  assert.ok(chatParts.includes("cleanAnswer(part.text)"));
  assert.ok(chatParts.includes("answerFallback(latest.output)"));
  assert.ok(
    chatParts.includes("<NoticeLine text={answerFallback(latest.output)} />")
  );
  // The old generic completion wording is gone from every user-facing source.
  for (const file of [
    "src/presentation.ts",
    "src/chat-parts.tsx",
    "src/app.tsx"
  ]) {
    const source = readFileSync(file, "utf8");
    assert.equal(
      /That action finished|Action finished|App action finished/.test(source),
      false,
      file
    );
  }
});

test("a successful Gmail search produces a natural-language answer", () => {
  const projected = projectGmailResult("GMAIL_FETCH_EMAILS", {
    messages: [
      { messageId: "m1", sender: "Ana", subject: "Invoice", snippet: "Hello" },
      { messageId: "m2", sender: "Bo", subject: "Trip", snippet: "Hi" },
      { messageId: "m3", sender: "Cy", subject: "News", snippet: "Hey" }
    ]
  });
  const answer = answerFallback(projected);
  assert.equal(answer, "I found 3 matching emails.");
  assert.equal(hasInternalDetail(answer), false);
});

test("a successful email read produces a natural-language summary", () => {
  const projected = projectGmailResult("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", {
    message: {
      messageId: "m9",
      sender: "Cloudflare",
      subject: "Your deployment",
      messageText: "The deployment finished."
    }
  });
  const answer = answerFallback(projected);
  assert.ok(answer.includes("Your deployment"));
  assert.equal(hasInternalDetail(answer), false);

  const bodyOnly = answerFallback({ body: "Text" });
  assert.equal(bodyOnly, "I read that email.");
});

test("empty search results produce a clear no-results answer", () => {
  const empty = projectGmailResult("GMAIL_FETCH_EMAILS", { messages: [] });
  assert.equal(answerFallback(empty), "I couldn't find any emails that match.");
  const one = answerFallback({ messages: [{ subject: "Only" }] });
  assert.equal(one, "I found one matching email.");
});

test("failed calls produce friendly and truthful errors", () => {
  const output = {
    error: "not_connected",
    message:
      "This app is not connected to your account. Ask the user to connect it in the Apps tab."
  };
  const failure = failureMessage(output);
  assert.ok(failure && failure.includes("Apps tab"));
  assert.equal(answerFallback(output), failure);

  const codes = [
    "invalid_arguments",
    "invalid_tool",
    "schema_unavailable",
    "not_allowed_action",
    "rate_limited",
    "discovery_failed",
    "execution_failed",
    "invalid_identity"
  ];
  for (const code of codes) {
    const text = friendlyError(code);
    assert.ok(text.length > 0);
    assert.equal(text.includes(code), false, `${code} must not be displayed`);
    assert.equal(text.includes("_"), false, "no code shape in user text");
  }
  // A failure is never turned into a success sentence.
  assert.equal(
    answerFallback({ error: "execution_failed" }).startsWith("I found"),
    false
  );
  assert.equal(failureMessage({ messages: [] }), null);
});

test("schema and recovery steps stay invisible but keep working", () => {
  for (const phase of ["running", "done", "failed"] as const) {
    const text = progressMessage("getAppToolSchemas", null, phase);
    assert.equal(/schema|tool|GMAIL/i.test(text), false, text);
    const search = progressMessage("searchAppTools", null, phase);
    assert.equal(/app tools|searchAppTools/i.test(search), false, search);
  }
  assert.equal(
    progressMessage("runAppTool", "GMAIL_FETCH_EMAILS", "running"),
    "Checking your inbox…"
  );
  assert.equal(
    progressMessage(
      "runAppTool",
      "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
      "running"
    ),
    "Opening your email…"
  );
  // The recovery wording is the same neutral line as a normal search.
  assert.equal(
    progressMessage("searchAppTools", "GMAIL_FETCH_EMAILS", "running"),
    "Finding the right way to help…"
  );
  // The slug is read from the tool input without being displayed.
  assert.equal(
    slugFromInput({ toolSlug: "GMAIL_FETCH_EMAILS" }),
    "GMAIL_FETCH_EMAILS"
  );
  assert.equal(slugFromInput({ query: "x" }), null);
});

test("approval and execution policy remain intact", () => {
  const reads = executableToolSlugs("gmail");
  assert.deepEqual(reads.sort(), [
    "GMAIL_FETCH_EMAILS",
    "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
    "GMAIL_GET_PROFILE",
    "GMAIL_LIST_LABELS",
    "GMAIL_LIST_THREADS"
  ]);
  for (const write of [
    "GMAIL_SEND_EMAIL",
    "GMAIL_DELETE_MESSAGE",
    "GMAIL_ARCHIVE_MESSAGE",
    "GMAIL_MOVE_MESSAGE"
  ]) {
    assert.notEqual(classifyTool("gmail", write), "read", write);
    assert.equal(reads.includes(write), false, write);
  }
  const prompt = executionSystemPrompt({ COMPOSIO_TOOLKITS: "gmail" });
  assert.ok(
    prompt.includes("Conservatively classified read actions can run normally")
  );
  assert.ok(prompt.includes("discovered non-destructive write actions"));
  assert.ok(
    prompt.includes(
      "All other writes, destructive actions and unknown actions are blocked."
    )
  );
  assert.ok(prompt.includes("Never paste raw JSON"));
  assert.ok(
    prompt.includes("name the exact action") &&
      prompt.includes("including the app and the specific change")
  );
  assert.ok(prompt.includes("Never call it only 'that action'"));
  assert.ok(prompt.includes("Create a Gmail draft"));
  assert.ok(prompt.includes("Keep the approval request conversational"));
  assert.ok(prompt.includes("count 0"));
  // Approval cards still name the action in plain words.
  assert.equal(
    actionTitle("runAppTool", "GMAIL_SEND_EMAIL"),
    "Change something in Gmail"
  );
  assert.equal(
    actionTitle("runAppTool", "GMAIL_FETCH_EMAILS"),
    "Read information in Gmail"
  );
  assert.equal(
    progressMessage("runAppTool", "GMAIL_CREATE_EMAIL_DRAFT", "running"),
    "Saving your email draft…"
  );
  assert.equal(
    progressMessage("runAppTool", "GMAIL_CREATE_EMAIL_DRAFT", "done"),
    "Saved your email draft"
  );
});

test("other app toolkits are not broken by the Gmail wording", () => {
  assert.equal(appName("SLACK_FETCH_MESSAGES"), "Slack");
  assert.equal(appName("GMAIL_FETCH_EMAILS"), "Gmail");
  assert.equal(appName("not a slug"), null);
  assert.equal(
    progressMessage("runAppTool", "SLACK_FETCH_MESSAGES", "running"),
    "Working in Slack…"
  );
  assert.equal(
    progressMessage("runAppTool", "NOTION_GET_PAGE", "done"),
    "Finished in Notion"
  );
  assert.equal(
    progressMessage("runAppTool", "CUSTOM_READ_THING", "running"),
    "Working in Custom…"
  );
  // Ordinary answer text is unchanged for another app.
  assert.equal(
    cleanAnswer("I found two messages in Slack."),
    "I found two messages in Slack."
  );
});

test("the chat UI source does not render internal names", () => {
  for (const file of ["src/app.tsx", "src/chat-parts.tsx"]) {
    const source = readFileSync(file, "utf8");
    for (const name of ["runAppTool", "searchAppTools", "getAppToolSchemas"]) {
      assert.equal(
        source.includes(name),
        false,
        `${file} must not mention ${name}`
      );
    }
    assert.equal(source.includes("Technical details"), false, file);
  }
});

test("the UI never shows a Reasoning section", () => {
  const app = readFileSync("src/app.tsx", "utf8");
  assert.equal(app.includes('part.type === "reasoning"'), false);
  assert.equal(app.includes("Reasoning"), false);
  assert.equal(app.includes("Thinking..."), false);
  // The render filter hides reasoning for every state, streaming included.
  assert.equal(isVisibleChatPart("reasoning"), false);
  assert.equal(isVisibleChatPart("text"), true);
  assert.equal(isVisibleChatPart("file"), true);
  assert.equal(isVisibleChatPart("tool-runAppTool" as string), true);
});

test("the Automations tab is honest about what it shows", () => {
  const app = readFileSync("src/app.tsx", "utf8");
  // The empty state no longer promises that scheduled tasks appear here.
  assert.equal(app.includes("New automations will show"), false);
  assert.equal(app.includes("No automations yet"), false);
  assert.ok(
    app.includes("Automations aren't listed here yet"),
    "the empty state must say the list is not ready"
  );
  assert.ok(
    app.includes("not\n              shown or managed in this tab yet"),
    "the empty state must say scheduled tasks are not shown here"
  );
  assert.ok(
    app.includes("Scheduled tasks are not listed in this tab yet."),
    "the section description must not overpromise"
  );
  assert.ok(
    app.includes("still run as planned"),
    "the empty state must say chat scheduling still works"
  );
  // Chat scheduling tools are still present and still named in the chat.
  const server = readFileSync("src/server.ts", "utf8");
  for (const tool of [
    "scheduleTask",
    "getScheduledTasks",
    "cancelScheduledTask"
  ]) {
    assert.equal(server.includes(tool), true, tool);
  }
});

test("reasoning is hidden in every message state, answers stay visible", () => {
  const parts = [
    {
      type: "reasoning",
      text: "I will call GMAIL_FETCH_EMAILS",
      state: "streaming"
    },
    { type: "reasoning", text: "Plan: search then read.", state: "done" },
    { type: "text", text: "I found your three latest emails." }
  ];
  const shown = parts
    .filter((part) => isVisibleChatPart(part.type))
    .map((part) => part.text);
  assert.deepEqual(shown, ["I found your three latest emails."]);
  for (const text of shown) {
    assert.equal(hasInternalDetail(text), false);
  }
});
