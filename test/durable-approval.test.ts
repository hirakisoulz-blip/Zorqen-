// Durable, signed approval tests at the real `streamText` lifecycle.
//
// Every test drives the AI SDK exactly as the chat agent does: `streamText`
// with the signed approval secret, the SDK's own approval request, UI
// messages converted by `convertToModelMessages`, and the SDK's approval
// validation before `execute`. Each chat request gets its own execution tool
// and its own durable approval store, over one shared Durable Object storage.
//
// The Composio client is a fake. These tests prove the server logic and the
// SDK signature path, not a real provider account.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  convertToModelMessages,
  streamText,
  type ToolSet,
  type UIMessage
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  DurableWriteApprovalStore,
  approvalStorageKey
} from "../src/approval-store.ts";
import { DiscoveryRegistry, type DiscoveredTool } from "../src/discovery.ts";
import { ExecutionLimiter } from "../src/execution.ts";
import { createExecutionTools } from "../src/execution-tools.ts";
import {
  createFakeClient,
  type FakeAccount,
  type FakeSearchTool
} from "./fake-composio.ts";
import { FakeDurableStorage } from "./fake-durable-storage.ts";

// ── Fixtures ──────────────────────────────────────────────────────────

const USER = "user_one";
const OTHER_USER = "user_two";
/** A test-only signing secret. Never a real secret. */
const SECRET = "test_approval_secret_value_0123456789";

const ACCOUNTS: FakeAccount[] = [
  {
    id: "ca_one",
    userId: `zorqen_${USER}`,
    toolkit: "slack",
    status: "ACTIVE"
  },
  {
    id: "ca_two",
    userId: `zorqen_${OTHER_USER}`,
    toolkit: "slack",
    status: "ACTIVE"
  },
  {
    id: "ca_one_gmail",
    userId: `zorqen_${USER}`,
    toolkit: "gmail",
    status: "ACTIVE"
  },
  {
    id: "ca_two_gmail",
    userId: `zorqen_${OTHER_USER}`,
    toolkit: "gmail",
    status: "ACTIVE"
  }
];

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

/** The parts of a tool the tests may call directly. */
type CallableExecutionTool = {
  execute: (
    input: { toolSlug: string; arguments?: Args },
    options?: { toolCallId?: string }
  ) => Promise<unknown>;
};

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

const TOOLS = [SLACK_SEND, SLACK_UPDATE, GMAIL_READ].map(discovered);

// ── One chat request ─────────────────────────────────────────────────

interface ChatRequestOptions {
  storage: FakeDurableStorage;
  client: ReturnType<typeof createFakeClient>["client"];
  userId?: string;
  /** The signing secret this request is configured with. */
  secret?: string;
  now?: () => number;
}

/**
 * One chat request. It builds a fresh execution tool and a fresh approval
 * store over the shared durable storage, so no in-memory state is reused.
 */
function chatRequest(options: ChatRequestOptions): ToolSet {
  const userId = options.userId ?? USER;
  const registry = new DiscoveryRegistry(userId);
  registry.remember(TOOLS);
  const tools = createExecutionTools({
    env: {
      COMPOSIO_API_KEY: "ak_test_key",
      COMPOSIO_TOOLKITS: "slack,gmail"
    } as unknown as Env,
    clerkUserId: userId,
    registry,
    limiter: new ExecutionLimiter(),
    approvalStore: new DurableWriteApprovalStore({
      storage: options.storage,
      userId,
      ...(options.now ? { now: options.now } : {})
    }),
    ...(options.secret === undefined
      ? {}
      : { toolApprovalSecret: options.secret }),
    createClient: () => options.client
  });
  return tools as unknown as ToolSet;
}

// ── Mock model ────────────────────────────────────────────────────────

type MockOptions = ConstructorParameters<typeof MockLanguageModelV3>[0];

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 }
};

function mockWith(parts: unknown[]): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doStream: {
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        }
      })
    } as unknown as NonNullable<MockOptions>["doStream"]
  });
}

function actionModel(toolCallId: string, toolSlug: string, args: Args) {
  return mockWith([
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId,
      toolName: "runAppTool",
      input: JSON.stringify({ toolSlug, arguments: args })
    },
    { type: "finish", usage: USAGE, finishReason: { unified: "tool-calls" } }
  ]);
}

function textModel(): MockLanguageModelV3 {
  return mockWith([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "text-1" },
    { type: "text-delta", id: "text-1", delta: "Done." },
    { type: "text-end", id: "text-1" },
    { type: "finish", usage: USAGE, finishReason: { unified: "stop" } }
  ]);
}

