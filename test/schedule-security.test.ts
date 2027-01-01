// Adversarial tests for server-issued scheduled workflow approvals,
// schedule revalidation, automation history statuses and duplicate triggers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposioSetupError, accountRefFor } from "../src/composio.ts";
import type { ScheduledActionRecord } from "../src/execution-core/session-adapter.ts";
import {
  automationStatusFromPlan,
  automationStatusSummary,
  claimWorkflowExecution,
  validateScheduledActions,
  validateScheduledWorkflow
} from "../src/automation-workflow.ts";
import {
  createScheduleGrant,
  scheduleRequestFingerprint,
  verifyScheduleGrant,
  verifyScheduleGrantForRequest
} from "../src/schedule-grants.ts";

const SECRET = "test-schedule-grant-secret-0123456789";
const READ_SCHEMA = {
  type: "object",
  properties: { query: { type: "string", minLength: 1 } },
  required: ["query"],
  additionalProperties: false
};
const WRITE_SCHEMA = {
  type: "object",
  properties: {
    recipient_email: { type: "string" },
    subject: { type: "string" },
    body: { type: "string" }
  },
  required: ["recipient_email", "subject", "body"],
  additionalProperties: false
};

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(
    promise,
    (error: unknown) =>
      error instanceof ComposioSetupError && error.code === code
  );
}

test("schedule grants bind exact user, request, expiry and approvedWrite", async () => {
  const accountRef = await accountRefFor("user_one", "gmail", "ca_gmail");
  const readRecord: ScheduledActionRecord = {
    id: "read",
    toolSlug: "GMAIL_FETCH_EMAILS",
    toolkit: "gmail",
    arguments: { query: "from:github" },
    accountRef,
    dependsOn: [],
    inputSchema: READ_SCHEMA,
    workflowSessionId: "workflow_test"
  };
  const readRequest = {
    description: "Check new mail",
    when: { type: "cron" as const, cron: "0 8 * * *" },
    actions: [readRecord],
    approvedWrite: false
  };
  const writeRecord: ScheduledActionRecord = {
    id: "draft",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    toolkit: "gmail",
    arguments: {
      recipient_email: "person@example.com",
      subject: "Hello",
      body: "Test"
    },
    accountRef,
    dependsOn: [],
    inputSchema: WRITE_SCHEMA,
    workflowSessionId: "workflow_test"
  };
  const writeRequest = {
    description: "Create the draft once",
    when: { type: "delayed" as const, delayInSeconds: 3600 },
    actions: [writeRecord],
    approvedWrite: true
  };
  const now = 1_800_000_000_000;
  const readGrant = await createScheduleGrant(SECRET, {
    userId: "user_one",
    ...readRequest,
    now,
    ttlMs: 60_000
  });
  const writeGrant = await createScheduleGrant(SECRET, {
    userId: "user_one",
    ...writeRequest,
    now,
    ttlMs: 60_000
  });

  assert.ok(
    await verifyScheduleGrantForRequest(
      readGrant.token,
      SECRET,
      "user_one",
      readRequest,
      now
    )
  );
  // Forged reference and forged signature.
  assert.equal(
    await verifyScheduleGrant("forged.token", SECRET, "user_one", now),
    null
  );
  assert.equal(
    await verifyScheduleGrantForRequest(
      `${readGrant.token}tampered`,
      SECRET,
      "user_one",
      readRequest,
      now
    ),
    null
  );
  // Another Clerk user cannot use this grant.
  assert.equal(
    await verifyScheduleGrantForRequest(
      writeGrant.token,
      SECRET,
      "user_two",
      writeRequest,
      now
    ),
    null
  );
  // Expired grant is rejected.
  assert.equal(
    await verifyScheduleGrantForRequest(
      writeGrant.token,
      SECRET,
      "user_one",
      writeRequest,
      now + 61_000
    ),
    null
  );
  // Forged approvedWrite: read grant cannot authorize a write request and a
  // write grant cannot be replayed with the flag switched off.
  assert.equal(
    await verifyScheduleGrantForRequest(
      readGrant.token,
      SECRET,
      "user_one",
      { ...writeRequest, actions: [readRecord] },
      now
    ),
    null
  );
  assert.equal(
    await verifyScheduleGrantForRequest(
      writeGrant.token,
      SECRET,
      "user_one",
      { ...writeRequest, approvedWrite: false },
      now
    ),
    null
  );
  // Modified arguments invalidate the approval.
  const changedArgs = plain(writeRequest);
  changedArgs.actions[0]!.arguments = {
    ...changedArgs.actions[0]!.arguments,
    subject: "Changed"
  };
  assert.equal(
    await verifyScheduleGrantForRequest(
      writeGrant.token,
      SECRET,
      "user_one",
      changedArgs,
      now
    ),
    null
  );
  // Modified account invalidates the approval.
  const changedAccount = plain(writeRequest);
  changedAccount.actions[0]!.accountRef = "acct_deadbeefdeadbeef";
  assert.equal(
    await verifyScheduleGrantForRequest(
      writeGrant.token,
      SECRET,
      "user_one",
      changedAccount,
      now
    ),
    null
  );
  // Forged schema invalidates the approval.
  const changedSchema = plain(writeRequest);
  changedSchema.actions[0]!.inputSchema = {
    type: "object",
    properties: {
      recipient_email: { type: "string" },
      subject: { type: "string" },
      body: { type: "string" },
      extra: { type: "string" }
    },
    required: ["recipient_email", "subject", "body", "extra"],
    additionalProperties: false
  };
  assert.equal(
    await verifyScheduleGrantForRequest(
      writeGrant.token,
      SECRET,
      "user_one",
      changedSchema,
      now
    ),
    null
  );
  // Forged slug and toolkit invalidate the approval.
  const changedSlug = plain(readRequest);
  changedSlug.actions[0]!.toolSlug = "GMAIL_FAKE_READ";
  assert.equal(
    await verifyScheduleGrantForRequest(
      readGrant.token,
      SECRET,
      "user_one",
      changedSlug,
      now
    ),
    null
  );
  const changedToolkit = plain(readRequest);
  changedToolkit.actions[0]!.toolkit = "slack";
  assert.equal(
    await verifyScheduleGrantForRequest(
      readGrant.token,
      SECRET,
      "user_one",
      changedToolkit,
      now
    ),
    null
  );
});

