---
name: workflow-authoring
description: "REQUIRED when authoring or editing a pi workflow chart module. Triggers: workflow, workflow chart, workflow_launch, custom pipeline, agent-created workflow, port pipeline to workflow."
---

# Workflow authoring

A **workflow** is a durable, statechart-driven process managed by `pi-jobs-controller`. Workflow authors write a TypeScript **chart module** that exports a fixed contract; the controller loads the module, steps the statechart, and interprets the effects. Authors never call systemd, spawn processes directly, or write to the jobs registry.

## Chart module contract

A chart module is a plain `.chart.ts` file that exports these names:

```ts
export type WorkflowInput = { /* workflow-specific */ };

export type Event =
  | { type: "job.terminal"; jobId: string; status: "succeeded" | "failed" | "cancelled" | "interrupted"; exitCode: number | null; signal: string | null; error: string | null; finished: string; log: string; nextJobId?: string }
  | { type: "delivery.begin"; now: string }
  | { type: "delivery.ack" }
  | { type: "delivery.fail"; error: string; retryAt: string | null }
  | { type: "cancel" }
  | { type: "child.terminal"; childId: string; state: "completed" | "failed" | "cancelled"; finished: string; error?: string | null }
  | /* workflow-specific events */;

export type Effect =
  | { type: "job.launch"; jobId: string; argv: readonly string[]; cwd: string; group: string }
  | { type: "job.stop"; jobId: string }
  | { type: "workflow.spawn"; childWorkflowId: string; chartPath?: string; chartSource?: string; input: unknown; cwd: string }
  | { type: "wake.deliver"; workflowId: string; attempt: number; state: string; wake: { session?: string; prompt: string; maxRetries?: number; model?: string } }
  | { type: "notify.dead_letter"; workflowId: string; group: string; state: string; error?: string | null }
  | /* workflow-specific effects declared in the contract */;

`child.terminal` fires when a child workflow (spawned with `workflow.spawn`) reaches a terminal state. It is controller-generated; do not emit it yourself. All `state` values are exactly `completed`, `failed`, or `cancelled` — no other labels exist, so `isTerminal` is a three-way check and the wake outcome mapping never has to translate.

export const chart: Chart<Context, Event, Effect>;

export const eventTypes: readonly EventTypeContract[];

export function createSnapshot(input: WorkflowInput): { snapshot: Snapshot<Context>; effects: readonly Effect[] };

export function isTerminal(snapshot: Snapshot<Context>): boolean;

export function stateFromSnapshot(snapshot: Snapshot<Context>): string;

export function deliveryFromSnapshot(snapshot: Snapshot<Context>): DeliveryState | null;

export function eventForJobTerminal(job: JobTerminalInfo): Event | null;
```

`nextJobId` is optional and chart-managed: a workflow that retries a stage can generate a fresh UUID, store it in context, and emit `job.launch` with that id. The controller does not generate it.

`DeliveryState` is `"armed" | "pending" | "delivering" | "acked" | "dead_lettered" | "skipped"`. Return `null` from `deliveryFromSnapshot` if the workflow has no durable completion wake.

`eventTypes` is a JSON-serializable contract describing every event the workflow accepts from outside the controller:

```ts
interface EventTypeContract {
  type: string;
  description: string;
  payload: JsonSchema;
}

// A JSON Schema object. The exact type is not enforced by the runtime; use any object-shape description.
type JsonSchema = Record<string, unknown>;
```

`workflow_send_event` validates the payload against this contract. Events generated only by the controller (`job.terminal`, `delivery.*`) do not need to be listed, but may be included for documentation.

## Context rules

- The snapshot context is persisted as JSON in SQLite, so it must be JSON-serializable. No `Set`, `Map`, functions, or closures.
- If the workflow supports durable wakes, the context must include:
  - `workflowId: string`
  - `group: string`
  - `wake: { session?: string; prompt: string; maxRetries?: number; model?: string } | null`
  - `deliveryAttempts: number`
  - `maxRetries: number`
  - `finished: string | null`

At launch the engine injects `workflowId`, `group`, and the absolute workflow `cwd` into every chart's `WorkflowInput`, plus `ownerSession` as the wake fallback target when a wake has no explicit session. Child-job and child-workflow paths must still be absolute: derive them from the injected `cwd` or supply an absolute value; relative paths are rejected by the tooling.

## Effect environment

The controller interprets effects. The author only returns them.

