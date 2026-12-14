import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  advanceWorkflows,
  cancelWorkflow,
  deadLetterAndHarvest,
  launchWorkflow,
  sendWorkflowEvent,
  verifyPinnedCharts,
  workflowStatus,
} from "../src/jobs/workflows.ts";
import { listJobs, openDb } from "../src/jobs/core.ts";
import { ensureWorkflowSchema } from "../src/jobs/workflows.ts";

const KERNEL = fileURLToPath(new URL("../src/statechart/core.ts", import.meta.url));

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wf-engine-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeChart(dir: string, name: string, source: string): string {
  const p = path.join(dir, `${name}.chart.ts`);
  writeFileSync(p, source, { mode: 0o600 });
  return p;
}

/** Charts mint their own job ids and launch /bin/true children. */
function failOnceChart(): string {
  return `
import { randomUUID } from "node:crypto";
export const chart = {
  id: "fail-once",
  root: {
    type: "compound",
    initial: "running",
    states: {
      running: {
        type: "atomic",
        on: {
          "job.terminal": [
            {
              guard: (ctx, e) => e.jobId === ctx.activeJobId && e.status === "failed" && ctx.attempts < 1,
              assign: (ctx) => ({ ...ctx, attempts: ctx.attempts + 1, activeJobId: randomUUID() }),
              effects: [(ctx) => ({ type: "job.launch", jobId: ctx.activeJobId, argv: ["/bin/true"], cwd: ctx.cwd })],
            },
            {
              guard: (ctx, e) => e.jobId === ctx.activeJobId && e.status === "failed",
              assign: (ctx) => ({ ...ctx, error: e.error }),
              target: "failed",
            },
            {
              guard: (ctx, e) => e.jobId === ctx.activeJobId && e.status === "succeeded",
              assign: (ctx) => ({ ...ctx }),
              target: "completed",
            },
          ],
        },
      },
      failed: { type: "final" },
      completed: { type: "final" },
    },
  },
};
export const eventTypes = [];
export function createSnapshot(input) {
  const context = { activeJobId: input.firstJobId ?? randomUUID(), attempts: 0, cwd: input.cwd };
  return {
    snapshot: { value: { running: "idle" }, context },
    effects: [{ type: "job.launch", jobId: context.activeJobId, argv: ["/bin/true"], cwd: context.cwd }],
  };
}
export function currentState(snap) {
  const v = snap.value;
  if (typeof v === "string") return v;
  return Object.keys(v)[0] ?? "unknown";
}
export function isTerminal(snap) { return ["failed", "completed", "cancelled"].includes(currentState(snap)); }
export function stateFromSnapshot(snap) { const s = currentState(snap); return ["failed", "completed", "cancelled"].includes(s) ? s : "running"; }
export function deliveryFromSnapshot() { return null; }
export function eventForJobTerminal(job) {
  return { type: "job.terminal", jobId: job.jobId, status: job.status, exitCode: job.exitCode, error: job.error, finished: job.finished, log: job.log };
}
`;
}

/** Records a poke; payload schema deliberately allows a "type" property. */
function pokeChart(): string {
  return `
export const chart = {
  id: "poke",
  root: {
    type: "compound",
    initial: "running",
    states: {
      running: {
        type: "atomic",
        on: { poke: { assign: (ctx, e) => ({ ...ctx, poked: e.note }) } },
      },
      completed: { type: "final" },
    },
  },
};
export const eventTypes = [
  { type: "poke", description: "Record a note.", payload: { type: "object", additionalProperties: false, properties: { type: { type: "string" }, note: { type: "string" } }, required: ["note"] } },
];
export function createSnapshot(input) {
  return { snapshot: { value: { running: "idle" }, context: { cwd: input.cwd } }, effects: [] };
}
export function currentState(snap) {
  const v = snap.value;
  if (typeof v === "string") return v;
  return Object.keys(v)[0] ?? "unknown";
}
export function isTerminal(snap) { return currentState(snap) === "completed"; }
export function stateFromSnapshot(snap) { return currentState(snap); }
export function deliveryFromSnapshot() { return null; }
export function eventForJobTerminal() { return null; }
`;
}

