import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { step } from "../statechart/core.ts";
import type { Snapshot } from "../statechart/core.ts";
import type { DatabaseSync } from "node:sqlite";
import ajvModule from "ajv";

// ajv's CJS build exposes the class at .default when imported from ESM.
const Ajv = ((ajvModule as { default?: unknown }).default ?? ajvModule) as new () => {
  compile(schema: Record<string, unknown>): (data: unknown) => boolean & { errors?: unknown };
};
import type { DeliveryState, ExecutionOutcome } from "./chart.ts";
import {
  checkGroup,
  checkId,
  checkSession,
  jobDir,
  launchJob,
  openDb,
  pokeController,
  stopJob,
  transaction,
  validateWake,
  type DeliveryInfo,
  type Options,
  type Row as JobRow,
  type WakeInput,
} from "./core.ts";
import {
  ChartHashMismatchError,
  chartSourceHash,
  loadChartModule,
  readChartSource,
  resolveChart,
  type LoadedChart,
} from "./workflow-module.ts";

/**
 * Generic chart-module workflow engine (ADR 0001-agent-workflows). A workflow
 * row pins a chart module by source path and sha256; the engine loads the
 * module, feeds it terminal child jobs and child workflows, steps its chart,
 * and interprets its effects. The worker pipeline (src/jobs/pipeline.chart.ts)
 * is the first first-party chart on this engine.
 */

export const WORKFLOW_TERMINAL_STATES = ["completed", "failed", "cancelled"] as const;
const TERMINAL = new Set<string>(WORKFLOW_TERMINAL_STATES);

export interface WorkflowRow {
  id: string;
  kind: string;
  group_name: string;
  owner_session: string | null;
  state: string;
  active_job_id: string | null;
  snapshot_json: string;
  chart_path: string | null;
  chart_hash: string | null;
  input_json: string | null;
  cwd: string | null;
  parent_workflow_id: string | null;
  error: string | null;
  created: string;
  updated: string;
  finished: string | null;
  delivery_state: DeliveryState;
  delivery_attempts: number;
  delivery_max_retries: number;
  delivery_next_at: string | null;
  delivery_error: string | null;
  delivery_notified: number;
}

export interface Workflow {
  id: string;
  kind: string;
  group: string;
  ownerSession: string | null;
  state: string;
  chartPath: string | null;
  chartHash: string | null;
  parentWorkflowId: string | null;
  cwd: string | null;
  input: Record<string, unknown> | null;
  context: unknown;
  error: string | null;
  created: string;
  updated: string;
  finished: string | null;
  delivery: DeliveryInfo;
}

export interface WorkflowLaunchInput {
  id: string;
  group: string;
  cwd: string;
  /** Chart name (resolved through the two-tier search) or absolute .chart.ts path. */
  chart: string;
  /** Chart-specific input; must be JSON-serializable. The engine adds workflowId, group, cwd, ownerSession, wake. */
  input?: Record<string, unknown>;
  ownerSession?: string;
  /** Set when this workflow was spawned by another workflow, so a dead-letter on
   *  the parent can harvest the child. */
  parentWorkflowId?: string;
  wake?: WakeInput;
}

