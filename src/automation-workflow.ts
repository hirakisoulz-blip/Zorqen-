// Validation and status mapping for scheduled app workflows.
//
// This module never trusts a client record. It re-validates every action
// against the server allowlist, toolkit/slug consistency, action policy, exact
// schema and arguments, active account ownership and dependency graph.
import { ComposioSetupError } from "./composio";
import {
  discoveredToolMatchesToolkit,
  executionPermissionFor
} from "./discovered-tool-policy";
import {
  normalizeActionPlan,
  type ScheduledActionRecord
} from "./execution-core/session-adapter";
import {
  ExecutionSchemaError,
  validateExecutionArguments
} from "./execution-core/arguments";
import { parseFutureScheduleDate } from "./automations";
import {
  type ScheduleWhenInput,
  scheduleRequestFingerprint
} from "./schedule-grants";

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Parse and validate one schedule time. Throws a safe error. */
export function parseScheduleWhen(
  when: unknown,
  now = Date.now()
):
  | {
      when: ScheduleWhenInput;
      scheduleInput: Date | number | string;
      oneTime: boolean;
    }
  | never {
  if (!plainRecord(when)) {
    throw new ComposioSetupError(
      "invalid_arguments",
      "The schedule is not valid. Nothing was scheduled."
    );
  }
  if (when.type === "scheduled") {
    const dateValue = typeof when.date === "string" ? when.date.trim() : "";
    const date = parseFutureScheduleDate(dateValue, now);
    if (!date) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "Please provide a future date and time with an explicit timezone. Nothing was scheduled."
      );
    }
    return {
      when: { type: "scheduled", date: dateValue },
      scheduleInput: date,
      oneTime: true
    };
  }
  if (when.type === "delayed") {
    if (
      typeof when.delayInSeconds !== "number" ||
      !Number.isFinite(when.delayInSeconds) ||
      when.delayInSeconds <= 0 ||
      when.delayInSeconds > 31536000
    ) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "Please provide a positive delay. Nothing was scheduled."
      );
    }
    return {
      when: { type: "delayed", delayInSeconds: when.delayInSeconds },
      scheduleInput: when.delayInSeconds,
      oneTime: true
    };
  }
  if (when.type === "cron") {
    const cron = typeof when.cron === "string" ? when.cron.trim() : "";
    if (!cron || cron.length > 100 || hasControlCharacters(cron)) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "Please provide a valid recurring schedule. Nothing was scheduled."
      );
    }
    return {
      when: { type: "cron", cron },
      scheduleInput: cron,
      oneTime: false
    };
  }
  throw new ComposioSetupError(
    "invalid_arguments",
    "The schedule is not valid. Nothing was scheduled."
  );
}

export interface AccountResolution {
  accountRef: string;
  accountId: string;
}

export interface ValidateScheduledWorkflowInput {
  description: unknown;
  when: unknown;
  actions: unknown;
  allowlist: string[];
  approvedWrite: boolean;
  resolveAccount: (
    toolkit: string,
    accountRef?: string
  ) => Promise<AccountResolution>;
  now?: number;
}

export interface ValidatedScheduledWorkflow {
  description: string;
  when: ScheduleWhenInput;
  scheduleInput: Date | number | string;
  oneTime: boolean;
  approvedWrite: boolean;
  anyWrite: boolean;
  actions: ScheduledActionRecord[];
  fingerprint: string;
}

/**
 * Validate the actions of a scheduled workflow, including provider account
 * ownership. Writes require one-time hold and a verified approval.
 */
