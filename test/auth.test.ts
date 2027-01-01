import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_NAME_PREFIX,
  agentNameForUser,
  clerkUserIdFromAgentName,
  isVerifiedClerkUserId
} from "../src/auth.ts";

// ── Helpers ───────────────────────────────────────────────────────────

/** The old lossy mapping, kept here to show the collision it allowed. */
function legacyAgentNameForUser(userId: string): string {
  return `clerk_${userId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof Error, "expected an Error");
    return error.message;
  }
  assert.fail("expected a thrown error");
}

// ── Valid identities ──────────────────────────────────────────────────

test("maps a Clerk ID to a stable agent name and back", () => {
  const name = agentNameForUser("user_2abcXYZ");
  assert.equal(name, "clerk_user_2abcXYZ");
  assert.equal(clerkUserIdFromAgentName(name), "user_2abcXYZ");
});

test("round-trips every accepted character", () => {
  const ids = [
    "a",
    "user_1",
    "USER_9",
    "user_ABC_123_xyz",
    "user-1",
    "user_2ab-cd_9-X",
    "-",
    "_",
    "0",
    "user_" + "a".repeat(100),
    "user_" + "Z9_".repeat(46) + "x"
  ];
  for (const id of ids) {
    assert.ok(isVerifiedClerkUserId(id), `expected a valid ID: ${id}`);
    const name = agentNameForUser(id);
    assert.equal(name, `${AGENT_NAME_PREFIX}${id}`);
    assert.equal(clerkUserIdFromAgentName(name), id);
  }
});

test("distinct user IDs never share an agent name", () => {
  const ids = [
    "user_a",
    "user_A",
    "user_a1",
    "user_1a",
    "user_aa",
    "user_a_",
    "user-a",
    "user_a-b",
    "user_a_b",
    "user_ab",
    "user_a-b_"
  ];
  const names = ids.map((id) => agentNameForUser(id));
  assert.equal(new Set(names).size, ids.length);
  for (const name of names) {
    assert.equal(
      clerkUserIdFromAgentName(name),
      name.slice(AGENT_NAME_PREFIX.length)
    );
  }
});

test("the longest accepted ID round-trips", () => {
  const id = `user_${"a".repeat(186)}`;
  assert.equal(id.length, 191);
  assert.ok(isVerifiedClerkUserId(id));
  assert.equal(clerkUserIdFromAgentName(agentNameForUser(id)), id);
});

// ── Malformed names ───────────────────────────────────────────────────

test("malformed or forged agent names have no identity", () => {
  const names = [
    "",
    "clerk_",
    "clerk",
    "user_1",
    "other_user_1",
    "CLERK_user_1",
    "clerk_user.1",
    "clerk_user/1",
    "clerk_user 1",
    "clerk_ user_1",
    "clerk_user\u20141",
    "clerk_user_1 ",
    " clerk_user_1",
    "clerk_user_1\n",
    "clerk_user_1/../user_2"
  ];
  for (const name of names) {
    assert.equal(
      clerkUserIdFromAgentName(name),
      null,
      `expected null: ${name}`
    );
  }
});

test("non-string agent names have no identity", () => {
  const values: unknown[] = [
    null,
    undefined,
    42,
    {},
    [],
    { name: "clerk_user_1" }
  ];
  for (const value of values) {
    assert.equal(clerkUserIdFromAgentName(value as unknown as string), null);
  }
});

// ── Missing and invalid IDs ───────────────────────────────────────────

test("missing or invalid user IDs are refused", () => {
  const ids = [
    "",
    " ",
    "user_1 ",
    " user_1",
    "user_1\n",
    "user/1",
    "user.1",
    "user:1",
    "user=1",
    "user%1",
    "user+1",
    "user_1\\",
    "user\u20141",
    "user\u00e91",
    "user\u00001",
    "user_1".repeat(40)
  ];
  for (const id of ids) {
    assert.equal(
      isVerifiedClerkUserId(id),
      false,
      `expected invalid: ${JSON.stringify(id)}`
    );
    assert.equal(
      codeOf(() => agentNameForUser(id)),
      "Invalid Clerk user ID."
    );
  }
});

test("non-string user IDs are refused", () => {
  const values: unknown[] = [null, undefined, 42, {}, []];
  for (const value of values) {
    assert.equal(isVerifiedClerkUserId(value), false);
    assert.equal(
      codeOf(() => agentNameForUser(value as unknown as string)),
      "Invalid Clerk user ID."
    );
  }
});

test("an ID longer than the accepted limit is refused", () => {
  const id = `user_${"a".repeat(187)}`;
  assert.equal(id.length, 192);
  assert.equal(isVerifiedClerkUserId(id), false);
  assert.equal(
    codeOf(() => agentNameForUser(id)),
    "Invalid Clerk user ID."
  );
});

// ── The old collision ─────────────────────────────────────────────────

test("the old mapping collided, the new one fails closed", () => {
  // The old code kept `-` and `_`, but replaced every other character with
  // `_`. A dot therefore collapsed into an underscore: two users, one agent.
  assert.equal(
    legacyAgentNameForUser("user.a"),
    legacyAgentNameForUser("user_a")
  );
  assert.equal(legacyAgentNameForUser("user.a"), "clerk_user_a");

  // The new mapping refuses the dotted ID instead of sharing the agent.
  assert.equal(isVerifiedClerkUserId("user.a"), false);
  assert.equal(
    codeOf(() => agentNameForUser("user.a")),
    "Invalid Clerk user ID."
  );

  // The shared legacy name now belongs to one canonical identity only.
  assert.equal(clerkUserIdFromAgentName("clerk_user_a"), "user_a");
  assert.notEqual(clerkUserIdFromAgentName("clerk_user_a"), "user.a");

  // A hyphen was kept by the old mapping too. The shared rule accepts it now,
  // and it stays a different identity from the underscore ID, with no
  // rewriting in either direction.
  assert.equal(legacyAgentNameForUser("user-a"), "clerk_user-a");
  assert.equal(isVerifiedClerkUserId("user-a"), true);
  assert.equal(agentNameForUser("user-a"), "clerk_user-a");
  assert.notEqual(agentNameForUser("user-a"), agentNameForUser("user_a"));
});

test("hyphenated IDs map one-to-one without rewriting", () => {
  const id = "user_2ab-cd_9-X";
  const name = agentNameForUser(id);
  assert.equal(name, "clerk_user_2ab-cd_9-X");
  assert.equal(clerkUserIdFromAgentName(name), id);

  const ids = [
    "user-a",
    "user_a",
    "user_a-b",
    "user_ab",
    "user-a_b",
    "user_a-b_"
  ];
  const names = ids.map((value) => agentNameForUser(value));
  assert.equal(new Set(names).size, ids.length);
  for (const value of ids) {
    assert.equal(agentNameForUser(value), `${AGENT_NAME_PREFIX}${value}`);
    assert.equal(clerkUserIdFromAgentName(agentNameForUser(value)), value);
  }
});

test("no pair of accepted IDs collapses to one agent name", () => {
  // Every string over the accepted punctuation alphabet up to length 3 is a
  // different identity. Nothing is replaced, so names cannot collide.
  const alphabet = ["a", "b", "_", "-"];
  const ids: string[] = [];
  for (const first of alphabet) {
    ids.push(first);
    for (const second of alphabet) {
      ids.push(first + second);
      for (const third of alphabet) ids.push(first + second + third);
    }
  }
  const names = ids.map((value) => agentNameForUser(value));
  assert.equal(new Set(names).size, ids.length);
  for (const [index, id] of ids.entries()) {
    assert.equal(names[index], `${AGENT_NAME_PREFIX}${id}`);
    assert.equal(clerkUserIdFromAgentName(names[index] as string), id);
  }
});

test("the length limit is the same for hyphen and underscore IDs", () => {
  const longest = `user-${"a-".repeat(93)}`;
  assert.equal(longest.length, 191);
  assert.ok(isVerifiedClerkUserId(longest));
  assert.equal(clerkUserIdFromAgentName(agentNameForUser(longest)), longest);

  const tooLong = `${longest}a`;
  assert.equal(tooLong.length, 192);
  assert.equal(isVerifiedClerkUserId(tooLong), false);
  assert.equal(
    codeOf(() => agentNameForUser(tooLong)),
    "Invalid Clerk user ID."
  );

  const empty = ["", " ", "\n"];
  for (const value of empty) {
    assert.equal(isVerifiedClerkUserId(value), false);
    assert.equal(
      codeOf(() => agentNameForUser(value)),
      "Invalid Clerk user ID."
    );
  }
});

test("a repeated prefix is a different identity, not a bypass", () => {
  assert.equal(clerkUserIdFromAgentName("clerk_clerk_user_1"), "clerk_user_1");
  assert.notEqual(clerkUserIdFromAgentName("clerk_clerk_user_1"), "user_1");
});

test("a handcrafted name cannot claim another user's history", () => {
  assert.equal(clerkUserIdFromAgentName("clerk_user_2abcXYZ"), "user_2abcXYZ");
  assert.equal(clerkUserIdFromAgentName("clerk_user_2abcXYZ!"), null);
  assert.equal(clerkUserIdFromAgentName("clerk_user_2abcXYZ/.."), null);

  // Adding or removing a character produces a different identity, never the
  // same one. These are valid but unrelated IDs.
  assert.equal(
    clerkUserIdFromAgentName("clerk_user_2abcXYZ_"),
    "user_2abcXYZ_"
  );
  assert.notEqual(
    clerkUserIdFromAgentName("clerk_user_2abcXYZ_"),
    "user_2abcXYZ"
  );
  assert.equal(clerkUserIdFromAgentName("clerk_user_2abcXY"), "user_2abcXY");

  // A leading underscore is part of a different, valid ID.
  assert.equal(clerkUserIdFromAgentName("clerk__user_1"), "_user_1");
  assert.notEqual(clerkUserIdFromAgentName("clerk__user_1"), "user_1");
});