export function ensureWorkflowSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    group_name TEXT NOT NULL,
    owner_session TEXT,
    state TEXT NOT NULL,
    active_job_id TEXT,
    snapshot_json TEXT NOT NULL,
    chart_path TEXT,
    chart_hash TEXT,
    input_json TEXT,
    cwd TEXT,
    parent_workflow_id TEXT,
    error TEXT,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    finished TEXT,
    delivery_state TEXT NOT NULL DEFAULT 'skipped',
    delivery_attempts INTEGER NOT NULL DEFAULT 0,
    delivery_max_retries INTEGER NOT NULL DEFAULT 5,
    delivery_next_at TEXT,
    delivery_error TEXT,
    delivery_notified INTEGER NOT NULL DEFAULT 0
  );`);
  transaction(db, () => {
    const columns = db.prepare("PRAGMA table_info(workflows)").all() as { name: string }[];
    const has = (name: string) => columns.some(c => c.name === name);
    if (!has("chart_path")) db.exec("ALTER TABLE workflows ADD COLUMN chart_path TEXT");
    if (!has("chart_hash")) db.exec("ALTER TABLE workflows ADD COLUMN chart_hash TEXT");
    if (!has("input_json")) db.exec("ALTER TABLE workflows ADD COLUMN input_json TEXT");
    if (!has("cwd")) db.exec("ALTER TABLE workflows ADD COLUMN cwd TEXT");
    if (!has("parent_workflow_id")) db.exec("ALTER TABLE workflows ADD COLUMN parent_workflow_id TEXT");
    if (!has("error")) db.exec("ALTER TABLE workflows ADD COLUMN error TEXT");
  });
}

export function getWorkflowRow(db: DatabaseSync, id: string): WorkflowRow {
  const r = db.prepare("SELECT * FROM workflows WHERE id=?").get(id) as unknown as WorkflowRow | undefined;
  if (!r) throw new Error(`workflow not found: ${id}`);
  return r;
}

function checkOwner(r: WorkflowRow, options: Options): void {
  if (options.ownerSession && !options.allSessions && r.owner_session && r.owner_session !== options.ownerSession) {
    throw new Error(`workflow ${r.id} is owned by session ${r.owner_session}; pass allSessions to override`);
  }
}

export function toWorkflow(r: WorkflowRow): Workflow {
  let context: unknown = null;
  try { context = (JSON.parse(r.snapshot_json) as Snapshot<unknown>).context; } catch { /* malformed snapshot: context stays null */ }
  let input: Record<string, unknown> | null = null;
  try { input = r.input_json ? (JSON.parse(r.input_json) as Record<string, unknown>) : null; } catch { /* keep null */ }
  return {
    id: r.id,
    kind: r.kind,
    group: r.group_name,
    ownerSession: r.owner_session ?? null,
    state: r.state,
    chartPath: r.chart_path ?? null,
    chartHash: r.chart_hash ?? null,
    parentWorkflowId: r.parent_workflow_id ?? null,
    cwd: r.cwd ?? null,
    input,
    context,
    error: r.error ?? null,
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
      session: (context as { wake?: { session?: string } } | null)?.wake?.session ?? null,
    },
  };
}

function validateWorkflowLaunchInput(input: WorkflowLaunchInput): void {
  const allowed = new Set(["id", "group", "cwd", "chart", "input", "ownerSession", "parentWorkflowId", "wake"]);
  if (!input || typeof input !== "object" || Object.keys(input).some(k => !allowed.has(k))) {
    throw new Error("unsupported workflow input field");
  }
  checkId(input.id);
  checkGroup(input.group);
  if (typeof input.cwd !== "string" || !path.isAbsolute(input.cwd)) {
    throw new Error("cwd must be an absolute path");
  }
  if (typeof input.chart !== "string" || !input.chart.trim()) {
    throw new Error("chart must be a chart name or an absolute path");
  }
  if (input.input !== undefined && (typeof input.input !== "object" || input.input === null || Array.isArray(input.input))) {
    throw new Error("input must be a JSON object");
  }
  if (input.ownerSession !== undefined) checkSession(input.ownerSession, "ownerSession");
  if (input.parentWorkflowId !== undefined) checkId(input.parentWorkflowId);
  validateWake(input.wake);
}

/**
 * Per-process chart module cache, keyed by source path + pinned hash. A
 * long-lived daemon therefore steps a workflow with the module it loaded at
 * launch even if the file changes mid-run (ADR 0001: mid-run rewrites are
 * ignored by design). A fresh process (CLI tool) re-reads and re-checks the
 * pin, so a mid-run edit surfaces as ChartHashMismatchError there.
 */
const moduleCache = new Map<string, LoadedChart>();

export async function moduleForWorkflow(wf: WorkflowRow): Promise<LoadedChart> {
  if (!wf.chart_path) throw new Error(`workflow ${wf.id} has no chart source`);
  const key = `${wf.chart_path}\u0000${wf.chart_hash ?? ""}`;
  const cached = moduleCache.get(key);
  if (cached) return cached;
  const loaded = await loadChartModule(wf.chart_path, wf.chart_hash ?? undefined);
  moduleCache.set(key, loaded);
  return loaded;
}

function snapContext(snap: Snapshot<unknown>): Record<string, unknown> {
  return (snap.context ?? {}) as Record<string, unknown>;
}

function strField(ctx: Record<string, unknown>, name: string): string | null {
  const v = ctx[name];
  return typeof v === "string" ? v : null;
}

export function persistWorkflow(db: DatabaseSync, id: string, snap: Snapshot<unknown>, module: LoadedChart["module"], now: string): void {
  const ctx = snapContext(snap);
  db.prepare(`UPDATE workflows SET
    state=?, active_job_id=?, snapshot_json=?, updated=?, finished=?, error=COALESCE(error, ?),
    delivery_state=?, delivery_attempts=?, delivery_next_at=?, delivery_error=?, delivery_notified=?
    WHERE id=?`).run(
    module.stateFromSnapshot(snap),
    typeof ctx.activeJobId === "string" ? ctx.activeJobId : null,
    JSON.stringify(snap),
    now,
    strField(ctx, "finished"),
    strField(ctx, "error"),
    module.deliveryFromSnapshot(snap) ?? "skipped",
    typeof ctx.deliveryAttempts === "number" ? ctx.deliveryAttempts : 0,
    strField(ctx, "nextDeliveryAt"),
    strField(ctx, "lastDeliveryError"),
    ctx.notified ? 1 : 0,
    id,
  );
}

export function deadLetterWorkflow(db: DatabaseSync, id: string, reason: string): void {
  const now = new Date().toISOString();
  db.prepare(`UPDATE workflows SET
    state='failed', error=?, finished=COALESCE(finished, ?), delivery_state='skipped', updated=?
    WHERE id=? AND state NOT IN ('completed','failed','cancelled')`).run(reason, now, now, id);
}

/**
 * Stop every non-terminal child job of a workflow and dead-letter its
 * non-terminal child workflows (recursively). Called whenever a workflow is
 * dead-lettered so a failed row cannot leave systemd units running.
 */
export function harvestActiveChildren(db: DatabaseSync, dir: string, workflowId: string): void {
  const jobs = db.prepare(
    "SELECT id FROM jobs WHERE workflow_id=? AND state IN ('launching','running')",
  ).all(workflowId) as { id: string }[];
  for (const j of jobs) {
    try { stopJob(j.id, { dir, allSessions: true }); } catch { /* best effort; retried by the stuck-stop scan */ }
  }
  const children = db.prepare(
    "SELECT id FROM workflows WHERE parent_workflow_id=? AND state NOT IN ('completed','failed','cancelled')",
  ).all(workflowId) as { id: string }[];
  for (const c of children) {
    deadLetterWorkflow(db, c.id, `parent workflow ${workflowId} was dead-lettered`);
    harvestActiveChildren(db, dir, c.id);
  }
}

/** Dead-letter a workflow row and stop any child work it still owns. */
export function deadLetterAndHarvest(db: DatabaseSync, dir: string, id: string, reason: string): void {
  deadLetterWorkflow(db, id, reason);
  harvestActiveChildren(db, dir, id);
}

export async function launchWorkflow(input: WorkflowLaunchInput, options: Options = {}): Promise<Workflow> {
  validateWorkflowLaunchInput(input);
  const dir = jobDir(options);
  const ownerSession = input.ownerSession ?? options.ownerSession ?? null;
  const resolved = resolveChart(input.chart, input.cwd);
  const db = openDb(dir);
  try {
    ensureWorkflowSchema(db);
    const existing = db.prepare("SELECT * FROM workflows WHERE id=?").get(input.id) as unknown as WorkflowRow | undefined;
    if (existing) {
      // Idempotent retry: same id, group, cwd, chart, and input returns the
      // existing workflow. A wake that differs on retry is ignored (the first
      // launch wins); chart input differences are a conflict.
      if (
        existing.group_name !== input.group ||
        existing.cwd !== input.cwd ||
        existing.chart_path !== resolved.sourcePath ||
        (existing.input_json ?? null) !== JSON.stringify(input.input ?? {}) ||
        (existing.owner_session ?? null) !== ownerSession
      ) throw new Error("workflow id conflict");
      return toWorkflow(existing);
    }
    const loaded = await loadChartModule(resolved.sourcePath);
    const moduleInput = {
      ...(input.input ?? {}),
      workflowId: input.id,
      group: input.group,
      cwd: input.cwd,
      ...(ownerSession !== null ? { ownerSession } : {}),
      ...(input.wake
        ? { wake: { session: input.wake.session, prompt: input.wake.prompt, ...(input.wake.model ? { model: input.wake.model } : {}) } }
        : {}),
    };
    // Context must be JSON-serializable (ADR 0001): round-trip the input so a
    // chart cannot smuggle functions or Dates into a snapshot.
    const safeInput = JSON.parse(JSON.stringify(moduleInput)) as typeof moduleInput;
    const created = loaded.module.createSnapshot(safeInput);
    const now = new Date().toISOString();
    const state = loaded.module.stateFromSnapshot(created.snapshot);
    const deliveryState = loaded.module.deliveryFromSnapshot(created.snapshot) ?? "skipped";
    const maxRetries = input.wake?.maxRetries ?? 5;
    transaction(db, () => {
      if (db.prepare("SELECT id FROM workflows WHERE id=?").get(input.id)) throw new Error("workflow id conflict");
      db.prepare(`INSERT INTO workflows(
        id, kind, group_name, owner_session, state, active_job_id, snapshot_json,
        chart_path, chart_hash, input_json, cwd, parent_workflow_id,
        created, updated, finished, delivery_state, delivery_attempts, delivery_max_retries
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,0,?)`).run(
        input.id,
        loaded.module.chart.id,
        input.group,
        ownerSession,
        state,
        typeof snapContext(created.snapshot).activeJobId === "string" ? snapContext(created.snapshot).activeJobId : null,
        JSON.stringify(created.snapshot),
        resolved.sourcePath,
        loaded.chartHash,
        JSON.stringify(input.input ?? {}),
        input.cwd,
        input.parentWorkflowId ?? null,
        now,
        now,
        deliveryState,
        maxRetries,
      );
    });
    await runEffects(created.effects, dir, input.id, 0);
    pokeController(dir);
    return workflowStatus(input.id, options);
  } finally {
    db.close();
  }
}

export function workflowStatus(id: string, options: Options = {}): Workflow {
  checkId(id);
  const db = openDb(jobDir(options));
  try {
    ensureWorkflowSchema(db);
    const r = getWorkflowRow(db, id);
    checkOwner(r, options);
    return toWorkflow(r);
  } finally {
    db.close();
  }
}

export function listWorkflows(group?: string, kind?: string, options: Options = {}): Workflow[] {
  if (group !== undefined) checkGroup(group);
  const db = openDb(jobDir(options));
  try {
    ensureWorkflowSchema(db);
    const scopeSession = options.ownerSession && !options.allSessions ? options.ownerSession : undefined;
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (group !== undefined) { clauses.push("group_name=?"); args.push(group); }
    if (kind !== undefined) { clauses.push("kind=?"); args.push(kind); }
    if (scopeSession !== undefined) { clauses.push("owner_session=?"); args.push(scopeSession); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM workflows ${where} ORDER BY created,id`).all(...args) as unknown as WorkflowRow[];
    return rows.map(toWorkflow);
  } finally {
    db.close();
  }
}