- `job.launch` — start a managed child job. `jobId` must be unique; `cwd` is required and must be an absolute path. The workflow launch tool resolves relative paths before calling the chart module.
- `job.stop` — stop a managed child job.
- `wake.deliver` — emit a durable completion wake for the workflow itself. Only emit from a delivery region.
- `workflow.spawn` — launch a child workflow. Provide the child's id (the child workflow is independent but carries `parent_workflow_id`), the child's chart path or source, the child's `WorkflowInput`, and the child's `cwd`. When the child reaches a terminal state, the controller steps this workflow with `child.terminal`. The child's own durable wake is independent of this workflow's.
- `notify.dead_letter` — emit a desktop notification that the workflow's completion wake dead-lettered.

All paths are absolute: `cwd`, `job.launch.cwd`, and `chartPath` must be absolute paths; relative paths are rejected by the tooling. Resolve to absolute paths before authoring the chart.

Keep non-core capabilities out of the chart module. HTTP calls, file writes, and model calls belong in scripts launched as child jobs or sub-workflows.

## Statechart rules that matter

The kernel is in `src/statechart/core.ts`. Authors do not edit it, but must understand its stepping model:

- Events bubble from the deepest active state upward (SCXML order) until a transition matches.
- A transition with no matching guard is skipped; if no transition matches, the event is silently ignored.
- Compound states run `done.<parent>` microsteps when a final child is reached.
- Parallel regions step independently in the same macrostep.
- The cycle budget is 32 microsteps; exceeding it throws.
- `assign` must return a new context object; never mutate `c` in place.

## Example: fan-out workflow

