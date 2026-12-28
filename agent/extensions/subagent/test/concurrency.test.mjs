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

test("getAgent receives the item index so per-task agent limits resolve", async () => {
  const tasks = ["t0", "t1", "t2"];
  const resolved = [{ agent: { name: "a" } }, { agent: { name: "b" } }, { agent: { name: "a" } }];
  const seen = [];
  const results = await mapWithAgentLimits(
    tasks,
    2,
    { a: 1, b: 4 },
    (task, index) => {
      seen.push(index);
      return resolved[index].agent.name;
    },
    async (task, index) => index,
  );
  assert.deepEqual(results, [0, 1, 2]);
  assert.deepEqual(seen.sort(), [0, 1, 2]);
});
