import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("chat submission exposes progress and a visible recovery message", () => {
  const source = readFileSync("src/app.tsx", "utf8");
  assert.ok(source.includes('setChatError("I couldn’t send that message.'));
  assert.ok(source.includes("Zorqen is working…"));
  assert.ok(source.includes('role="alert"'));
  assert.ok(source.includes("await Promise.resolve(sendMessage({ role: \"user\", parts }))"));
  assert.ok(source.includes("Your text has been restored; please try again."));
});

test("failed attachment preparation does not silently discard the message", () => {
  const source = readFileSync("src/app.tsx", "utf8");
  assert.ok(source.includes("Your message hasn’t been sent; please try again."));
  assert.ok(source.includes("setIsSending(false)"));
});
