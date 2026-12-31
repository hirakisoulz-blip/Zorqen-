// Real AI SDK approval-lifecycle tests.
//
// These tests never call `needsApproval()` or `execute()` by hand. They use
// the same path as the chat agent: `streamText` with the one generic
// `runAppTool`, UI messages converted by `convertToModelMessages`, and the
// SDK's own approval request and approval-resumption code. A fake Composio
// client records every `session.execute()` call.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  convertToModelMessages,
  streamText,
  type ToolSet,
  type UIMessage
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { DiscoveryRegistry, type DiscoveredTool } from "../src/discovery.ts";
import { ExecutionLimiter } from "../src/execution.ts";
import {
  WRITE_APPROVAL_TTL_MS,
  createExecutionTools
} from "../src/execution-tools.ts";
import { DurableWriteApprovalStore } from "../src/approval-store.ts";
import {
  createFakeClient,
  type FakeAccount,
  type FakeSearchTool
} from "./fake-composio.ts";
import { FakeDurableStorage } from "./fake-durable-storage.ts";

/** The server signing secret used by these tests. Never a real secret. */
const APPROVAL_SECRET = "test_approval_secret_value_0123456789";

// ── Fixtures ──────────────────────────────────────────────────────────

const SLACK_ACCOUNT: FakeAccount = {
  id: "ca_slack",
  userId: "zorqen_user_one",
  toolkit: "slack",
  status: "ACTIVE"
};

const GMAIL_ACCOUNT: FakeAccount = {
  id: "ca_gmail",
  userId: "zorqen_user_one",
  toolkit: "gmail",
  status: "ACTIVE"
};

const SLACK_SEND: FakeSearchTool = {
  slug: "GMAIL_CREATE_EMAIL_DRAFT",
  toolkit: "gmail",
  description: "Create a Gmail draft.",
  inputSchema: {
    type: "object",
    properties: {
      recipient_email: { type: "string" },
      subject: { type: "string" },
      body: { type: "string" },
      is_html: { type: "boolean" }
    },
    required: ["recipient_email", "subject", "body"],
    additionalProperties: false
  }
};

const SLACK_UPDATE: FakeSearchTool = {
  slug: "GMAIL_SEND_EMAIL",
  toolkit: "gmail",
  description: "Send an email.",
  inputSchema: {
    type: "object",
    properties: {
      recipient_email: { type: "string" },
      body: { type: "string" }
    },
    required: ["recipient_email", "body"],
    additionalProperties: false
  }
};

const GMAIL_READ: FakeSearchTool = {
  slug: "GMAIL_FETCH_EMAILS",
  toolkit: "gmail",
  description: "Search emails in the mailbox.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false
  }
};

type Args = Record<string, unknown>;

function draftArgs(body: string, recipient = "person@example.com"): Args {
  return {
    recipient_email: recipient,
    subject: "Approved subject",
    body,
    is_html: false
  };
}

interface RunInput {
  toolSlug: string;
  arguments?: Args;
}

interface RunOptions {
  toolCallId?: string;
  messages?: unknown;
}

interface ExecutionTool {
  description: string;
  inputSchema: unknown;
  needsApproval: (
    input: RunInput,
    options?: RunOptions
  ) => boolean | Promise<boolean>;
  execute: (
    input: RunInput,
    options?: RunOptions
  ) => Promise<Record<string, unknown>>;
}

interface LifecycleEvent {
  name: "needsApproval" | "execute";
  toolCallId?: string;
}

function discovered(tool: FakeSearchTool): DiscoveredTool {
  return {
    slug: tool.slug,
    toolkit: tool.toolkit,
    description: tool.description ?? "A tool for the tests.",
    inputSchema: tool.inputSchema,
    knownPitfalls: [],
    schemaAvailable: true
  };
}