export async function validateScheduledActions(options: {
  actions: unknown;
  allowlist: string[];
  approvedWrite: boolean;
  oneTime: boolean;
  resolveAccount: (
    toolkit: string,
    accountRef?: string
  ) => Promise<AccountResolution>;
}): Promise<{ actions: ScheduledActionRecord[]; anyWrite: boolean }> {
  if (
    !Array.isArray(options.actions) ||
    options.actions.length === 0 ||
    options.actions.length > 8
  ) {
    throw new ComposioSetupError(
      "invalid_arguments",
      "The workflow actions are not valid. Nothing was scheduled."
    );
  }
  const records: ScheduledActionRecord[] = [];
  const ids = new Set<string>();
  let anyWrite = false;
  for (const raw of options.actions) {
    if (!plainRecord(raw)) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "The workflow actions are not valid. Nothing was scheduled."
      );
    }
    const {
      id,
      toolSlug,
      toolkit,
      arguments: args,
      accountRef,
      dependsOn,
      inputSchema,
      workflowSessionId
    } = raw;
    if (
      typeof id !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(id) ||
      ids.has(id) ||
      typeof toolSlug !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(toolSlug) ||
      typeof toolkit !== "string" ||
      !/^[a-z][a-z0-9_-]{1,62}$/.test(toolkit) ||
      !options.allowlist.includes(toolkit) ||
      typeof workflowSessionId !== "string" ||
      !workflowSessionId ||
      workflowSessionId.length > 512 ||
      hasControlCharacters(workflowSessionId) ||
      typeof accountRef !== "string" ||
      !/^acct_[0-9a-f]{16}$/.test(accountRef) ||
      !plainRecord(args) ||
      !plainRecord(inputSchema)
    ) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "The workflow actions are not valid. Nothing was scheduled."
      );
    }
    if (
      !Array.isArray(dependsOn) ||
      dependsOn.length > 8 ||
      dependsOn.some((dep) => typeof dep !== "string")
    ) {
      throw new ComposioSetupError(
        "invalid_arguments",
        "The workflow actions are not valid. Nothing was scheduled."
      );
    }
    ids.add(id);
    if (!discoveredToolMatchesToolkit({ slug: toolSlug, toolkit })) {
      throw new ComposioSetupError(
        "not_allowed_action",
        "An action in the workflow does not belong to its app. Nothing was scheduled."
      );
    }
    const permission = executionPermissionFor({
      slug: toolSlug,
      toolkit,
      description: ""
    });
    if (permission === "blocked") {
      throw new ComposioSetupError(
        "not_allowed_action",
        "An action in the workflow is not permitted. Nothing was scheduled."
      );
    }
    if (permission === "write") anyWrite = true;
    try {
      validateExecutionArguments(inputSchema, args);
    } catch (error) {
      if (error instanceof ExecutionSchemaError) {
        throw new ComposioSetupError(
          error.code,
          error.code === "schema_unavailable"
            ? "An action's input schema cannot be safely checked. Nothing was scheduled."
            : "An action's arguments do not match its app action. Nothing was scheduled."
        );
      }
      throw new ComposioSetupError(
        "invalid_arguments",
        "An action's arguments are not valid for its app action. Nothing was scheduled."
      );
    }
    records.push({
      id,
      toolSlug,
      toolkit,
      arguments: args as Record<string, unknown>,
      accountRef,
      dependsOn: dependsOn as string[],
      inputSchema: inputSchema as Record<string, unknown>,
      workflowSessionId
    });
  }
  // Validate IDs, dependency references and cycles before account lookups.
  normalizeActionPlan(
    records.map((record) => ({
      id: record.id,
      toolSlug: record.toolSlug,
      arguments: record.arguments,
      accountRef: record.accountRef,
      dependsOn: record.dependsOn
    }))
  );
  if (anyWrite && !options.oneTime) {
    throw new ComposioSetupError(
      "not_allowed_action",
      "Recurring workflows can only read information. Nothing was scheduled."
    );
  }
  if (anyWrite && !options.approvedWrite) {
    throw new ComposioSetupError(
      "approval_required",
      "This workflow includes a change that needs approval. Nothing was scheduled."
    );
  }
  if (!anyWrite && options.approvedWrite) {
    throw new ComposioSetupError(
      "invalid_arguments",
      "The workflow approval does not match its actions. Nothing was scheduled."
    );
  }
  const resolved: ScheduledActionRecord[] = [];
  for (const record of records) {
    let account: AccountResolution;
    try {
      account = await options.resolveAccount(record.toolkit, record.accountRef);
    } catch (error) {
      if (error instanceof ComposioSetupError) throw error;
      throw new ComposioSetupError(
        "execution_failed",
        "Could not check the app connection. Nothing was scheduled."
      );
    }
    if (account.accountRef !== record.accountRef) {
      throw new ComposioSetupError(
        "invalid_account",
        "That connected account is not available for this app. Nothing was scheduled."
      );
    }
    resolved.push(record);
  }
  return { actions: resolved, anyWrite };
}

/** Validate a complete schedule request against trusted server data. */
export async function validateScheduledWorkflow(
  input: ValidateScheduledWorkflowInput
): Promise<ValidatedScheduledWorkflow> {
  const description =
    typeof input.description === "string"
      ? input.description.trim().slice(0, 500)
      : "";
  if (!description) {
    throw new ComposioSetupError(
      "invalid_arguments",
      "A workflow description is required. Nothing was scheduled."
    );
  }
  const parsed = parseScheduleWhen(input.when, input.now);
  const { actions, anyWrite } = await validateScheduledActions({
    actions: input.actions,
    allowlist: input.allowlist,
    approvedWrite: input.approvedWrite,
    oneTime: parsed.oneTime,
    resolveAccount: input.resolveAccount
  });
  const normalizedActions = actions.map((record) => {
    if (record.dependsOn.length === 0) {
      return { ...record, dependsOn: [...record.dependsOn] };
    }
    return { ...record, dependsOn: [...record.dependsOn] };
  });
  const fingerprint = scheduleRequestFingerprint({
    description,
    when: parsed.when,
    actions: normalizedActions
  });
  return {
    description,
    when: parsed.when,
    scheduleInput: parsed.scheduleInput,
    oneTime: parsed.oneTime,
    approvedWrite: input.approvedWrite,
    anyWrite,
    actions: normalizedActions,
    fingerprint
  };
}

/**
 * Decide whether one trigger may claim execution without duplicating effects.
 * A one-time or write workflow must claim the stored consumed_at marker; a
 * lost claim is a duplicate trigger and must not run.
 */
export function claimWorkflowExecution(
  state: {
    consumed_at: number | null;
    one_time: boolean;
    approved_write: boolean;
  },
  now: number,
  claim: (at: number) => number | null
): "claimed" | "duplicate" {
  if (state.consumed_at !== null) return "duplicate";
  if (!state.one_time && !state.approved_write) return "claimed";
  return claim(now) === now ? "claimed" : "duplicate";
}

/** Map a plan outcome to an automation lifecycle status. */
export function automationStatusFromPlan(
  status: string
): "completed" | "partially_completed" | "failed" | "cancelled" {
  if (status === "completed") return "completed";
  if (status === "partially_completed") return "partially_completed";
  if (status === "cancelled") return "cancelled";
  return "failed";
}

/** A safe, short History summary for an automation lifecycle status. */
export function automationStatusSummary(status: string): string {
  switch (status) {
    case "scheduled":
      return "Scheduled";
    case "triggered":
      return "Reminder triggered";
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "partially_completed":
      return "Partially completed";
    case "cancelled":
      return "Cancelled";
    case "skipped":
      return "Skipped";
    default:
      return "Did not complete";
  }
}