/** Persist inline chart source under <jobsDir>/charts, content-addressed by hash. */
function persistInlineChart(source: string, dir: string): string {
  if (typeof source !== "string" || !source.trim()) throw new Error("workflow.spawn chartSource must be a non-empty string");
  const hash = chartSourceHash(source);
  const chartsDir = path.join(dir, "charts");
  mkdirSync(chartsDir, { recursive: true, mode: 0o700 });
  const p = path.join(chartsDir, `${hash}.chart.ts`);
  // Inline source must be self-contained: it lives apart from its origin, so
  // relative imports would not resolve.
  if (!existsSync(p)) writeFileSync(p, source, { mode: 0o600 });
  return p;
}

interface EffectContext {
  workflowId: string;
  group: string;
  ownerSession: string | null;
  cwd: string | null;
  /** True when the workflow row already reached a terminal state: cleanup
   *  effects (job.stop) still run, spawn effects do not. */
  terminal: boolean;
}

const MAX_SPAWN_FEED_DEPTH = 3;

async function effectContext(dir: string, workflowId: string): Promise<EffectContext | null> {
  const db = openDb(dir);
  try {
    ensureWorkflowSchema(db);
    const wf = db.prepare("SELECT * FROM workflows WHERE id=?").get(workflowId) as unknown as WorkflowRow | undefined;
    if (!wf) return null;
    return {
      workflowId: wf.id,
      group: wf.group_name,
      ownerSession: wf.owner_session,
      cwd: wf.cwd,
      terminal: TERMINAL.has(wf.state),
    };
  } finally {
    db.close();
  }
}

