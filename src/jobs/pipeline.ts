import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Snapshot } from "../statechart/core.ts";
import {
  checkGroup,
  checkId,
  checkSession,
  jobDir,
  openDb,
  validateWake,
  type DeliveryInfo,
  type Options,
  type WakeInput,
} from "./core.ts";
import type { PipelineStageName, PipelineState, StageRecord, StageSpec } from "./pipeline.chart.ts";
import {
  cancelWorkflow,
  ensureWorkflowSchema,
  getWorkflowRow,
  launchWorkflow,
  sendWorkflowEvent,
  type WorkflowRow,
} from "./workflows.ts";

/**
 * The worker pipeline is the first first-party chart on the generic workflow
 * engine (ADR 0001). These functions are thin wrappers: they validate the
 * pipeline-specific input shape, then launch/step the pinned chart module.
 */

const PIPELINE_CHART = fileURLToPath(new URL("./pipeline.chart.ts", import.meta.url));

export interface PipelineInput {
  id: string;
  group: string;
  cwd: string;
  diagnose: string[];
  implement: string[];
  review: string[];
  requireApproval?: boolean;
  maxStageRetries?: number;
  ownerSession?: string;
  wake?: WakeInput;
}

export interface Pipeline {
  id: string;
  kind: "worker-pipeline";
  group: string;
  ownerSession: string | null;
  state: PipelineState;
  requireApproval: boolean;
  activeJobId: string | null;
  stages: Partial<Record<PipelineStageName, StageRecord>>;
  error: string | null;
  created: string;
  updated: string;
  finished: string | null;
  delivery: DeliveryInfo;
}

function checkArgv(argv: unknown, label: string) {
  if (!Array.isArray(argv) || !argv.length || argv.length > 256 || argv.some(a => typeof a !== "string" || a.includes("\0") || a.length > 16384)) {
    throw new Error(`invalid ${label} argv`);
  }
  if (!path.isAbsolute(argv[0])) throw new Error(`${label} argv executable must be absolute`);
}

function validatePipelineInput(input: PipelineInput) {
  const allowed = new Set(["id", "group", "cwd", "diagnose", "implement", "review", "requireApproval", "maxStageRetries", "ownerSession", "wake"]);
  if (!input || typeof input !== "object" || Object.keys(input).some(k => !allowed.has(k))) {
    throw new Error("unsupported pipeline input field");
  }
  checkId(input.id);
  checkGroup(input.group);
  if (typeof input.cwd !== "string" || !path.isAbsolute(input.cwd) || !statSync(input.cwd).isDirectory()) {
    throw new Error("cwd must be an absolute existing directory");
  }
  checkArgv(input.diagnose, "diagnose");
  checkArgv(input.implement, "implement");
  checkArgv(input.review, "review");
  if (input.maxStageRetries !== undefined && (!Number.isInteger(input.maxStageRetries) || input.maxStageRetries < 0 || input.maxStageRetries > 3)) {
    throw new Error("maxStageRetries must be an integer between 0 and 3");
  }
  if (input.ownerSession !== undefined) checkSession(input.ownerSession, "ownerSession");
  validateWake(input.wake);
}

export function parseWorkflowSnapshot(r: WorkflowRow): Snapshot<import("./pipeline.chart.ts").PipelineContext> {
  return JSON.parse(r.snapshot_json) as Snapshot<import("./pipeline.chart.ts").PipelineContext>;
}

function toPipeline(r: WorkflowRow): Pipeline {
  const ctx = parseWorkflowSnapshot(r).context;
  return {
    id: r.id,
    kind: "worker-pipeline",
    group: r.group_name,
    ownerSession: r.owner_session ?? null,
    state: r.state as PipelineState,
    requireApproval: ctx.requireApproval,
    activeJobId: r.active_job_id ?? ctx.activeJobId ?? null,
    stages: ctx.stages,
    error: ctx.error ?? r.error ?? null,
    created: r.created,
    updated: r.updated,
    finished: r.finished ?? null,
    delivery: {
      state: r.delivery_state,
      attempts: r.delivery_attempts,
      maxRetries: r.delivery_max_retries,
      nextAt: r.delivery_next_at ?? null,
      error: r.delivery_error ?? null,
      notified: !!r.delivery_notified,
      session: ctx.wake?.session ?? null,
    },
  };
}

export async function launchPipeline(input: PipelineInput, options: Options = {}): Promise<Pipeline> {
  validatePipelineInput(input);
  const specs: Record<PipelineStageName, StageSpec> = {
    diagnose: { argv: [...input.diagnose], cwd: input.cwd },
    implement: { argv: [...input.implement], cwd: input.cwd },
    review: { argv: [...input.review], cwd: input.cwd },
  };
  await launchWorkflow({
    id: input.id,
    group: input.group,
    cwd: input.cwd,
    chart: PIPELINE_CHART,
    input: {
      requireApproval: !!input.requireApproval,
      maxStageRetries: input.maxStageRetries ?? 0,
      specs,
    },
    ownerSession: input.ownerSession,
    wake: input.wake,
  }, options);
  return pipelineStatus(input.id, options);
}

export function pipelineStatus(id: string, options: Options = {}): Pipeline {
  checkId(id);
  const db = openDb(jobDir(options));
  try {
    ensureWorkflowSchema(db);
    const r = getWorkflowRow(db, id);
    if (options.ownerSession && !options.allSessions && r.owner_session && r.owner_session !== options.ownerSession) {
      throw new Error(`pipeline ${id} is owned by session ${r.owner_session}; pass allSessions to override`);
    }
    return toPipeline(r);
  } finally {
    db.close();
  }
}

export function listPipelines(group?: string, options: Options = {}): Pipeline[] {
  if (group !== undefined) checkGroup(group);
  const db = openDb(jobDir(options));
  try {
    ensureWorkflowSchema(db);
    const scopeSession = options.ownerSession && !options.allSessions ? options.ownerSession : undefined;
    const clauses = ["kind='worker-pipeline'"];
    const args: unknown[] = [];
    if (group !== undefined) { clauses.push("group_name=?"); args.push(group); }
    if (scopeSession !== undefined) { clauses.push("owner_session=?"); args.push(scopeSession); }
    const rows = db.prepare(`SELECT * FROM workflows WHERE ${clauses.join(" AND ")} ORDER BY created,id`).all(...args) as unknown as WorkflowRow[];
    return rows.map(toPipeline);
  } finally {
    db.close();
  }
}

export async function approvePipeline(id: string, options: Options = {}): Promise<Pipeline> {
  await sendWorkflowEvent(id, "approve", {}, options);
  return pipelineStatus(id, options);
}

export async function cancelPipeline(id: string, options: Options = {}): Promise<Pipeline> {
  await cancelWorkflow(id, options);
  return pipelineStatus(id, options);
}