/** Cancel transitions straight to cancelled while emitting a job.stop cleanup. */
function cancelCleansChart(sleepSeconds: number): string {
  return `
export const chart = {
  id: "cancel-cleans",
  root: {
    type: "compound",
    initial: "running",
    states: {
      running: {
        type: "atomic",
        on: {
          cancel: {
            assign: (ctx, e) => ({ ...ctx, cancelledAt: e.finished }),
            effects: [(ctx) => ({ type: "job.stop", jobId: ctx.activeJobId })],
            target: "cancelled",
          },
        },
      },
      cancelled: { type: "final" },
    },
  },
};
export const eventTypes = [];
export function createSnapshot(input) {
  const context = { activeJobId: input.jobId, cwd: input.cwd };
  return {
    snapshot: { value: { running: "idle" }, context },
    effects: [{ type: "job.launch", jobId: context.activeJobId, argv: ["/bin/sleep", String(${sleepSeconds})], cwd: context.cwd }],
  };
}
export function currentState(snap) {
  const v = snap.value;
  if (typeof v === "string") return v;
  return Object.keys(v)[0] ?? "unknown";
}
export function isTerminal(snap) { return currentState(snap) === "cancelled"; }
export function stateFromSnapshot(snap) { return currentState(snap); }
export function deliveryFromSnapshot() { return null; }
export function eventForJobTerminal() { return null; }
`;
}

/** Emits an effect type the engine does not interpret. */
function bogusChart(): string {
  return `
export const chart = {
  id: "bogus",
  root: {
    type: "compound",
    initial: "running",
    states: {
      running: {
        type: "atomic",
        on: { poke: { effects: [{ type: "bogus.effect" }] } },
      },
    },
  },
};
export const eventTypes = [{ type: "poke", description: "Emit a bogus effect.", payload: { type: "object", additionalProperties: false } }];
export function createSnapshot(input) { return { snapshot: { value: { running: "idle" }, context: {} }, effects: [] }; }
export function isTerminal() { return false; }
export function stateFromSnapshot() { return "running"; }
export function deliveryFromSnapshot() { return null; }
export function eventForJobTerminal() { return null; }
`;
}