function deadLetterById(dir: string, id: string, reason: string): void {
  const db = openDb(dir);
  try {
    ensureWorkflowSchema(db);
    deadLetterAndHarvest(db, dir, id, reason);
  } finally {
    db.close();
  }
}

/** Feed a synthetic child.terminal (spawn failed) into the parent chart. */
async function feedSyntheticChildTerminal(ctx: EffectContext, dir: string, childWorkflowId: string, error: string, depth: number): Promise<void> {
  if (depth >= MAX_SPAWN_FEED_DEPTH) return;
  const db = openDb(dir);
  const pending: Array<{ effects: readonly unknown[] }> = [];
  try {
    ensureWorkflowSchema(db);
    const wf = db.prepare("SELECT * FROM workflows WHERE id=?").get(ctx.workflowId) as unknown as WorkflowRow | undefined;
    if (!wf || TERMINAL.has(wf.state)) return;
    const loaded = await moduleForWorkflow(wf);
    transaction(db, () => {
      const fresh = db.prepare("SELECT * FROM workflows WHERE id=?").get(ctx.workflowId) as unknown as WorkflowRow | undefined;
      if (!fresh || TERMINAL.has(fresh.state)) return;
      const snap = JSON.parse(fresh.snapshot_json) as Snapshot<unknown>;
      const res = step(loaded.module.chart, snap, {
        type: "child.terminal",
        childWorkflowId,
        state: "failed",
        error,
        finished: new Date().toISOString(),
      });
      if (res.changed) {
        persistWorkflow(db, ctx.workflowId, res.snapshot, loaded.module, new Date().toISOString());
        pending.push({ effects: res.effects });
      }
    });
  } finally {
    db.close();
  }
  for (const p of pending) await runEffects(p.effects, dir, ctx.workflowId, depth + 1);
}