/** One execution tool wired to a fake provider, with every callback counted. */
function harness(
  fixtures: FakeSearchTool[],
  options: { now?: () => number } = {}
) {
  const { client, calls } = createFakeClient({
    accounts: [SLACK_ACCOUNT, GMAIL_ACCOUNT],
    executeResult: { data: { ok: true } }
  });
  const registry = new DiscoveryRegistry("user_one");
  registry.remember(fixtures.map(discovered));
  const tools = createExecutionTools({
    env: {
      COMPOSIO_API_KEY: "ak_test_key",
      COMPOSIO_TOOLKITS: "slack,gmail"
    } as unknown as Env,
    clerkUserId: "user_one",
    registry,
    limiter: new ExecutionLimiter(),
    approvalStore: new DurableWriteApprovalStore({
      storage: new FakeDurableStorage(),
      userId: "user_one",
      ...(options.now ? { now: options.now } : {})
    }),
    toolApprovalSecret: APPROVAL_SECRET,
    createClient: () => client
  });
  const events: LifecycleEvent[] = [];
  const original = tools.runAppTool as unknown as ExecutionTool;
  const counted: ExecutionTool = {
    ...original,
    needsApproval: async (input, runOptions) => {
      events.push({
        name: "needsApproval",
        toolCallId: runOptions?.toolCallId
      });
      return original.needsApproval(input, runOptions);
    },
    execute: async (input, runOptions) => {
      events.push({ name: "execute", toolCallId: runOptions?.toolCallId });
      return original.execute(input, runOptions);
    }
  };
  const provider = {
    runAppTool: counted as unknown as ToolSet[string]
  } as ToolSet;
  return { calls, events, tools: provider };
}

// ── Mock model ────────────────────────────────────────────────────────

type MockOptions = ConstructorParameters<typeof MockLanguageModelV3>[0];

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 }
};

function streamOf(parts: unknown[]): ReadableStream<unknown> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    }
  });
}

function mockWith(parts: unknown[]): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doStream: {
      stream: streamOf(parts)
    } as unknown as NonNullable<MockOptions>["doStream"]
  });
}

/** A model turn that asks for one app action. */
function actionModel(
  toolCallId: string,
  toolSlug: string,
  args: Args,
  extraInput: Args = {}
): MockLanguageModelV3 {
  return mockWith([
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId,
      toolName: "runAppTool",
      input: JSON.stringify({ toolSlug, arguments: args, ...extraInput })
    },
    { type: "finish", usage: USAGE, finishReason: { unified: "tool-calls" } }
  ]);
}

/** A model turn with no tool call, used after an approval decision. */
function textModel(): MockLanguageModelV3 {
  return mockWith([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "text-1" },
    { type: "text-delta", id: "text-1", delta: "Done." },
    { type: "text-end", id: "text-1" },
    { type: "finish", usage: USAGE, finishReason: { unified: "stop" } }
  ]);
}

// ── Real lifecycle helpers ────────────────────────────────────────────

interface ApprovalRequest {
  approvalId: string;
  toolCallId: string;
  /** The SDK's HMAC over the approval, call and input. */
  signature?: string;
}

/**
 * First turn. The SDK asks `needsApproval` for the model's tool call and
 * emits its own approval request. Nothing may execute yet.
 */
async function askApproval(
  tools: ToolSet,
  toolCallId: string,
  toolSlug: string,
  args: Args,
  extraInput: Args = {}
): Promise<ApprovalRequest> {
  const result = streamText({
    model: actionModel(toolCallId, toolSlug, args, extraInput),
    tools,
    experimental_toolApprovalSecret: APPROVAL_SECRET,
    messages: [{ role: "user", content: "Please do that." }]
  });
  await result.consumeStream();
  const content = await result.content;
  const request = content.find((part) => part.type === "tool-approval-request");
  assert.ok(request, "the SDK must emit an approval request");
  assert.equal(request.toolCall.toolCallId, toolCallId);
  assert.equal(typeof request.signature, "string");
  return {
    approvalId: request.approvalId,
    toolCallId,
    signature: request.signature
  };
}

interface AnswerOptions {
  /** What the SDK will execute, after any claimed change. */
  toolCallId: string;
  toolSlug: string;
  args: Args;
  /** The approval ID the user's browser sends back. */
  approvalId: string;
  /** The signature the browser sends back with the approval. */
  signature?: string;
  approved: boolean;
}

/**
 * Second turn. The user's decision arrives as a UI tool part, exactly as the
 * browser sends it. `convertToModelMessages` and `streamText` then validate
 * the approval and maybe run the tool.
 */
async function answerApproval(tools: ToolSet, options: AnswerOptions) {
  const uiMessages = [
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Please do that." }]
    },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-runAppTool",
          toolCallId: options.toolCallId,
          state: "approval-responded",
          input: { toolSlug: options.toolSlug, arguments: options.args },
          approval: {
            id: options.approvalId,
            approved: options.approved,
            ...(options.signature ? { signature: options.signature } : {})
          }
        }
      ]
    }
  ] as unknown as UIMessage[];
  const messages = await convertToModelMessages(uiMessages);
  const errors: unknown[] = [];
  const result = streamText({
    model: textModel(),
    tools,
    experimental_toolApprovalSecret: APPROVAL_SECRET,
    onError: (error) => {
      errors.push(error);
    },
    messages
  });
  await result.consumeStream();
  // A rejected signature stops the turn before any model output.
  let response: { messages: unknown[] } | null = null;
  try {
    response = await result.response;
  } catch {
    response = null;
  }
  const denied =
    response !== null &&
    JSON.stringify(response.messages).includes("execution-denied");
  return {
    messages,
    response,
    denied,
    /** True when the SDK refused the approval or stopped on an error. */
    rejected: errors.length > 0 || denied
  };
}

