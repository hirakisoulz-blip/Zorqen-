// Durable, one-use write approvals for the Zorqen chat agent.
//
// Every pending approval lives in this agent's own Durable Object storage, so
// it survives a separate chat request, a new tool instance and Worker
// hibernation. The agent instance belongs to exactly one verified Clerk user,
// and each record also stores that user ID, so a record can never be read,
// reused or consumed for another user.
//
// A record binds the approval to one tool call ID, one exact action and its
// validated arguments, and one expiration time. Consumption happens inside a
// storage transaction that reads and deletes the record together, so two
// concurrent requests cannot both consume it. A missing, expired, malformed,
// changed or already consumed record fails closed.
//
// This layer is an additional protection. The AI SDK independently signs an
// approval over the approval ID, tool call ID, tool name and input hash. Both
// checks must pass before a write can run.
import { isVerifiedClerkUserId } from "./auth";

/** How long one write approval stays valid before it must be asked again. */
export const WRITE_APPROVAL_TTL_MS = 10 * 60_000;

/** Most pending write approvals one user keeps in durable storage. */
export const MAX_PENDING_WRITE_APPROVALS = 100;

/** Longest tool call ID accepted as an approval key. */
const MAX_TOOL_CALL_ID = 200;

/** The stored record shape. `version` lets a future change fail closed. */
const RECORD_VERSION = 1;

/** Key prefix for every approval record, so pruning can stay scoped. */
const KEY_PREFIX = "approval:v1:";

/** One stored approval, exactly as it is written to durable storage. */
export interface ApprovalRecord {
  version: typeof RECORD_VERSION;
  userId: string;
  toolCallId: string;
  /** Stable JSON of toolkit, tool slug and validated arguments. */
  binding: string;
  createdAt: number;
  expiresAt: number;
}

/** The storage operations one transaction may use. */
export interface ApprovalTransaction {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: {
    prefix?: string;
    limit?: number;
  }): Promise<Map<string, T>>;
}

/**
 * The part of Durable Object storage this module needs.
 *
 * `DurableObjectStorage` already has this shape, so the chat agent passes
 * `this.ctx.storage` straight in. Tests use a fake with the same atomic
 * transaction rule.
 */
export interface ApprovalStorage extends ApprovalTransaction {
  transaction<T>(
    closure: (transaction: ApprovalTransaction) => Promise<T>
  ): Promise<T>;
}

/** An approval store bound to one user. */
export interface WriteApprovalStore {
  /** The user every record in this store belongs to. */
  readonly userId: string;
  /**
   * Record an approval request for one exact call. Returns false when the
   * call ID is missing, already bound to a different action, expired, or when
   * the user has too many pending approvals.
   *
   * `fromResumption` marks the AI SDK's check of a user's approval response.
   * That check only confirms a pending record; it never creates one and never
   * extends its lifetime.
   */
  request(
    toolCallId: unknown,
    binding: unknown,
    fromResumption?: boolean
  ): Promise<boolean>;
  /**
   * Take the approval for one exact call, atomically. The record is always
   * removed; the result is true only when it matched this user, this call and
   * this binding, and had not expired.
   */
  consume(toolCallId: unknown, binding: unknown): Promise<boolean>;
}

/** The durable storage key for one user's approval of one tool call. */
export function approvalStorageKey(userId: string, toolCallId: string): string {
  return `${KEY_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(toolCallId)}`;
}

function isToolCallId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_TOOL_CALL_ID
  );
}

/**
 * One-use write approvals in this agent's durable storage.
 *
 * The store refuses to work for an empty or malformed user ID, so a record is
 * never written without a verified owner.
 */
export class DurableWriteApprovalStore implements WriteApprovalStore {
  readonly userId: string;
  readonly ttlMs: number;
  readonly maxEntries: number;
  #storage: ApprovalStorage;
  #now: () => number;