async function until(fn: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Drive advanceWorkflows until the predicate holds (no controller in tests). */
async function advanceUntil(dir: string, fn: () => boolean, what: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await advanceWorkflows(dir);
    if (fn()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("reconciliation recovers a workflow whose child job row is missing", async () => {
  const dir = tmp();
  const cwd = tmp();
  const chart = writeChart(cwd, "fail-once", failOnceChart());
  const id = randomUUID();
  await launchWorkflow({ id, group: "wf-recon2", cwd, chart }, { dir });

  const db = openDb(dir);
  const row = db.prepare("SELECT active_job_id FROM workflows WHERE id=?").get(id) as { active_job_id: string };
  db.prepare("DELETE FROM jobs WHERE id=?").run(row.active_job_id);
  db.close();

  await advanceUntil(dir, () => {
    const s = workflowStatus(id, { dir });
    const ctx = s.context as Record<string, unknown> | null;
    return ctx !== null && ctx.attempts === 1 && s.state === "running";
  }, "retry after lost job", 10000);
  await advanceUntil(dir, () => workflowStatus(id, { dir }).state === "completed", "completion after retry", 10000);
});

test("launchWorkflow stores and exposes parentWorkflowId", async () => {
  const dir = tmp();
  const cwd = tmp();
  const chart = writeChart(cwd, "fail-once", failOnceChart());
  const id = randomUUID();
  const parentId = randomUUID();
  await launchWorkflow({ id, group: "wf-parent", cwd, chart, parentWorkflowId: parentId }, { dir });
  assert.equal(workflowStatus(id, { dir }).parentWorkflowId, parentId);
});

test("dead-lettering a parent harvests its spawned child workflow", async () => {
  const dir = tmp();
  const cwd = tmp();
  const chart = writeChart(cwd, "fail-once", failOnceChart());
  const parentId = randomUUID();
  const childId = randomUUID();
  await launchWorkflow({ id: parentId, group: "wf-harvest", cwd, chart }, { dir });
  await launchWorkflow({ id: childId, group: "wf-harvest", cwd, chart, parentWorkflowId: parentId }, { dir });

  const db = openDb(dir);
  try {
    deadLetterAndHarvest(db, dir, parentId, "parent dead-lettered for harvest test");
  } finally {
    db.close();
  }

  assert.equal(workflowStatus(parentId, { dir }).state, "failed");
  // The child is non-terminal, so the harvest cascade dead-letters it too; any
  // child-job stop is best-effort and contained, so the state assertion holds.
  assert.equal(workflowStatus(childId, { dir }).state, "failed");
});

test("a broken chart dead-letters itself without stalling other workflows", async () => {
  const dir = tmp();
  const cwd = tmp();
  const good = writeChart(cwd, "fail-once", failOnceChart());
  const broken = writeChart(cwd, "broken", "export const chart = { id: \"broken\"");
  const goodId = randomUUID();
  const brokenId = randomUUID();
  await launchWorkflow({ id: goodId, group: "wf-iso", cwd, chart: good }, { dir });

  // Insert the broken-chart row directly: launchWorkflow would reject a chart
  // that fails to import, but a row can outlive its chart in the daemon DB.
  const db = openDb(dir);
  ensureWorkflowSchema(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO workflows(
    id, kind, group_name, state, snapshot_json, chart_path, chart_hash, created, updated,
    delivery_state, delivery_attempts, delivery_max_retries
  ) VALUES(?,?,?,?,?,?,?,?,?,?,0,?)`).run(
    brokenId,
    "broken-chart",
    "wf-iso",
    "running",
    JSON.stringify({ value: { running: "idle" }, context: {} }),
    broken,
    "0".repeat(64),
    now,
    now,
    "skipped",
    5,
  );
  db.close();

  await advanceUntil(dir, () => workflowStatus(brokenId, { dir }).state === "failed", "broken chart dead-lettered", 5000);
  const brokenState = workflowStatus(brokenId, { dir });
  assert.match(brokenState.error ?? "", /chart load failed/);
  await advanceUntil(dir, () => workflowStatus(goodId, { dir }).state === "completed", "healthy workflow completes", 10000);
});

test("a payload key named type cannot forge the stepped event type", async () => {
  const dir = tmp();
  const cwd = tmp();
  const chart = writeChart(cwd, "poke", pokeChart());
  const id = randomUUID();
  await launchWorkflow({ id, group: "wf-poke", cwd, chart }, { dir });

  const wf = await sendWorkflowEvent(id, "poke", { type: "job.terminal", note: "x" }, { dir });
  assert.equal(wf.state, "running");
  assert.equal((wf.context as Record<string, unknown>).poked, "x");
});

test("a cancel that lands on a terminal state still runs cleanup effects", async () => {
  const dir = tmp();
  const cwd = tmp();
  const jobId = randomUUID();
  const chart = writeChart(cwd, "cancel-cleans", cancelCleansChart(60));
  const id = randomUUID();
  await launchWorkflow({ id, group: "wf-cancel", cwd, chart, input: { jobId } }, { dir });
  await until(() => listJobs("wf-cancel", { dir }).some(j => j.id === jobId && j.state === "running"), "child job running", 10000);

  const wf = await cancelWorkflow(id, { dir });
  assert.equal(wf.state, "cancelled");
  await until(() => ["succeeded", "failed", "cancelled", "interrupted"].includes(listJobs("wf-cancel", { dir }).find(j => j.id === jobId)?.state ?? ""), "child job stopped", 10000);
});

test("an uninterpretable effect dead-letters the workflow", async () => {
  const dir = tmp();
  const cwd = tmp();
  const chart = writeChart(cwd, "bogus", bogusChart());
  const id = randomUUID();
  await launchWorkflow({ id, group: "wf-bogus", cwd, chart }, { dir });

  // sendWorkflowEvent resolves (the bogus effect is dead-lettered inside
  // runEffects, not thrown); awaiting without a catch fails the test if a
  // regression ever makes it reject.
  await sendWorkflowEvent(id, "poke", {}, { dir });
  await until(() => workflowStatus(id, { dir }).state === "failed", "dead-letter after bogus effect", 5000);
  assert.match(workflowStatus(id, { dir }).error ?? "", /effect execution failed/);
});

test("verifyPinnedCharts dead-letters a workflow whose chart source drifted", async () => {
  const dir = tmp();
  const cwd = tmp();
  const jobId = randomUUID();
  const chartPath = writeChart(cwd, "cancel-cleans", cancelCleansChart(60));
  const id = randomUUID();
  await launchWorkflow({ id, group: "wf-drift", cwd, chart: chartPath, input: { jobId } }, { dir });
  await until(() => listJobs("wf-drift", { dir }).some(j => j.id === jobId && j.state === "running"), "child job running", 10000);

  writeFileSync(chartPath, `${readFileSync(chartPath, "utf8")}\n// edited after launch\n`, { mode: 0o600 });
  const deadLettered = verifyPinnedCharts(dir);
  assert.ok(deadLettered.includes(id));
  const wf = workflowStatus(id, { dir });
  assert.equal(wf.state, "failed");
  assert.match(wf.error ?? "", /chart source changed since launch/);

  // Dead-lettering harvests the workflow's children: the sleep child must not
  // be orphaned running. Harvest requests its stop (cancel_requested=1).
  const db = openDb(dir);
  const child = db.prepare("SELECT cancel_requested FROM jobs WHERE id=?").get(jobId) as { cancel_requested: number };
  db.close();
  assert.equal(child.cancel_requested, 1);
});