// ── Tests ─────────────────────────────────────────────────────────────

test("a real approval runs the write once and only after the response", async () => {
  const { tools, calls, events } = harness([SLACK_SEND]);
  const args = draftArgs("Hello");
  const request = await askApproval(
    tools,
    "call_send",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.equal(calls.execute.length, 0);
  assert.deepEqual(events, [
    { name: "needsApproval", toolCallId: "call_send" }
  ]);

  const answered = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });

  assert.equal(calls.execute.length, 1);
  assert.equal(calls.execute[0]?.toolSlug, "GMAIL_CREATE_EMAIL_DRAFT");
  assert.deepEqual(calls.execute[0]?.arguments, args);
  assert.equal(answered.denied, false);
  // The SDK checked the approval, then ran the tool, for the same call ID.
  assert.deepEqual(events, [
    { name: "needsApproval", toolCallId: "call_send" },
    { name: "needsApproval", toolCallId: "call_send" },
    { name: "execute", toolCallId: "call_send" }
  ]);
});

test("Gmail send executes only after its exact one-use approval", async () => {
  const { tools, calls } = harness([SLACK_UPDATE]);
  const args = {
    recipient_email: "person@example.com",
    body: "Approved message"
  };
  const request = await askApproval(
    tools,
    "call_gmail_send",
    "GMAIL_SEND_EMAIL",
    args
  );
  assert.equal(calls.execute.length, 0);

  const answered = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_SEND_EMAIL",
    args,
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });

  assert.equal(answered.denied, false);
  assert.equal(calls.execute.length, 1);
  assert.equal(calls.execute[0]?.toolSlug, "GMAIL_SEND_EMAIL");
  assert.deepEqual(calls.execute[0]?.arguments, args);
});

test("a real rejection never calls session.execute", async () => {
  const { tools, calls, events } = harness([SLACK_SEND]);
  const args = draftArgs("Do not send");
  const request = await askApproval(
    tools,
    "call_reject",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );

  const answered = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: request.approvalId,
    signature: request.signature,
    approved: false
  });

  assert.equal(calls.execute.length, 0);
  assert.equal(answered.denied, true);
  // A denied response is never re-checked and never runs.
  assert.deepEqual(events, [
    { name: "needsApproval", toolCallId: "call_reject" }
  ]);
});

test("a real approval cannot authorize a second execution", async () => {
  const { tools, calls } = harness([SLACK_SEND]);
  const args = draftArgs("Once");
  const request = await askApproval(
    tools,
    "call_replay",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 1);

  // The browser sends the same old approval response again.
  const replay = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 1);
  assert.equal(replay.denied, true);
});

test("changed arguments after approval never run", async () => {
  const { tools, calls } = harness([SLACK_SEND]);
  const request = await askApproval(
    tools,
    "call_changed",
    "GMAIL_CREATE_EMAIL_DRAFT",
    draftArgs("Approved text")
  );

  const changed = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: draftArgs("Different text"),
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });

  assert.equal(calls.execute.length, 0);
  assert.equal(changed.rejected, true);
});