// ── Lifecycle helpers ────────────────────────────────────────────────

interface ApprovalRequest {
  approvalId: string;
  signature?: string;
}

/** First turn: the SDK may ask for approval. Nothing may execute yet. */
async function askApproval(
  tools: ToolSet,
  secret: string | undefined,
  toolCallId: string,
  toolSlug: string,
  args: Args
): Promise<ApprovalRequest | null> {
  const result = streamText({
    model: actionModel(toolCallId, toolSlug, args),
    tools,
    ...(secret === undefined
      ? {}
      : { experimental_toolApprovalSecret: secret }),
    messages: [{ role: "user", content: "Please do that." }]
  });
  // Read the UI stream, not result.content: this is the exact boundary
  // the browser receives, and the SDK emits the HMAC signature on this chunk.
  const reader = result.toUIMessageStream().getReader();
  let request:
    | { approvalId: string; toolCallId: string; signature?: string }
    | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.type === "tool-approval-request") {
      request = {
        approvalId: value.approvalId,
        toolCallId: value.toolCallId,
        ...(value.signature ? { signature: value.signature } : {})
      };
    }
  }
  if (!request) return null;
  assert.equal(request.toolCallId, toolCallId);
  return { approvalId: request.approvalId, signature: request.signature };
}

interface AnswerOptions {
  toolCallId: string;
  toolSlug: string;
  args: Args;
  approvalId: string;
  /** The signature the browser sends back, if any. */
  signature?: string;
  approved: boolean;
}

interface AnswerResult {
  /** True when the SDK refused the approval or an error stopped the turn. */
  rejected: boolean;
  errors: unknown[];
}

/**
 * Second turn: the user's decision arrives in the message history, exactly
 * as the browser sends it. A rejection, and any signature or approval error,
 * must stop the tool before it runs.
 */
async function answerApproval(
  tools: ToolSet,
  secret: string | undefined,
  options: AnswerOptions
): Promise<AnswerResult> {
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
    ...(secret === undefined
      ? {}
      : { experimental_toolApprovalSecret: secret }),
    onError: (error) => {
      errors.push(error);
    },
    messages
  });
  await result.consumeStream();

  let response: { messages: unknown[] } | null = null;
  try {
    response = await result.response;
  } catch {
    // A rejected signature stops the turn before any model output.
  }
  const denied =
    response !== null &&
    JSON.stringify(response.messages).includes("execution-denied");
  return { rejected: errors.length > 0 || denied, errors };
}

/** Build to a test case: one fake provider, one durable storage. */
function setup(options: { now?: () => number } = {}) {
  const storage = new FakeDurableStorage();
  const { client, calls } = createFakeClient({
    accounts: ACCOUNTS,
    executeResult: { data: { ok: true } }
  });
  const request = (extra: Partial<ChatRequestOptions> = {}) =>
    chatRequest({ storage, client, secret: SECRET, ...options, ...extra });
  return { storage, client, calls, request };
}

// ── Tests ─────────────────────────────────────────────────────────────

test("a signed approval from an earlier request runs the write exactly once", async () => {
  const { storage, calls, request } = setup();
  const args = draftArgs("Hello");

  const ask = await askApproval(
    request(),
    SECRET,
    "call_send",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature, "the SDK must sign the approval");
  assert.equal(calls.create.length, 0);
  assert.equal(calls.execute.length, 0);

  // A separate request builds a new tool and store over the same storage.
  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_send",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, false);
  assert.equal(calls.execute.length, 1);
  assert.deepEqual(calls.execute[0]?.arguments, args);
  // The record was consumed, so a later request has nothing to reuse.
  assert.equal(storage.size, 0);
});