/** Feed a synthetic job.terminal (spawn failed) into the chart. */
async function feedSyntheticJobTerminal(ctx: EffectContext, dir: string, jobId: string, error: string, depth: number): Promise<void> {
  if (depth >= MAX_SPAWN_FEED_DEPTH) return;
  const db = openDb(dir);
  const pending: Array<{ effects: readonly unknown[] }> = [];
  // If the chart cannot interpret the synthetic terminal, the row would stick
  // forever (the same lost-spawn synthetic is re-fed every tick); dead-letter it.
  let dlReason: string | null = null;
  try {
    ensureWorkflowSchema(db);
    const wf = db.prepare("SELECT * FROM workflows WHERE id=?").get(ctx.workflowId) as unknown as WorkflowRow | undefined;
    if (!wf || TERMINAL.has(wf.state)) return;
    const loaded = await moduleForWorkflow(wf);
    transaction(db, () => {
      const fresh = db.prepare("SELECT * FROM workflows WHERE id=?").get(ctx.workflowId) as unknown as WorkflowRow | undefined;
      if (!fresh || TERMINAL.has(fresh.state)) return;
      const snap = JSON.parse(fresh.snapshot_json) as Snapshot<unknown>;
      // If the chart has moved activeJobId since this lost job was launched, the
      // synthetic feed is stale; stepping it would be ignored and wrongly
      // dead-letter a healthy workflow. Charts that do not track activeJobId
      // (undefined) are unaffected.
      const activeJobId = snapContext(snap).activeJobId;
      if (activeJobId !== undefined && activeJobId !== jobId) return;
      const evt = loaded.module.eventForJobTerminal({
        jobId,
        status: "failed" as ExecutionOutcome,
        exitCode: null,
        signal: null,
        error,
        finished: new Date().toISOString(),
        log: "",
      });
      if (!evt) {
        dlReason = `chart does not model job.terminal; cannot recover lost job ${jobId}`;
        return;
      }
      const res = step(loaded.module.chart, snap, evt);
      if (res.changed) {
        persistWorkflow(db, ctx.workflowId, res.snapshot, loaded.module, new Date().toISOString());
        pending.push({ effects: res.effects });
      } else {
        dlReason = `chart ignored synthetic job.terminal for lost job ${jobId}`;
      }
    });
    if (dlReason) deadLetterAndHarvest(db, dir, ctx.workflowId, dlReason);
  } finally {
    db.close();
  }
  for (const p of pending) await runEffects(p.effects, dir, ctx.workflowId, depth + 1);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function rowIsTerminal(dir: string, workflowId: string): boolean {
  const db = openDb(dir);
  try {
    ensureWorkflowSchema(db);
    const row = db.prepare("SELECT state FROM workflows WHERE id=?").get(workflowId) as { state: string } | undefined;
    return row ? TERMINAL.has(row.state) : true;
  } finally {
    db.close();
  }
}

async function runEffects(effects: readonly any[], dir: string, workflowId: string, depth: number): Promise<void> {
  const ctx = await effectContext(dir, workflowId);
  if (!ctx) return;
  for (const eff of effects) {
    if (!eff || typeof eff !== "object") continue;
    // A terminal row only honors cleanup effects: spawning more work after
    // completion/failure/cancellation would resurrect it. ctx.terminal is
    // computed once at batch start, so re-read the row before a spawn: an
    // earlier effect (or a nested feed) may have dead-lettered it mid-batch.
    if (eff.type === "job.launch" || eff.type === "workflow.spawn") {
      if (ctx.terminal || rowIsTerminal(dir, workflowId)) continue;
    }
    try {
      await runOneEffect(eff, ctx, dir, workflowId, depth);
    } catch (e) {
      // One malformed effect must not abort the rest of the batch; a chart
      // that emits an effect the engine cannot interpret dead-letters itself.
      deadLetterById(dir, workflowId, `effect execution failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function runOneEffect(eff: any, ctx: EffectContext, dir: string, workflowId: string, depth: number): Promise<void> {
  switch (eff.type) {
    case "job.launch": {
      checkId(eff.jobId);
      try {
        launchJob({
          id: eff.jobId,
          group: typeof eff.group === "string" ? eff.group : ctx.group,
          argv: [...eff.argv],
          cwd: eff.cwd,
          ownerSession: eff.ownerSession ?? ctx.ownerSession ?? undefined,
          workflowId: typeof eff.workflowId === "string" ? eff.workflowId : ctx.workflowId,
        }, { dir });
      } catch (e) {
        await feedSyntheticJobTerminal(ctx, dir, eff.jobId, `child job spawn failed: ${e instanceof Error ? e.message : String(e)}`, depth);
      }
      break;
    }
    case "job.stop": {
      try {
        stopJob(eff.jobId, { dir, allSessions: true });
      } catch {
        // Child may still be launching or already terminal; advanceWorkflows retries stop on cancelling workflows.
      }
      break;
    }
    case "workflow.spawn": {
      checkId(eff.childWorkflowId);
      let chartPath = eff.chartPath;
      if (eff.chartSource !== undefined) chartPath = persistInlineChart(eff.chartSource, dir);
      if (typeof chartPath !== "string" || !path.isAbsolute(chartPath)) {
        await feedSyntheticChildTerminal(ctx, dir, eff.childWorkflowId, "workflow.spawn requires an absolute chartPath or a chartSource string", depth);
        break;
      }
      try {
        await launchWorkflow({
          id: eff.childWorkflowId,
          group: typeof eff.group === "string" ? eff.group : ctx.group,
          cwd: typeof eff.cwd === "string" ? eff.cwd : (ctx.cwd ?? process.cwd()),
          chart: chartPath,
          input: (eff.input ?? {}) as Record<string, unknown>,
          ownerSession: ctx.ownerSession ?? undefined,
          parentWorkflowId: ctx.workflowId,
        }, { dir });
      } catch (e) {
        await feedSyntheticChildTerminal(ctx, dir, eff.childWorkflowId, `child workflow spawn failed: ${e instanceof Error ? e.message : String(e)}`, depth);
      }
      break;
    }
    case "wake.deliver":
      // The delivery loop owns wake delivery; effects seen here (e.g. from a
      // cancel step) are picked up when the row reaches delivery_state=pending.
      break;
    case "notify.dead_letter":
      // Notifications are sent by the controller's delivery loop; CLI-driven
      // steps cannot notify and leave this to the daemon.
      break;
    default:
      throw new Error(`unknown workflow effect type: ${String(eff.type)}`);
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

async function feedJobTerminal(db: DatabaseSync, loaded: LoadedChart, wf: WorkflowRow, job: JobRow): Promise<readonly unknown[] | null> {
  const evt = loaded.module.eventForJobTerminal({
    jobId: job.id,
    status: job.state as ExecutionOutcome,
    exitCode: job.exit_code,
    signal: job.signal,
    error: job.error,
    finished: job.finished ?? new Date().toISOString(),
    log: job.log,
  });
  if (!evt) return null;
  return transaction(db, () => {
    const fresh = db.prepare("SELECT * FROM workflows WHERE id=?").get(wf.id) as unknown as WorkflowRow | undefined;
    if (!fresh || TERMINAL.has(fresh.state)) return null;
    const snap = JSON.parse(fresh.snapshot_json) as Snapshot<unknown>;
    const res = step(loaded.module.chart, snap, evt);
    if (!res.changed) return null;
    persistWorkflow(db, wf.id, res.snapshot, loaded.module, new Date().toISOString());
    return res.effects;
  });
}

async function feedChildTerminal(db: DatabaseSync, loaded: LoadedChart, wf: WorkflowRow, child: WorkflowRow): Promise<readonly unknown[] | null> {
  return transaction(db, () => {
    const fresh = db.prepare("SELECT * FROM workflows WHERE id=?").get(wf.id) as unknown as WorkflowRow | undefined;
    if (!fresh || TERMINAL.has(fresh.state)) return null;
    const snap = JSON.parse(fresh.snapshot_json) as Snapshot<unknown>;
    const res = step(loaded.module.chart, snap, {
      type: "child.terminal",
      childWorkflowId: child.id,
      state: child.state,
      error: child.error,
      finished: child.finished ?? new Date().toISOString(),
    });
    if (!res.changed) return null;
    persistWorkflow(db, wf.id, res.snapshot, loaded.module, new Date().toISOString());
    return res.effects;
  });
}

/**
 * Advance every chart-backed workflow: retry stops for cancelling workflows,
 * then feed terminal child jobs and child workflows into their charts and run
 * the resulting effects. Rows without chart_path (legacy) are skipped.
 */
export async function advanceWorkflows(dir: string): Promise<void> {
  const db = openDb(dir);
  const pending: Array<{ effects: readonly unknown[]; workflowId: string }> = [];
  try {
    ensureWorkflowSchema(db);
    const active = db.prepare(
      `SELECT * FROM workflows WHERE chart_path IS NOT NULL AND state NOT IN ('completed','failed','cancelled') ORDER BY created,id`,
    ).all() as unknown as WorkflowRow[];

    // Workflows whose effects were queued this tick: their new activeJobId has
    // no job row yet because runEffects executes after the loop. Reconciliation
    // must skip them or it would feed a spurious synthetic failure.
    const touched = new Set<string>();

    for (const wf of active) {
      let loaded: LoadedChart;
      try {
        loaded = await moduleForWorkflow(wf);
      } catch (e) {
        // Any load failure (hash drift, unreadable source, broken chart module)
        // dead-letters this row only; one bad chart must not stall the others.
        deadLetterAndHarvest(db, dir, wf.id, `chart load failed: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }

      // Retry stops for children whose previous stop did not take (e.g. the
      // child was still launching when the cancel arrived).
      const stuck = db.prepare(
        "SELECT * FROM jobs WHERE workflow_id=? AND state IN ('launching','running') AND cancel_requested=1",
      ).all(wf.id) as unknown as JobRow[];
      for (const j of stuck) {
        try { stopJob(j.id, { dir, allSessions: true }); } catch { /* retried next tick */ }
      }

      const jobs = db.prepare(
        `SELECT * FROM jobs WHERE workflow_id=? AND state IN ('succeeded','failed','cancelled','interrupted') ORDER BY COALESCE(finished,created),id`,
      ).all(wf.id) as unknown as JobRow[];
      for (const j of jobs) {
        const effects = await feedJobTerminal(db, loaded, wf, j);
        if (effects && effects.length > 0) { touched.add(wf.id); pending.push({ effects, workflowId: wf.id }); }
      }

      const children = db.prepare(
        `SELECT * FROM workflows WHERE parent_workflow_id=? AND state IN ('completed','failed','cancelled') ORDER BY COALESCE(finished,created),id`,
      ).all(wf.id) as unknown as WorkflowRow[];
      for (const c of children) {
        const effects = await feedChildTerminal(db, loaded, wf, c);
        if (effects && effects.length > 0) { touched.add(wf.id); pending.push({ effects, workflowId: wf.id }); }
      }

      // Reconciliation: a snapshot that names an active job with no matching job
      // row means the job.launch effect was lost (e.g. controller crash between
      // commit and effect execution). Feed a synthetic failure so the chart's
      // own retry/terminal logic can recover instead of the row sticking forever.
      // Re-read the row: feedJobTerminal/feedChildTerminal above may have
      // persisted a new snapshot with a different activeJobId this tick.
      const freshRow = db.prepare("SELECT state, snapshot_json FROM workflows WHERE id=?").get(wf.id) as { state: string; snapshot_json: string } | undefined;
      if (freshRow && !TERMINAL.has(freshRow.state) && !touched.has(wf.id)) {
        const ctx = snapContext(JSON.parse(freshRow.snapshot_json) as Snapshot<unknown>);
        const activeJobId = typeof ctx.activeJobId === "string" ? ctx.activeJobId : null;
        if (activeJobId) {
          const jobRow = db.prepare("SELECT id FROM jobs WHERE id=?").get(activeJobId);
          if (!jobRow) {
            await feedSyntheticJobTerminal(
              { workflowId: wf.id, group: wf.group_name, ownerSession: wf.owner_session, cwd: wf.cwd, terminal: false },
              dir,
              activeJobId,
              "active child job missing (never launched or lost)",
              0,
            );
          }
        }
      }
    }
  } finally {
    db.close();
  }

  for (const p of pending) {
    await runEffects(p.effects, dir, p.workflowId, 0);
  }
}

/** Cancel a workflow: step its chart with `cancel`, run effects, then advance once so status reflects cancellation promptly. */
export async function cancelWorkflow(id: string, options: Options = {}): Promise<Workflow> {
  checkId(id);
  const dir = jobDir(options);
  const db = openDb(dir);
  let effects: readonly unknown[] = [];
  try {
    ensureWorkflowSchema(db);
    const r0 = getWorkflowRow(db, id);
    checkOwner(r0, options);
    if (!TERMINAL.has(r0.state)) {
      let loaded: LoadedChart;
      try {
        loaded = await moduleForWorkflow(r0);
      } catch (e) {
        // Pinned source drifted or vanished: dead-letter instead of cancelling
        // against a graph the pin does not describe.
        deadLetterAndHarvest(db, dir, id, `chart load failed: ${e instanceof Error ? e.message : String(e)}`);
        return workflowStatus(id, options);
      }
      transaction(db, () => {
        const r = getWorkflowRow(db, id);
        if (TERMINAL.has(r.state)) return;
        const snap = JSON.parse(r.snapshot_json) as Snapshot<unknown>;
        const res = step(loaded.module.chart, snap, { type: "cancel", finished: new Date().toISOString() });
        if (res.changed) {
          effects = res.effects;
          persistWorkflow(db, id, res.snapshot, loaded.module, new Date().toISOString());
        }
      });
    }
  } finally {
    db.close();
  }
  await runEffects(effects, dir, id, 0);
  await advanceWorkflows(dir);
  pokeController(dir);
  return workflowStatus(id, options);
}

/** Event types the controller generates; external sends are rejected. */
const CONTROLLER_GENERATED_EVENTS = new Set([
  "job.terminal",
  "delivery.begin",
  "delivery.ack",
  "delivery.fail",
  "child.terminal",
]);

type Validator = (data: unknown) => boolean & { errors?: unknown };
let ajv: InstanceType<typeof Ajv> | null = null;
const validators = new Map<string, Validator>();

function payloadValidator(chartHash: string, type: string, schema: Record<string, unknown>): Validator {
  const key = `${chartHash}\u0000${type}`;
  let v = validators.get(key);
  if (!v) {
    ajv ??= new Ajv();
    v = ajv.compile(schema);
    validators.set(key, v);
  }
  return v;
}

/**
 * Send a user-declared event into a workflow's chart. The payload is validated
 * against the chart's eventTypes contract (ajv JSON Schema) before stepping.
 */
export async function sendWorkflowEvent(id: string, type: string, payload: Record<string, unknown> = {}, options: Options = {}): Promise<Workflow> {
  checkId(id);
  if (typeof type !== "string" || !type) throw new Error("event type must be a non-empty string");
  if (CONTROLLER_GENERATED_EVENTS.has(type) || type.startsWith("done.")) {
    throw new Error(`event type "${type}" is controller-generated and cannot be sent externally`);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("event payload must be an object");
  }
  const dir = jobDir(options);
  const db = openDb(dir);
  let effects: readonly unknown[] = [];
  try {
    ensureWorkflowSchema(db);
    const r = getWorkflowRow(db, id);
    checkOwner(r, options);
    let loaded: LoadedChart;
    try {
      loaded = await moduleForWorkflow(r);
    } catch (e) {
      deadLetterAndHarvest(db, dir, id, `chart load failed: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
    const contract = loaded.module.eventTypes.find((c) => c.type === type);
    if (!contract) {
      throw new Error(`event type "${type}" is not declared in the chart's eventTypes contract (${loaded.sourcePath})`);
    }
    const validate = payloadValidator(loaded.chartHash, type, contract.payload);
    if (!validate(payload)) {
      throw new Error(`invalid payload for event "${type}": ${JSON.stringify(validate.errors)}`);
    }
    transaction(db, () => {
      const fresh = getWorkflowRow(db, id);
      if (TERMINAL.has(fresh.state)) throw new Error(`workflow ${id} is already in state "${fresh.state}"`);
      const snap = JSON.parse(fresh.snapshot_json) as Snapshot<unknown>;
      // type is applied last: a payload key named "type" can never overwrite
      // the validated outer event type.
      const res = step(loaded.module.chart, snap, { ...(payload as Record<string, unknown>), type });
      if (!res.changed) {
        throw new Error(`event "${type}" is not handled in state "${loaded.module.stateFromSnapshot(snap)}"`);
      }
      effects = res.effects;
      persistWorkflow(db, id, res.snapshot, loaded.module, new Date().toISOString());
    });
  } finally {
    db.close();
  }
  await runEffects(effects, dir, id, 0);
  pokeController(dir);
  return workflowStatus(id, options);
}

/**
 * Verify pinned chart sources of non-terminal workflows (called on controller
 * start after a restart). A missing or changed source dead-letters the row
 * instead of stepping a graph the pin does not describe (ADR 0001).
 */
export function verifyPinnedCharts(dir: string): string[] {
  const deadLettered: string[] = [];
  const db = openDb(dir);
  try {
    ensureWorkflowSchema(db);
    const rows = db.prepare(
      `SELECT id, chart_path, chart_hash FROM workflows WHERE chart_path IS NOT NULL AND state NOT IN ('completed','failed','cancelled')`,
    ).all() as { id: string; chart_path: string; chart_hash: string | null }[];
    for (const r of rows) {
      try {
        const { hash } = readChartSource(r.chart_path);
        if (r.chart_hash && hash !== r.chart_hash) {
          deadLetterAndHarvest(db, dir, r.id, `chart source changed since launch: ${r.chart_path}`);
          deadLettered.push(r.id);
        }
      } catch (e) {
        deadLetterAndHarvest(db, dir, r.id, `chart source unreadable: ${e instanceof Error ? e.message : String(e)}`);
        deadLettered.push(r.id);
      }
    }
  } finally {
    db.close();
  }
  return deadLettered;
}