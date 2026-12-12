import assert from "node:assert/strict";
import type { Snapshot } from "/home/albert/git/pi-tools/src/statechart/core.ts";
import { step } from "/home/albert/git/pi-tools/src/statechart/core.ts";
import { chart, createSnapshot, isTerminal, stateFromSnapshot, deliveryFromSnapshot, eventForJobTerminal } from "./fan-out.chart.ts";

const now = new Date().toISOString();
const jobs = [{ id: "a", argv: ["x"] }, { id: "b", argv: ["y"] }, { id: "c", argv: ["z"] }];
const wake = { prompt: "done", maxRetries: 5 };
function t(id: string, status: string = "succeeded") {
  return { type: "job.terminal" as const, jobId: id, status, exitCode: status === "succeeded" ? 0 : 1, signal: null, error: status === "failed" ? "boom" : null, finished: now, log: "" };
}

// all jobs succeed -> completed + pending delivery
let snap: Snapshot<any> = createSnapshot({ workflowId: "w1", group: "g", jobs, wake }).snapshot;
assert.deepEqual(
  (createSnapshot({ workflowId: "w1", group: "g", jobs, wake }).effects).map((e: any) => e.jobId).sort(),
  ["a", "b", "c"],
);
assert.equal(stateFromSnapshot(snap), "running");
assert.deepEqual(JSON.parse(JSON.stringify(snap.value)), { work: "running", delivery: "armed" });
for (const id of ["a", "b", "c"]) {
  snap = step(chart, snap, t(id)).snapshot;
  assert.equal(stateFromSnapshot(snap), id === "c" ? "completed" : "running");
}
assert.equal(deliveryFromSnapshot(snap), "pending");
assert.ok(isTerminal(snap));
console.log("w1 completed/pending OK");

// delivery cycle: begin -> ack
const beginRes = step(chart, snap, { type: "delivery.begin", now: new Date().toISOString() });
assert.deepEqual(beginRes.effects.map((e: any) => e.type), ["wake.deliver"]);
assert.equal(beginRes.effects[0].attempt, 1);
assert.equal(beginRes.effects[0].state, "completed");
assert.equal(deliveryFromSnapshot(beginRes.snapshot), "delivering");
snap = step(chart, beginRes.snapshot, { type: "delivery.ack" }).snapshot;
assert.equal(deliveryFromSnapshot(snap), "acked");

// failure -> failed terminal, delivery wakes with state failed
let fsnap = createSnapshot({ workflowId: "w2", group: "g", jobs, wake }).snapshot;
fsnap = step(chart, fsnap, t("a", "failed")).snapshot;
fsnap = step(chart, fsnap, t("b")).snapshot;
fsnap = step(chart, fsnap, t("c")).snapshot;
assert.equal(stateFromSnapshot(fsnap), "failed");
assert.equal(deliveryFromSnapshot(fsnap), "pending");
const fbegin = step(chart, fsnap, { type: "delivery.begin", now });
assert.deepEqual(fbegin.effects.map((e: any) => ({ type: e.type, state: e.state, attempt: e.attempt })), [{ type: "wake.deliver", state: "failed", attempt: 1 }]);
fsnap = step(chart, fbegin.snapshot, { type: "delivery.ack" }).snapshot;
assert.equal(deliveryFromSnapshot(fsnap), "acked");

// cancel path
let csnap = createSnapshot({ workflowId: "w3", group: "g", jobs }).snapshot;
csnap = step(chart, csnap, { type: "cancel" }).snapshot;
assert.equal(stateFromSnapshot(csnap), "cancelling");
for (const id of ["a", "b", "c"]) {
  csnap = step(chart, csnap, t(id, "cancelled")).snapshot;
  console.log("cancel progress:", stateFromSnapshot(csnap));
}
assert.equal(stateFromSnapshot(csnap), "cancelled");
assert.equal(deliveryFromSnapshot(csnap), "skipped");
assert.deepEqual(csnap.context.pending, []);

// unknown job terminal events are ignored
let dsnap = createSnapshot({ workflowId: "w4", group: "g", jobs }).snapshot;
dsnap = step(chart, dsnap, t("a")).snapshot;
dsnap = step(chart, dsnap, t("not-a-job")).snapshot;
assert.equal(stateFromSnapshot(dsnap), "running");
assert.deepEqual(dsnap.context.pending, ["b", "c"]);

// retry/backoff: each attempt is begin+fail; maxRetries 5 -> dead_lettered on the 5th fail
let rsnap = createSnapshot({ workflowId: "w5", group: "g", jobs, wake }).snapshot;
for (const id of ["a", "b", "c"]) rsnap = step(chart, rsnap, t(id)).snapshot;
for (let i = 0; i < 5; i++) {
  rsnap = step(chart, rsnap, { type: "delivery.begin", now }).snapshot;
  assert.equal(rsnap.context.deliveryAttempts, i + 1);
  const fail = step(chart, rsnap, { type: "delivery.fail", error: "session busy", retryAt: null });
  rsnap = fail.snapshot;
  assert.equal(deliveryFromSnapshot(rsnap), i < 4 ? "pending" : "dead_lettered");
}
assert.deepEqual(rsnap.context.notified, true);
assert.deepEqual(rsnap.context.deliveryAttempts, 5);

// begin is refused once maxRetries reached
const stuck = step(chart, rsnap, { type: "delivery.begin", now });
assert.ok(!stuck.changed);
console.log("w5 retry cadence OK");

// workflow without wake skips delivery after terminal
let ssnap = createSnapshot({ workflowId: "w6", group: "g", jobs }).snapshot;
for (const id of ["a", "b", "c"]) ssnap = step(chart, ssnap, t(id)).snapshot;
assert.equal(stateFromSnapshot(ssnap), "completed");
assert.equal(deliveryFromSnapshot(ssnap), "skipped");

// no step-out after terminal: cancel is ignored
const ign = step(chart, ssnap, { type: "cancel" });
assert.ok(!ign.changed);
assert.deepEqual(ign.snapshot.value, ssnap.value);

// snapshot value + context survive JSON round-trip and re-step
const round = JSON.parse(JSON.stringify(ssnap));
const replay = step(chart, round as any, t("a"));
assert.ok(!replay.changed);
console.log("OK: all checks passed");