test("a pending approval survives a simulated chat agent restart", async () => {
  const { storage, calls, client, request } = setup();
  const args = draftArgs("After restart");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_restart",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  // The agent is evicted and restarts with only its persisted storage bytes.
  const persisted = new FakeDurableStorage(storage.snapshot());
  const restarted = chatRequest({
    storage: persisted,
    client,
    secret: SECRET
  });
  const answered = await answerApproval(restarted, SECRET, {
    toolCallId: "call_restart",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, false);
  assert.equal(calls.execute.length, 1);
  assert.equal(persisted.size, 0);
});

test("a missing signing secret blocks writes and keeps reads working", async () => {
  const { calls, request } = setup();

  // A write is denied before any provider client or session exists.
  const writeAsk = await askApproval(
    request({ secret: "" }),
    undefined,
    "call_nowrite",
    "GMAIL_CREATE_EMAIL_DRAFT",
    draftArgs("Blocked")
  );
  assert.equal(writeAsk, null, "no approval can be offered without a secret");
  assert.equal(calls.create.length, 0);
  assert.equal(calls.execute.length, 0);

  // A read follows the read policy without a secret.
  const read = streamText({
    model: actionModel("call_read", "GMAIL_FETCH_EMAILS", { query: "inbox" }),
    tools: request({ secret: "" }),
    messages: [{ role: "user", content: "Read it." }]
  });
  await read.consumeStream();
  assert.equal(calls.execute.length, 1);
  assert.equal(calls.execute[0]?.toolSlug, "GMAIL_FETCH_EMAILS");
});

test("missing, empty, whitespace-only and short secrets block writes and keep reads", async () => {
  const args = draftArgs("Blocked");
  const invalidSecrets: Array<{ label: string; secret?: string }> = [
    { label: "missing" },
    { label: "empty", secret: "" },
    { label: "whitespace-only", secret: " \t\n " },
    { label: "short", secret: "s".repeat(31) }
  ];

  for (const { label, secret } of invalidSecrets) {
    const { calls, request } = setup();
    const tools = request({ secret });
    const toolCallId = `call_blocked_${label}`;

    const ask = await askApproval(
      tools,
      secret,
      toolCallId,
      "GMAIL_CREATE_EMAIL_DRAFT",
      args
    );
    assert.equal(ask, null, `${label}: no approval may be offered`);
    assert.equal(calls.create.length, 0, `${label}: no provider session`);
    assert.equal(calls.execute.length, 0, `${label}: no write may run`);

    // Even a direct tool call cannot run the write without a strong secret.
    const refused = await (
      tools.runAppTool as unknown as CallableExecutionTool
    ).execute(
      { toolSlug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: args },
      { toolCallId }
    );
    assert.equal(
      (refused as { error?: string }).error,
      "not_allowed_action",
      `${label}: execute must refuse the write`
    );
    assert.equal(calls.create.length, 0, `${label}: still no provider session`);
    assert.equal(calls.execute.length, 0, `${label}: still no write`);

    // A safe read follows the read policy with the same weak secret.
    const read = streamText({
      model: actionModel(`read_${label}`, "GMAIL_FETCH_EMAILS", {
        query: "inbox"
      }),
      tools,
      messages: [{ role: "user", content: "Read it." }]
    });
    await read.consumeStream();
    assert.equal(calls.execute.length, 1, `${label}: safe reads still run`);
    assert.equal(calls.execute[0]?.toolSlug, "GMAIL_FETCH_EMAILS");
  }
});

test("a 32-character non-whitespace secret enables the signed write", async () => {
  const secret = "s".repeat(32);
  const args = draftArgs("Allowed");
  const { storage, calls, request } = setup();
  const tools = request({ secret });

  const ask = await askApproval(
    tools,
    secret,
    "call_valid_32",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask, "a valid secret must offer approval");
  assert.ok(ask.signature, "the SDK must sign the approval");

  const answered = await answerApproval(request({ secret }), secret, {
    toolCallId: "call_valid_32",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, false);
  assert.equal(calls.execute.length, 1);
  assert.equal(storage.size, 0, "the approval was consumed exactly once");
});

test("an unsigned approval is rejected when the server has a secret", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Unsigned");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_unsigned",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_unsigned",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
  assert.equal(calls.create.length, 0);
});

test("a tampered signature is rejected", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Tampered");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_tampered",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const firstCharacter = ask.signature[0] === "A" ? "B" : "A";
  const tampered = firstCharacter + ask.signature.slice(1);
  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_tampered",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: tampered,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
  assert.equal(calls.create.length, 0);
});

test("changed arguments after approval are rejected", async () => {
  const { calls, request } = setup();
  const ask = await askApproval(
    request(),
    SECRET,
    "call_changed_args",
    "GMAIL_CREATE_EMAIL_DRAFT",
    draftArgs("Approved text")
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_changed_args",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: draftArgs("Different text"),
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
});

test("a changed action after approval is rejected", async () => {
  const { calls, request } = setup();
  const ask = await askApproval(
    request(),
    SECRET,
    "call_changed_action",
    "GMAIL_CREATE_EMAIL_DRAFT",
    draftArgs("Approved")
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_changed_action",
    toolSlug: "GMAIL_SEND_EMAIL",
    args: draftArgs("Changed"),
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
});

test("a changed tool-call ID is rejected", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Approved");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_original",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_other",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
});

test("a replayed approval is rejected after one use", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Once");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_replay",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const first = await answerApproval(request(), SECRET, {
    toolCallId: "call_replay",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });
  assert.equal(first.rejected, false);
  assert.equal(calls.execute.length, 1);

  const replay = await answerApproval(request(), SECRET, {
    toolCallId: "call_replay",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });
  assert.equal(replay.rejected, true);
  assert.equal(calls.execute.length, 1);
});