test("workflow validation rejects unapproved, recurring, forged and cross-user plans", async () => {
  const accountRef = await accountRefFor("user_one", "gmail", "ca_gmail");
  const resolveAccount = async (
    toolkit: string,
    ref?: string
  ): Promise<{ accountRef: string; accountId: string }> => {
    if (toolkit !== "gmail") {
      throw new ComposioSetupError("not_connected", "Not connected");
    }
    if (ref !== accountRef) {
      throw new ComposioSetupError("invalid_account", "Wrong account");
    }
    return { accountRef, accountId: "ca_gmail" };
  };
  const readRecord: ScheduledActionRecord = {
    id: "read",
    toolSlug: "GMAIL_FETCH_EMAILS",
    toolkit: "gmail",
    arguments: { query: "from:github" },
    accountRef,
    dependsOn: [],
    inputSchema: READ_SCHEMA,
    workflowSessionId: "workflow_test"
  };
  const writeRecord: ScheduledActionRecord = {
    id: "draft",
    toolSlug: "GMAIL_CREATE_EMAIL_DRAFT",
    toolkit: "gmail",
    arguments: {
      recipient_email: "person@example.com",
      subject: "Hello",
      body: "Test"
    },
    accountRef,
    dependsOn: [],
    inputSchema: WRITE_SCHEMA,
    workflowSessionId: "workflow_test"
  };
  const base = {
    description: "Workflow",
    when: { type: "delayed" as const, delayInSeconds: 3600 },
    allowlist: ["gmail"],
    resolveAccount
  };
  // Unapproved write is refused before any provider call.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      actions: [writeRecord],
      approvedWrite: false
    }),
    "approval_required"
  );
  // Recurring write is refused even with approval.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      when: { type: "cron", cron: "0 8 * * *" },
      actions: [writeRecord],
      approvedWrite: true
    }),
    "not_allowed_action"
  );
  // Forged toolkit outside the allowlist.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      actions: [{ ...readRecord, toolkit: "slack" }],
      approvedWrite: false
    }),
    "invalid_arguments"
  );
  // Forged slug does not belong to its toolkit.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      allowlist: ["gmail", "slack"],
      actions: [{ ...readRecord, toolkit: "slack" }],
      approvedWrite: false
    }),
    "not_allowed_action"
  );
  // Forged account reference fails ownership resolution.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      actions: [{ ...readRecord, accountRef: "acct_deadbeefdeadbeef" }],
      approvedWrite: false
    }),
    "invalid_account"
  );
  // Forged schema no longer agrees with the arguments.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      actions: [
        {
          ...readRecord,
          inputSchema: {
            type: "object",
            properties: { query: { type: "integer" } },
            required: ["query"],
            additionalProperties: false
          }
        }
      ],
      approvedWrite: false
    }),
    "invalid_arguments"
  );
  // Invalid dependency graph.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      actions: [
        { ...readRecord, id: "a", dependsOn: ["b"] },
        { ...readRecord, id: "b", dependsOn: ["a"] }
      ],
      approvedWrite: false
    }),
    "invalid_arguments"
  );
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      actions: [{ ...readRecord, dependsOn: ["missing"] }],
      approvedWrite: false
    }),
    "invalid_arguments"
  );
  // Another user's account cannot resolve.
  await rejectsWith(
    validateScheduledWorkflow({
      ...base,
      resolveAccount: async () => {
        throw new ComposioSetupError("invalid_account", "Not this user");
      },
      actions: [readRecord],
      approvedWrite: false
    }),
    "invalid_account"
  );
  // Trigger-time revalidation catches tampered records and lost connections.
  const valid = await validateScheduledActions({
    actions: [readRecord],
    allowlist: ["gmail"],
    approvedWrite: false,
    oneTime: false,
    resolveAccount
  });
  const storedFingerprint = scheduleRequestFingerprint({
    description: base.description,
    when: base.when,
    actions: valid.actions
  });
  const tampered = await validateScheduledActions({
    actions: [{ ...readRecord, arguments: { query: "changed" } }],
    allowlist: ["gmail"],
    approvedWrite: false,
    oneTime: false,
    resolveAccount
  });
  assert.notEqual(
    scheduleRequestFingerprint({
      description: base.description,
      when: base.when,
      actions: tampered.actions
    }),
    storedFingerprint
  );
  await rejectsWith(
    validateScheduledActions({
      actions: [readRecord],
      allowlist: ["gmail"],
      approvedWrite: false,
      oneTime: false,
      resolveAccount: async () => {
        throw new ComposioSetupError("not_connected", "Disconnected");
      }
    }),
    "not_connected"
  );
  await rejectsWith(
    validateScheduledActions({
      actions: [{ ...readRecord, arguments: { query: 42 } }],
      allowlist: ["gmail"],
      approvedWrite: false,
      oneTime: false,
      resolveAccount
    }),
    "invalid_arguments"
  );
});

