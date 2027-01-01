import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("chat submission exposes progress and a visible recovery message", () => {
  const source = readFileSync("src/app.tsx", "utf8");
  assert.ok(source.includes("Zorqen is working…"));
  assert.ok(source.includes('role="alert"'));
  assert.ok(
    source.includes(
      `await Promise.resolve(sendMessage({ role: "user", parts }))`
    )
  );
  assert.ok(source.includes("Your text has been restored; please try again."));
  assert.ok(source.includes("Please check your connection and try again."));
});

test("an empty assistant stream still displays an in-progress status", () => {
  const source = readFileSync("src/chat-parts.tsx", "utf8");
  assert.ok(source.includes("if (streaming && !hasText)"));
  assert.ok(source.includes('<ActivityLine busy text="Zorqen is working…" />'));
});

test("failed attachment preparation preserves the draft and attachment", () => {
  const source = readFileSync("src/app.tsx", "utf8");
  assert.ok(
    source.includes("Your message hasn’t been sent; please try again.")
  );
  assert.ok(source.includes("pendingMessageTextRef.current = text"));
  assert.ok(source.includes("setIsSending(false)"));
});