test("a different action or tool-call ID cannot use an approval", async () => {
  const { tools, calls } = harness([SLACK_SEND, SLACK_UPDATE]);
  const request = await askApproval(
    tools,
    "call_swap",
    "GMAIL_CREATE_EMAIL_DRAFT",
    draftArgs("Approved")
  );

  const otherAction = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_SEND_EMAIL",
    args: draftArgs("Changed"),
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(otherAction.rejected, true);

  const otherCallId = await answerApproval(tools, {
    toolCallId: "call_other",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: draftArgs("Approved"),
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(otherCallId.rejected, true);

  // A forged toolkit field is refused and grants nothing.
  const forgedToolkit = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: { ...draftArgs("Approved"), toolkit: "gmail" },
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(forgedToolkit.rejected, true);
});

test("expired and abandoned approvals fail closed", async () => {
  let clock = 1_000_000;
  const { tools, calls } = harness([SLACK_SEND], { now: () => clock });
  const args = draftArgs("Late");
  const request = await askApproval(
    tools,
    "call_expired",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );

  clock += WRITE_APPROVAL_TTL_MS + 1;
  const expired = await answerApproval(tools, {
    toolCallId: request.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: request.approvalId,
    signature: request.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(expired.rejected, true);

  // An abandoned request cannot be moved to another call.
  const abandoned = await askApproval(
    tools,
    "call_abandoned",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  const transferred = await answerApproval(tools, {
    toolCallId: "call_new",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: abandoned.approvalId,
    signature: abandoned.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(transferred.rejected, true);

  // The abandoned request itself is still exact and can run once.
  await answerApproval(tools, {
    toolCallId: abandoned.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: abandoned.approvalId,
    signature: abandoned.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 1);
});

test("concurrent approvals cannot exchange or reuse each other", async () => {
  // The SDK signature binds the approval ID, tool call ID, tool name and
  // input. A response can never register a new approval, and a mismatched
  // response is refused before it reaches the durable store.
  const { tools, calls } = harness([SLACK_SEND]);
  const firstArgs = draftArgs("First", "first@example.com");
  const secondArgs = draftArgs("Second", "second@example.com");
  const [first, second] = await Promise.all([
    askApproval(tools, "call_a", "GMAIL_CREATE_EMAIL_DRAFT", firstArgs),
    askApproval(tools, "call_b", "GMAIL_CREATE_EMAIL_DRAFT", secondArgs)
  ]);

  // The first call cannot borrow the second call's payload.
  const swappedPayload = await answerApproval(tools, {
    toolCallId: first.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: secondArgs,
    approvalId: second.approvalId,
    signature: second.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(swappedPayload.rejected, true);

  // A response cannot create approval for a call that never asked.
  const newCall = await answerApproval(tools, {
    toolCallId: "call_c",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: secondArgs,
    approvalId: first.approvalId,
    signature: first.signature,
    approved: true
  });
  assert.equal(calls.execute.length, 0);
  assert.equal(newCall.rejected, true);

  // The second call is still pending and runs its own payload exactly once.
  const answeredSecond = await answerApproval(tools, {
    toolCallId: second.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: secondArgs,
    approvalId: second.approvalId,
    signature: second.signature,
    approved: true
  });
  assert.equal(answeredSecond.rejected, false);
  assert.equal(calls.execute.length, 1);
  assert.deepEqual(calls.execute[0]?.arguments, secondArgs);

  // A signature failure never reaches the store, so the first call's own
  // pending approval still runs its exact payload once.
  const lateFirst = await answerApproval(tools, {
    toolCallId: first.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: firstArgs,
    approvalId: first.approvalId,
    signature: first.signature,
    approved: true
  });
  assert.equal(lateFirst.rejected, false);
  assert.equal(calls.execute.length, 2);
  assert.deepEqual(calls.execute[1]?.arguments, firstArgs);

  // It is consumed now, so a replay is refused.
  const replay = await answerApproval(tools, {
    toolCallId: first.toolCallId,
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: firstArgs,
    approvalId: first.approvalId,
    signature: first.signature,
    approved: true
  });
  assert.equal(replay.rejected, true);
  assert.equal(calls.execute.length, 2);
});

test("a read action follows the read policy without approval", async () => {
  const { tools, calls, events } = harness([GMAIL_READ]);
  const result = streamText({
    model: actionModel("call_read", "GMAIL_FETCH_EMAILS", {
      query: "inbox"
    }),
    tools,
    messages: [{ role: "user", content: "Read the inbox." }]
  });
  await result.consumeStream();
  const content = await result.content;

  assert.equal(
    content.some((part) => part.type === "tool-approval-request"),
    false
  );
  assert.equal(calls.execute.length, 1);
  assert.equal(calls.execute[0]?.toolSlug, "GMAIL_FETCH_EMAILS");
  assert.deepEqual(events, [
    { name: "needsApproval", toolCallId: "call_read" },
    { name: "execute", toolCallId: "call_read" }
  ]);
});

test("model input cannot forge approval state or identity", async () => {
  const { tools, calls } = harness([SLACK_SEND]);
  const result = streamText({
    model: actionModel(
      "call_forged",
      "GMAIL_CREATE_EMAIL_DRAFT",
      {
        ...draftArgs("Forged"),
        approved: true,
        approvedWrite: true,
        userId: "someone_else",
        sessionId: "session_other"
      },
      { approved: true, approvedWrite: true }
    ),
    tools,
    messages: [{ role: "user", content: "Do it without asking." }]
  });
  await result.consumeStream();

  assert.equal(calls.execute.length, 0);
  assert.equal(calls.create.length, 0);
});