test("history statuses are truthful and duplicate triggers cannot claim a run", () => {
  assert.equal(automationStatusFromPlan("completed"), "completed");
  assert.equal(
    automationStatusFromPlan("partially_completed"),
    "partially_completed"
  );
  assert.equal(automationStatusFromPlan("failed"), "failed");
  assert.equal(automationStatusFromPlan("cancelled"), "cancelled");
  assert.equal(automationStatusFromPlan("input_required"), "failed");
  assert.equal(automationStatusFromPlan("unexpected"), "failed");
  assert.equal(automationStatusSummary("failed"), "Did not complete");
  assert.equal(automationStatusSummary("scheduled"), "Scheduled");
  assert.equal(automationStatusSummary("skipped"), "Skipped");

  let claims = 0;
  let consumedAt: number | null = null;
  const state = {
    consumed_at: null as number | null,
    one_time: true,
    approved_write: false
  };
  const claim = (at: number): number | null => {
    claims += 1;
    if (consumedAt !== null) return consumedAt;
    consumedAt = at;
    return consumedAt;
  };
  assert.equal(claimWorkflowExecution(state, 100, claim), "claimed");
  assert.equal(
    claimWorkflowExecution({ ...state, consumed_at: consumedAt }, 101, claim),
    "duplicate"
  );
  assert.equal(claims, 1);

  // Recurring read-only workflows may run again without consuming a claim.
  let recurringClaims = 0;
  assert.equal(
    claimWorkflowExecution(
      { consumed_at: null, one_time: false, approved_write: false },
      200,
      () => {
        recurringClaims += 1;
        return 200;
      }
    ),
    "claimed"
  );
  assert.equal(recurringClaims, 0);
});