```ts
// Kernel import depth depends on where the chart lives; this is the packaged
// workflows/fan-out.chart.ts, one level below the repo root.
import type { Chart, Snapshot } from "../src/statechart/core.ts";
import { initialSnapshot, matches } from "../src/statechart/core.ts";

export type WorkflowInput = {
  workflowId: string;
  group: string;
  /** Absolute working directory the engine injects; the default child-job cwd. */
  cwd?: string;
  jobs: { id: string; argv: string[]; cwd?: string }[];
  wake?: { session?: string; prompt: string; maxRetries?: number; model?: string };
};

type JobTerminalInfo = {
  jobId: string;
  status: "succeeded" | "failed" | "cancelled" | "interrupted";
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  finished: string;
  log: string;
  nextJobId?: string;
};

type DeliveryState = "armed" | "pending" | "delivering" | "acked" | "dead_lettered" | "skipped";

type Context = {
  workflowId: string;
  group: string;
  pending: string[];
  results: Record<string, "succeeded" | "failed">;
  terminalState: "completed" | "failed" | "cancelled" | null;
  wake: WorkflowInput["wake"] | null;
  finished: string | null;
  deliveryAttempts: number;
  maxRetries: number;
  lastDeliveryError: string | null;
  nextDeliveryAt: string | null;
  notified: boolean;
};

export type Event =
  | { type: "job.terminal" } & JobTerminalInfo
  | { type: "cancel" }
  | { type: "delivery.begin"; now: string }
  | { type: "delivery.ack" }
  | { type: "delivery.fail"; error: string; retryAt: string | null };

export type Effect =
  | { type: "job.launch"; jobId: string; argv: readonly string[]; cwd: string; group: string }
  | { type: "job.stop"; jobId: string }
  | { type: "wake.deliver"; workflowId: string; attempt: number; state: string; wake: NonNullable<Context["wake"]> }
  | { type: "notify.dead_letter"; workflowId: string; group: string; state: string; error?: string | null };

export const eventTypes: readonly EventTypeContract[] = [
  { type: "cancel", description: "Cancel the workflow and stop any running child jobs.", payload: { type: "object", additionalProperties: false } },
];

export const chart: Chart<Context, Event, Effect> = {
  id: "fan-out",
  root: {
    type: "parallel",
    states: {
      work: {
        type: "compound",
        initial: "running",
        states: {
          running: {
            on: {
              "job.terminal": [
                {
                  target: "running",
                  guard: (c, e) => c.pending.includes(e.jobId) && c.pending.length > 1,
                  assign: (c, e) => {
                    const pending = c.pending.filter((id) => id !== e.jobId);
                    const results = { ...c.results, [e.jobId]: e.status === "succeeded" ? "succeeded" : "failed" };
                    return { ...c, pending, results };
                  },
                },
                {
                  target: "completing",
                  guard: (c, e) => c.pending.includes(e.jobId) && c.pending.length === 1,
                  assign: (c, e) => {
                    const pending: string[] = [];
                    const results = { ...c.results, [e.jobId]: e.status === "succeeded" ? "succeeded" : "failed" };
                    const terminalState = Object.values(results).every((r) => r === "succeeded") ? "completed" : "failed";
                    return { ...c, pending, results, finished: e.finished, terminalState };
                  },
                },
              ],
              cancel: { target: "cancelling" },
            },
          },
          completing: {
            type: "final",
            on: {
              "done.work": [
                { target: "completed", guard: (c: Context) => c.terminalState === "completed" },
                { target: "failed" },
              ],
            },
          },
          cancelling: {
            entry: [(c) => c.pending.map((jobId) => ({ type: "job.stop" as const, jobId }))],
            on: {
              "job.terminal": [
                {
                  target: "cancelling",
                  guard: (c, e) => c.pending.includes(e.jobId) && c.pending.length > 1,
                  assign: (c, e) => ({
                    ...c,
                    pending: c.pending.filter((id) => id !== e.jobId),
                    results: { ...c.results, [e.jobId]: "failed" },
                  }),
                },
                {
                  target: "cancelled",
                  guard: (c, e) => c.pending.includes(e.jobId) && c.pending.length === 1,
                  assign: (c, e) => ({
                    ...c,
                    pending: [],
                    results: { ...c.results, [e.jobId]: "failed" },
                    finished: e.finished,
                    terminalState: "cancelled",
                  }),
                },
              ],
            },
          },
          completed: { type: "final" },
          failed: { type: "final" },
          cancelled: { type: "final" },
        },
      },
      delivery: {
        type: "compound",
        initial: "armed",
        states: {
          armed: { on: { "done.work": [{ target: "pending", guard: (c) => c.wake !== null }, { target: "skipped" }] } },
          pending: {
            on: {
              "delivery.begin": {
                target: "delivering",
                guard: (c) => c.wake !== null && c.deliveryAttempts < c.maxRetries,
                assign: (c) => ({ ...c, deliveryAttempts: c.deliveryAttempts + 1, nextDeliveryAt: null }),
                effects: [(c) => c.wake ? { type: "wake.deliver", workflowId: c.workflowId, attempt: c.deliveryAttempts, state: terminalState(c), wake: c.wake } : null],
              },
            },
          },
          delivering: {
            on: {
              "delivery.ack": { target: "acked", assign: (c) => ({ ...c, lastDeliveryError: null, nextDeliveryAt: null }) },
              "delivery.fail": [
                {
                  target: "pending",
                  guard: (c) => c.deliveryAttempts < c.maxRetries,
                  assign: (c, e) => ({ ...c, lastDeliveryError: e.error, nextDeliveryAt: e.retryAt }),
                },
                {
                  target: "dead_lettered",
                  assign: (c, e) => ({ ...c, lastDeliveryError: e.error, nextDeliveryAt: null, notified: true }),
                  effects: [(c) => ({ type: "notify.dead_letter", workflowId: c.workflowId, group: c.group, state: terminalState(c), error: c.lastDeliveryError })],
                },
              ],
            },
          },
          acked: { type: "final" },
          dead_lettered: { type: "final" },
          skipped: { type: "final" },
        },
      },
    },
  },
};

function terminalState(c: Context): string {
  return c.terminalState ?? "failed";
}

export function createSnapshot(input: WorkflowInput) {
  const ctx: Context = {
    workflowId: input.workflowId,
    group: input.group,
    pending: input.jobs.map((j) => j.id),
    results: {},
    terminalState: null,
    wake: input.wake ?? null,
    finished: null,
    deliveryAttempts: 0,
    maxRetries: input.wake?.maxRetries ?? 5,
    lastDeliveryError: null,
    nextDeliveryAt: null,
    notified: false,
  };
  const { snapshot, effects } = initialSnapshot(chart, ctx);
  // The engine injects an absolute workflow cwd; a per-job cwd wins when given.
  // The "." fallback is only reachable from a bare kernel replay, never a launch.
  const defaultCwd = input.cwd ?? ".";
  return {
    snapshot,
    effects: [
      ...effects,
      ...input.jobs.map((j) => ({
        type: "job.launch" as const,
        jobId: j.id,
        argv: j.argv as readonly string[],
        cwd: j.cwd ?? defaultCwd,
        group: input.group,
      })),
    ],
  };
}

export function isTerminal(snapshot: Snapshot<Context>) {
  return matches(snapshot.value, "work.completed")
    || matches(snapshot.value, "work.failed")
    || matches(snapshot.value, "work.cancelled");
}

export function stateFromSnapshot(snapshot: Snapshot<Context>) {
  if (matches(snapshot.value, "work.running")) return "running";
  if (matches(snapshot.value, "work.completing")) return "completing";
  if (matches(snapshot.value, "work.cancelling")) return "cancelling";
  if (matches(snapshot.value, "work.completed")) return "completed";
  if (matches(snapshot.value, "work.failed")) return "failed";
  return "cancelled";
}

export function deliveryFromSnapshot(snapshot: Snapshot<Context>) {
  if (matches(snapshot.value, "delivery.armed")) return "armed";
  if (matches(snapshot.value, "delivery.pending")) return "pending";
  if (matches(snapshot.value, "delivery.delivering")) return "delivering";
  if (matches(snapshot.value, "delivery.acked")) return "acked";
  if (matches(snapshot.value, "delivery.dead_lettered")) return "dead_lettered";
  return "skipped";
}

export function eventForJobTerminal(job: JobTerminalInfo): Event | null {
  return { type: "job.terminal", ...job };
}
```

