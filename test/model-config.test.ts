import assert from "node:assert/strict";
import test from "node:test";
import { CHAT_MODEL_ID, CHAT_MODEL_OPTIONS } from "../src/model-config";

test("chat uses the selected Workers AI model", () => {
  assert.equal(CHAT_MODEL_ID, "@cf/google/gemma-4-26b-a4b-it");
});

test("chat enables Gemma 4 thinking for multi-step reasoning", () => {
  assert.deepEqual(CHAT_MODEL_OPTIONS, {
    chat_template_kwargs: { enable_thinking: true }
  });
});