  constructor(options: {
    storage: ApprovalStorage;
    userId: string;
    now?: () => number;
    ttlMs?: number;
    maxEntries?: number;
  }) {
    if (!isVerifiedClerkUserId(options.userId)) {
      throw new Error("An approval store needs a verified user.");
    }
    this.#storage = options.storage;
    this.userId = options.userId;
    this.#now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? WRITE_APPROVAL_TTL_MS;
    this.maxEntries = options.maxEntries ?? MAX_PENDING_WRITE_APPROVALS;
  }

  #prefix(): string {
    return `${KEY_PREFIX}${encodeURIComponent(this.userId)}:`;
  }

  /** A usable record for this user and call, not yet expired. */
  #isValid(
    record: unknown,
    toolCallId: string,
    now: number
  ): record is ApprovalRecord {
    if (typeof record !== "object" || record === null) return false;
    const entry = record as Partial<ApprovalRecord>;
    return (
      entry.version === RECORD_VERSION &&
      entry.userId === this.userId &&
      entry.toolCallId === toolCallId &&
      typeof entry.binding === "string" &&
      entry.binding.length > 0 &&
      typeof entry.createdAt === "number" &&
      Number.isFinite(entry.createdAt) &&
      typeof entry.expiresAt === "number" &&
      Number.isFinite(entry.expiresAt) &&
      entry.expiresAt > now
    );
  }

  /** Remove this user's expired or malformed records; return live count. */
  async #prune(txn: ApprovalTransaction, now: number): Promise<number> {
    const records = await txn.list<unknown>({
      prefix: this.#prefix(),
      limit: this.maxEntries + 1
    });
    let live = 0;
    for (const [key, record] of records) {
      const stored = record as Partial<ApprovalRecord> | undefined;
      const callId =
        typeof stored?.toolCallId === "string" ? stored.toolCallId : "";
      if (callId && this.#isValid(record, callId, now)) {
        live += 1;
      } else {
        await txn.delete(key);
      }
    }
    return live;
  }

  async request(
    toolCallId: unknown,
    binding: unknown,
    fromResumption = false
  ): Promise<boolean> {
    if (!isToolCallId(toolCallId)) return false;
    if (typeof binding !== "string" || binding.length === 0) return false;
    const key = approvalStorageKey(this.userId, toolCallId);

    return this.#storage.transaction(async (txn) => {
      const now = this.#now();
      const existing = await txn.get<unknown>(key);

      if (existing !== undefined) {
        if (!this.#isValid(existing, toolCallId, now)) {
          // Expired or inconsistent state is removed, never trusted.
          await txn.delete(key);
        } else if (existing.binding !== binding) {
          // A changed action or input invalidates the old approval.
          await txn.delete(key);
          return false;
        } else if (fromResumption) {
          // A response may confirm a pending record, never extend it.
          return true;
        } else {
          // Duplicate requests must not extend the user's original approval
          // window. The expiry is fixed when the approval is first presented.
          return true;
        }
      }

      // A response can only confirm an existing record. This stops a replayed,
      // expired, transferred or altered approval from creating a new one.
      if (fromResumption) return false;

      const live = await this.#prune(txn, now);
      if (live >= this.maxEntries) return false;

      await txn.put<ApprovalRecord>(key, {
        version: RECORD_VERSION,
        userId: this.userId,
        toolCallId,
        binding,
        createdAt: now,
        expiresAt: now + this.ttlMs
      });
      return true;
    });
  }

  async consume(toolCallId: unknown, binding: unknown): Promise<boolean> {
    if (!isToolCallId(toolCallId)) return false;
    if (typeof binding !== "string" || binding.length === 0) return false;
    const key = approvalStorageKey(this.userId, toolCallId);

    // Read and delete in one transaction: only one caller can take it.
    return this.#storage.transaction(async (txn) => {
      const record = await txn.get<unknown>(key);
      if (record === undefined) return false;
      await txn.delete(key);
      return (
        this.#isValid(record, toolCallId, this.#now()) &&
        record.binding === binding
      );
    });
  }
}