test("an expired approval is rejected", async () => {
  let clock = 1_000_000;
  const { calls, request } = setup({ now: () => clock });
  const args = draftArgs("Late");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_expired",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  clock += 10 * 60_000 + 1;
  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_expired",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
});

test("a rejected approval never executes", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Do not send");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_rejected",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_rejected",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: false
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
  assert.equal(calls.create.length, 0);
});

test("concurrent requests cannot consume one approval twice", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Concurrent");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_race",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  const options = {
    toolCallId: "call_race",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  };
  const [first, second] = await Promise.all([
    answerApproval(request(), SECRET, options),
    answerApproval(request(), SECRET, options)
  ]);

  assert.equal(calls.execute.length, 1);
  assert.equal(
    Number(!first.rejected) + Number(!second.rejected),
    1,
    "exactly one concurrent approval response must succeed"
  );
});

test("an approval cannot cross user boundaries", async () => {
  const { storage, calls, request } = setup();
  const args = draftArgs("Mine");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_cross_user",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  // Another user, on the same storage, holds a validly signed approval.
  const answered = await answerApproval(
    request({ userId: OTHER_USER }),
    SECRET,
    {
      toolCallId: "call_cross_user",
      toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
      args,
      approvalId: ask.approvalId,
      signature: ask.signature,
      approved: true
    }
  );

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);

  // The record belongs to the first user and can still run there.
  const ownerStore = new DurableWriteApprovalStore({
    storage,
    userId: USER
  });
  const otherStore = new DurableWriteApprovalStore({
    storage,
    userId: OTHER_USER
  });
  const record = await storage.get<{ binding: string }>(
    approvalStorageKey(USER, "call_cross_user")
  );
  assert.ok(record);
  assert.equal(
    await otherStore.consume("call_cross_user", record.binding),
    false
  );
  assert.equal(
    await ownerStore.consume("call_cross_user", record.binding),
    true
  );
});

test("inconsistent stored state fails closed", async () => {
  const { storage, calls, request } = setup();
  const args = draftArgs("Corrupt");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_corrupt",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);

  // A malformed record with the right key must never authorize a write.
  const key = approvalStorageKey(USER, "call_corrupt");
  const record = await storage.get<{ binding: string }>(key);
  assert.ok(record);
  await storage.put(key, {
    version: 99,
    userId: USER,
    toolCallId: "call_corrupt",
    binding: record.binding,
    createdAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER
  });

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_corrupt",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args,
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });

  assert.equal(answered.rejected, true);
  assert.equal(calls.execute.length, 0);
});

test("no Composio session exists before approval validation", async () => {
  const { calls, request } = setup();
  const args = draftArgs("Not yet");
  const ask = await askApproval(
    request(),
    SECRET,
    "call_order",
    "GMAIL_CREATE_EMAIL_DRAFT",
    args
  );
  assert.ok(ask);
  assert.ok(ask.signature);
  assert.equal(calls.create.length, 0, "no session at the approval request");

  const answered = await answerApproval(request(), SECRET, {
    toolCallId: "call_order",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    args: draftArgs("Changed"),
    approvalId: ask.approvalId,
    signature: ask.signature,
    approved: true
  });
  assert.equal(answered.rejected, true);
  assert.equal(calls.create.length, 0, "no session for a rejected approval");
  assert.equal(calls.execute.length, 0);
});

test("duplicate approval requests do not extend the original expiry", async () => {
  let clock = 1_000_000;
  const storage = new FakeDurableStorage();
  const store = new DurableWriteApprovalStore({
    storage,
    userId: USER,
    now: () => clock
  });

  assert.equal(await store.request("call_fixed_expiry", "same-action"), true);

  // A duplicate request near expiry must not reset the original 10-minute TTL.
  clock += 9 * 60_000;
  assert.equal(await store.request("call_fixed_expiry", "same-action"), true);

  clock += 60_001;
  assert.equal(await store.consume("call_fixed_expiry", "same-action"), false);
  assert.equal(storage.size, 0);
});
