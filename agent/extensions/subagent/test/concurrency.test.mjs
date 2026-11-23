import assert from "node:assert/strict";
import { test } from "node:test";
import { mapWithAgentLimits } from "../concurrency.ts";

test("per-agent limits schedule without blocking other agents and preserve order", async () => {
  const tasks = ["execute", "execute", "inspect", "inspect", "inspect", "inspect"];
  const active = { execute: 0, inspect: 0 };
  const peaks = { execute: 0, inspect: 0 };
  const results = await mapWithAgentLimits(tasks, 4, { execute: 1, inspect: 4 }, (name) => name, async (name, index) => {
    active[name]++;
    peaks[name] = Math.max(peaks[name], active[name]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active[name]--;
    return index;
  });
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5]);
  assert.equal(peaks.execute, 1);
  assert.ok(peaks.inspect > 1);
});
