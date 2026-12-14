import type { Chart, Snapshot } from "../src/statechart/core.ts";
import { initialSnapshot, matches } from "../src/statechart/core.ts";

type JsonSchema = Record<string, unknown>;
interface EventTypeContract { type: string; description: string; payload: JsonSchema; }
type DeliveryState = "armed" | "pending" | "delivering" | "acked" | "dead_lettered" | "skipped";

export type WorkflowInput = {
  workflowId: string;
  group: string;
  /** Absolute working directory the engine injects; used as the default child cwd. */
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

function terminalState(c: Context): string {
  return c.terminalState ?? "failed";
}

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
                    const results = { ...c.results, [e.jobId]: e.status === "succeeded" ? "succeeded" : "failed" };
                    const terminalStateValue = Object.values(results).every((r) => r === "succeeded") ? "completed" : "failed";
                    return { ...c, pending: [], results, finished: e.finished, terminalState: terminalStateValue };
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
  // The engine injects an absolute workflow cwd; per-job cwd wins when given.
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