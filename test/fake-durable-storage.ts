// A fake Durable Object storage for approval tests.
//
// It keeps the two storage rules this code depends on:
// - values are copied like structured clone, never shared by reference;
// - one transaction runs alone, and a failed transaction rolls back.
//
// The fake is not the Workers runtime. It proves the module's logic against
// these rules, not the real object's behavior under load.
import type {
  ApprovalStorage,
  ApprovalTransaction
} from "../src/approval-store.ts";

type Snapshot = Record<string, string>;

export class FakeDurableStorage implements ApprovalStorage {
  #data = new Map<string, string>();
  #lock: Promise<unknown> = Promise.resolve();

  constructor(snapshot: Snapshot = {}) {
    for (const [key, value] of Object.entries(snapshot)) {
      this.#data.set(key, value);
    }
  }

  /** A stable copy, to simulate a restart with the same persisted bytes. */
  snapshot(): Snapshot {
    return Object.fromEntries(this.#data);
  }

  /** Number of stored records, for assertions about cleanup. */
  get size(): number {
    return this.#data.size;
  }

  /** Run one operation alone, in arrival order. */
  #exclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    const next = this.#lock.then(operation, operation);
    this.#lock = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  #transaction: ApprovalTransaction = {
    get: async <T>(key: string) => this.#read<T>(key),
    put: async <T>(key: string, value: T) => {
      this.#write(key, value);
    },
    delete: async (key: string) => this.#data.delete(key),
    list: async <T>(options?: { prefix?: string; limit?: number }) =>
      this.#list<T>(options)
  };

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.#exclusive(() => this.#read<T>(key));
  }

  async put<T>(key: string, value: T): Promise<void> {
    return this.#exclusive(() => {
      this.#write(key, value);
    });
  }

  async delete(key: string): Promise<boolean> {
    return this.#exclusive(() => this.#data.delete(key));
  }

  async list<T = unknown>(options?: {
    prefix?: string;
    limit?: number;
  }): Promise<Map<string, T>> {
    return this.#exclusive(() => this.#list<T>(options));
  }

  async transaction<T>(
    closure: (transaction: ApprovalTransaction) => Promise<T>
  ): Promise<T> {
    return this.#exclusive(async () => {
      const backup = new Map(this.#data);
      try {
        return await closure(this.#transaction);
      } catch (error) {
        this.#data = backup;
        throw error;
      }
    });
  }

  #read<T>(key: string): T | undefined {
    const value = this.#data.get(key);
    if (value === undefined) return undefined;
    return JSON.parse(value) as T;
  }

  #write<T>(key: string, value: T): void {
    this.#data.set(key, JSON.stringify(value));
  }

  #list<T>(options?: { prefix?: string; limit?: number }): Map<string, T> {
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? Number.MAX_SAFE_INTEGER;
    const result = new Map<string, T>();
    for (const key of [...this.#data.keys()].sort()) {
      if (result.size >= limit) break;
      if (!key.startsWith(prefix)) continue;
      result.set(key, JSON.parse(this.#data.get(key) ?? "null") as T);
    }
    return result;
  }
}
