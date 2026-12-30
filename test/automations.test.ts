import assert from "node:assert/strict";
import test from "node:test";
import { toAutomationView } from "../src/automations";

test("projects only this app's scheduled reminder callback", () => {
  const result = toAutomationView({
    id: "schedule-1",
    callback: "executeTask",
    payload: "Remind me to review my calendar",
    type: "scheduled",
    time: 1_800_000_000,
    internal: "must not be exposed"
  });

  assert.deepEqual(result, {
    id: "schedule-1",
    description: "Remind me to review my calendar",
    type: "scheduled",
    time: 1_800_000_000
  });
});

test("does not expose unrelated Agent schedules", () => {
  assert.equal(
    toAutomationView({
      id: "schedule-2",
      callback: "someOtherCallback",
      payload: "private payload",
      type: "cron",
      time: 1_800_000_000
    }),
    null
  );
});

test("rejects malformed scheduler rows", () => {
  assert.equal(toAutomationView(null), null);
  assert.equal(toAutomationView({ callback: "executeTask" }), null);
  assert.equal(
    toAutomationView({
      id: "schedule-3",
      callback: "executeTask",
      type: "cron",
      time: Number.NaN
    }),
    null
  );
});

test("bounds descriptions and preserves schedule timing metadata", () => {
  const result = toAutomationView({
    id: "schedule-4",
    callback: "executeTask",
    payload: "x".repeat(700),
    type: "cron",
    time: 1_800_000_000,
    cron: "0 8 * * 1-5",
    intervalSeconds: 300
  });

  assert.ok(result);
  assert.equal(result.description.length, 500);
  assert.equal(result.cron, "0 8 * * 1-5");
  assert.equal(result.intervalSeconds, 300);
});