## Testing convention

Write a `node:test` file under the pi-tools repo's `tests/` directory (that is what
`npm test` runs), importing the chart by relative path. Replay events and assert on
state and effects. The packaged `fan-out` chart and its `tests/workflow-fanout.test.ts`
are a worked example.

```ts
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { step } from "../src/statechart/core.ts";
import { chart, createSnapshot, stateFromSnapshot } from "../workflows/my.chart.ts";

describe("my workflow", () => {
  it("completes when all jobs succeed", () => {
    let { snapshot } = createSnapshot({ workflowId: "w1", group: "g", cwd: "/abs", jobs: [{ id: "j1", argv: ["true"] }] });
    snapshot = step(chart, snapshot, { type: "job.terminal", jobId: "j1", status: "succeeded", exitCode: 0, signal: null, error: null, finished: new Date().toISOString(), log: "" }).snapshot;
    assert.equal(stateFromSnapshot(snapshot), "completed");
  });
});
```

A project-local chart can still be exercised by a throwaway script, but anything
meant to persist belongs in `tests/` so `npm test` covers it.

## Common pitfalls

- **Mutating context in `assign`.** Always return a new object.
- **Non-serializable context.** No `Set`, `Map`, functions, or closures; snapshots are persisted as JSON.
- **`done.*` wiring on the wrong node.** In this kernel, `done.<parent>` transitions must be defined on the active child that becomes final — usually the final state itself. They are not matched on a parallel region, nor on a compound parent whose active child is the final state.
- **Emitting `wake.deliver` outside a delivery region.** The controller will still interpret it, but the durable wake logic expects delivery-state bookkeeping.
- **Child job `wake` instead of sub-workflows.** For composition, launch another workflow rather than giving a child job its own wake.
- **Non-unique `jobId` values.** Child job ids must be unique within the jobs registry.
- **Throwing from guards or assigns.** The controller will treat the step as failed; keep guards pure and assigns total.
- **Rewriting a running chart.** A workflow is pinned to its chart at launch: editing the source mid-run changes nothing. The daemon verifies a source hash on restart and dead-letters the workflow row if the file no longer matches. New workflows pick up new source.
- **Expecting other terminal labels.** Terminal states are always `completed`, `failed`, or `cancelled`. Child workflow terminals arrive as `child.terminal` events with one of these three states.

## Where charts live

`workflow_launch` resolves a chart by name (`<name>.chart.ts`) against two tiers, in order:

1. **Project:** `<cwd>/.agents/workflows/` — charts owned by the project you launched pi in. No upward walk: cwd is fixed at launch, and that directory is the only search target.
2. **User global:** `~/.pi/agent/workflows/` (honors `PI_CODING_AGENT_DIR`). Charts available to every project on the machine.

First match wins. The tool reports the resolved absolute path, so a chart's provenance is visible at launch. A project chart with the same name as a global chart shadows it.

Globally useful charts are promoted into the pi-tools repo's `workflows/` directory and installed with `make install-workflows`, which symlinks each `*.chart.ts` into `~/.pi/agent/workflows/`. The controller knows only the two tiers; there is no hardcoded pi-tools search path. See `workflows/README.md` in pi-tools for the promotion flow.

Chart pinning interacts with updates: editing a chart on disk changes nothing for running workflows. A restarted workflow whose pinned source (`chart_hash`) no longer matches the file is dead-lettered rather than resumed on new source.

## Tool surface

Workflows are created and driven through `pi` tools registered in `extensions/jobs.ts`:

- `workflow_launch` — create a workflow from a chart module.
- `workflow_status` — inspect current state, context, and delivery.
- `workflow_list` — list workflows.
- `workflow_cancel` — stop active child jobs and emit `cancel`.
- `workflow_wait` — block until terminal or a named state.
- `workflow_send_event` — emit a workflow-specific event, validated against `eventTypes`.

## Porting an existing pipeline

To port a workflow that currently uses `pipeline_launch`:

1. Write a chart module that expresses the same stages and transitions.
2. Map `diagnose`, `implement`, `review` argv into the chart's `WorkflowInput`.
3. Replace the call to `pipeline_launch` with `workflow_launch`.
4. Keep `pipeline_wait`/`pipeline_approve` as compatibility wrappers while users migrate.
