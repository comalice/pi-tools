import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Snapshot } from "../src/statechart/core.ts";
import { step } from "../src/statechart/core.ts";
import {
  chart,
  createSnapshot,
  deliveryFromSnapshot,
  isTerminal,
  stateFromSnapshot,
} from "../workflows/fan-out.chart.ts";

const CWD = process.cwd();
const now = new Date().toISOString();
const jobs = [{ id: "a", argv: ["x"] }, { id: "b", argv: ["y"] }, { id: "c", argv: ["z"] }];
const wake = { prompt: "done", maxRetries: 5 };

function terminal(id: string, status: string = "succeeded") {
  return {
    type: "job.terminal" as const,
    jobId: id,
    status: status as "succeeded" | "failed",
    exitCode: status === "succeeded" ? 0 : 1,
    signal: null,
    error: status === "failed" ? "boom" : null,
    finished: now,
    log: "",
  };
}

describe("fan-out chart", () => {
  it("launches every job and completes when all succeed, arming delivery", () => {
    const launched = createSnapshot({ workflowId: "w1", group: "g", cwd: CWD, jobs, wake });
    assert.deepEqual(launched.effects.map((e: any) => e.jobId).sort(), ["a", "b", "c"]);
    assert.ok(launched.effects.every((e: any) => e.type === "job.launch"));
    assert.ok(launched.effects.every((e: any) => e.cwd === CWD));

    let snap: Snapshot<any> = launched.snapshot;
    assert.equal(stateFromSnapshot(snap), "running");
    assert.deepEqual(JSON.parse(JSON.stringify(snap.value)), { work: "running", delivery: "armed" });
    for (const id of ["a", "b", "c"]) {
      snap = step(chart, snap, terminal(id)).snapshot;
      assert.equal(stateFromSnapshot(snap), id === "c" ? "completed" : "running");
    }
    assert.equal(deliveryFromSnapshot(snap), "pending");
    assert.ok(isTerminal(snap));
  });

  it("runs the delivery cycle begin -> ack", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w1", group: "g", cwd: CWD, jobs, wake }).snapshot;
    for (const id of ["a", "b", "c"]) snap = step(chart, snap, terminal(id)).snapshot;

    const begin = step(chart, snap, { type: "delivery.begin", now });
    assert.deepEqual(begin.effects.map((e: any) => e.type), ["wake.deliver"]);
    assert.equal(begin.effects[0].attempt, 1);
    assert.equal(begin.effects[0].state, "completed");
    assert.equal(deliveryFromSnapshot(begin.snapshot), "delivering");

    snap = step(chart, begin.snapshot, { type: "delivery.ack" }).snapshot;
    assert.equal(deliveryFromSnapshot(snap), "acked");
  });

  it("fails terminally when any job fails and wakes with state failed", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w2", group: "g", cwd: CWD, jobs, wake }).snapshot;
    snap = step(chart, snap, terminal("a", "failed")).snapshot;
    snap = step(chart, snap, terminal("b")).snapshot;
    snap = step(chart, snap, terminal("c")).snapshot;
    assert.equal(stateFromSnapshot(snap), "failed");
    assert.equal(deliveryFromSnapshot(snap), "pending");

    const begin = step(chart, snap, { type: "delivery.begin", now });
    assert.deepEqual(
      begin.effects.map((e: any) => ({ type: e.type, state: e.state, attempt: e.attempt })),
      [{ type: "wake.deliver", state: "failed", attempt: 1 }],
    );
    snap = step(chart, begin.snapshot, { type: "delivery.ack" }).snapshot;
    assert.equal(deliveryFromSnapshot(snap), "acked");
  });

  it("cancels: stops pending children and reaches cancelled with delivery skipped", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w3", group: "g", cwd: CWD, jobs }).snapshot;
    const cancelStep = step(chart, snap, { type: "cancel" });
    // The cancelling entry emits a job.stop for every pending child.
    assert.deepEqual(
      cancelStep.effects.filter((e: any) => e.type === "job.stop").map((e: any) => e.jobId).sort(),
      ["a", "b", "c"],
    );
    snap = cancelStep.snapshot;
    assert.equal(stateFromSnapshot(snap), "cancelling");
    for (const id of ["a", "b", "c"]) snap = step(chart, snap, terminal(id, "cancelled")).snapshot;
    assert.equal(stateFromSnapshot(snap), "cancelled");
    assert.equal(deliveryFromSnapshot(snap), "skipped");
    assert.deepEqual(snap.context.pending, []);
  });

  it("ignores job.terminal events for unknown jobs", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w4", group: "g", cwd: CWD, jobs }).snapshot;
    snap = step(chart, snap, terminal("a")).snapshot;
    snap = step(chart, snap, terminal("not-a-job")).snapshot;
    assert.equal(stateFromSnapshot(snap), "running");
    assert.deepEqual(snap.context.pending, ["b", "c"]);
  });

  it("retries delivery with backoff and dead-letters at maxRetries", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w5", group: "g", cwd: CWD, jobs, wake }).snapshot;
    for (const id of ["a", "b", "c"]) snap = step(chart, snap, terminal(id)).snapshot;
    for (let i = 0; i < 5; i++) {
      snap = step(chart, snap, { type: "delivery.begin", now }).snapshot;
      assert.equal(snap.context.deliveryAttempts, i + 1);
      // Exercise the nextDeliveryAt assignment on the first retry, null after.
      const retryAt = i === 0 ? "2024-01-01T00:00:00.000Z" : null;
      snap = step(chart, snap, { type: "delivery.fail", error: "session busy", retryAt }).snapshot;
      assert.equal(deliveryFromSnapshot(snap), i < 4 ? "pending" : "dead_lettered");
      if (i === 0) assert.equal(snap.context.nextDeliveryAt, retryAt);
    }
    assert.equal(snap.context.notified, true);
    assert.equal(snap.context.deliveryAttempts, 5);

    // begin is refused once maxRetries is reached.
    const stuck = step(chart, snap, { type: "delivery.begin", now });
    assert.ok(!stuck.changed);
  });

  it("skips delivery for a workflow without wake", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w6", group: "g", cwd: CWD, jobs }).snapshot;
    for (const id of ["a", "b", "c"]) snap = step(chart, snap, terminal(id)).snapshot;
    assert.equal(stateFromSnapshot(snap), "completed");
    assert.equal(deliveryFromSnapshot(snap), "skipped");
  });

  it("uses a per-job cwd over the workflow default", () => {
    const launched = createSnapshot({
      workflowId: "w7",
      group: "g",
      cwd: CWD,
      jobs: [{ id: "a", argv: ["x"] }, { id: "b", argv: ["y"], cwd: "/tmp" }],
    });
    const cwds = Object.fromEntries(launched.effects.map((e: any) => [e.jobId, e.cwd]));
    assert.deepEqual(cwds, { a: CWD, b: "/tmp" });
  });

  it("ignores cancel after a terminal state and survives a JSON round-trip", () => {
    let snap: Snapshot<any> = createSnapshot({ workflowId: "w6", group: "g", cwd: CWD, jobs }).snapshot;
    for (const id of ["a", "b", "c"]) snap = step(chart, snap, terminal(id)).snapshot;

    const ign = step(chart, snap, { type: "cancel" });
    assert.ok(!ign.changed);
    assert.deepEqual(ign.snapshot.value, snap.value);

    const round = JSON.parse(JSON.stringify(snap));
    const replay = step(chart, round as any, terminal("a"));
    assert.ok(!replay.changed);
  });
});