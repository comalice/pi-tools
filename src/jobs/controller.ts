import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  controllerSocketPath,
  jobDir,
  loadDeliverySnapshot,
  openDb,
  reconcile,
  row,
  transaction,
  type Row,
} from "./core.ts";
import { step, type Snapshot } from "../statechart/core.ts";
import {
  deliveryStateFromSnapshot,
  stepJob,
  type ExecutionOutcome,
  type WakeTarget,
} from "./chart.ts";
import {
  advanceWorkflows,
  deadLetterAndHarvest,
  ensureWorkflowSchema,
  moduleForWorkflow,
  persistWorkflow,
  verifyPinnedCharts,
  WORKFLOW_TERMINAL_STATES,
  type WorkflowRow,
} from "./workflows.ts";
import { type LoadedChart } from "./workflow-module.ts";
import { isValidSessionId, tryDeliverLiveWake } from "./live.ts";

export interface WakeDeliveryRequest {
  jobId: string;
  group: string;
  attempt: number;
  outcome: ExecutionOutcome;
  wake: WakeTarget;
  log: string;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

export type WakeDeliveryResult =
  | { ok: true }
  | { ok: false; busy?: boolean; error: string };

export interface DeadLetterNotice {
  jobId: string;
  group: string;
  outcome: ExecutionOutcome;
  error: string | null;
}

export interface ControllerOptions {
  dir?: string;
  reconcileIntervalMs?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  deliverWake?: (req: WakeDeliveryRequest) => Promise<WakeDeliveryResult>;
  sendNotify?: (notice: DeadLetterNotice) => Promise<void>;
}

function scheduleDir(): string {
  return path.resolve(
    process.env.PI_SCHEDULE_DIR ??
      path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "schedule"),
  );
}

function personaFileSessionId(filename: string): string | undefined {
  if (!filename.endsWith(".jsonl")) return undefined;
  const stem = filename.slice(0, -".jsonl".length);
  const timestamped = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)$/.exec(stem);
  return timestamped ? timestamped[1] : stem;
}

function findUniquePersonaSessionFile(sessionId: string): string | undefined {
  const agentDir = path.resolve(
    process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  );
  const personasDir = path.join(agentDir, "personas");
  if (!existsSync(personasDir)) return undefined;
  const matches: string[] = [];
  try {
    for (const persona of readdirSync(personasDir, { withFileTypes: true })) {
      if (!persona.isDirectory()) continue;
      const sessionsDir = path.join(personasDir, persona.name, "sessions");
      if (!existsSync(sessionsDir)) continue;
      for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
        if (entry.isFile() && personaFileSessionId(entry.name) === sessionId) {
          matches.push(path.join(sessionsDir, entry.name));
        }
      }
    }
  } catch (error) {
    throw new Error(`persona session discovery failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (matches.length > 1) {
    throw new Error(`ambiguous persona session ${sessionId}: ${matches.length} matches`);
  }
  return matches[0];
}

function wakeSessionTarget(sessionId: string): string {
  const sessionFile = process.env.PI_SESSION_FILE;
  if (process.env.PI_SESSION_ID === sessionId && sessionFile) {
    const resolved = path.resolve(sessionFile);
    if (!existsSync(resolved)) throw new Error(`session file not found: ${resolved}`);
    return resolved;
  }
  return findUniquePersonaSessionFile(sessionId) ?? sessionId;
}

export function buildWakePrompt(req: WakeDeliveryRequest, opts?: { live?: boolean }): string {
  const details = [
    `[Managed job ${req.jobId} (${req.group}) finished: ${req.outcome}]`,
    req.exitCode !== null ? `exitCode=${req.exitCode}` : null,
    req.signal ? `signal=${req.signal}` : null,
    req.error ? `error=${req.error}` : null,
    opts?.live && req.wake.model ? `note=requested model ${req.wake.model} (delivered live to active session)` : null,
    req.log ? `log=${req.log}` : null,
  ].filter(Boolean).join(" | ");
  return `${details}\n\n${req.wake.prompt}`;
}

export async function defaultDeliverWake(
  req: WakeDeliveryRequest,
  jobsDirPath?: string,
): Promise<WakeDeliveryResult> {
  if (!isValidSessionId(req.wake.session)) {
    return { ok: false, error: `invalid session id: ${JSON.stringify(req.wake.session)}` };
  }
  const liveRes = await tryDeliverLiveWake({
    dir: jobsDirPath,
    sessionId: req.wake.session,
    payload: {
      type: "wake",
      jobId: req.jobId,
      group: req.group,
      outcome: req.outcome,
      prompt: buildWakePrompt(req, { live: true }),
      ...(req.wake.model ? { model: req.wake.model } : {}),
    },
  });
  if (liveRes.delivered) {
    return { ok: true };
  }
  if (!liveRes.fallback) {
    return { ok: false, error: liveRes.error };
  }

  return new Promise((resolve) => {
    const dir = scheduleDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lockFile = path.join(dir, `wake-${req.wake.session}.lock`);
    const piBin = process.env.PI_BIN || "/usr/bin/pi";
    let sessionTarget: string;
    try {
      sessionTarget = wakeSessionTarget(req.wake.session);
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const piArgs = ["--session", sessionTarget];
    if (req.wake.model) piArgs.push("--model", req.wake.model);
    piArgs.push("--print", buildWakePrompt(req));

    const child = spawn(
      "flock",
      ["-n", "-E", "75", lockFile, "timeout", "--kill-after=2s", "30m", piBin, ...piArgs],
      { cwd: req.wake.cwd, stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.once("error", (err) => {
      resolve({ ok: false, error: `wake spawn failed: ${err.message}` });
    });
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve({ ok: true });
      } else if (code === 75) {
        resolve({ ok: false, busy: true, error: "session busy (flock exit 75)" });
      } else {
        const msg = stderr.trim() || `wake exited ${code ?? signal}`;
        resolve({ ok: false, error: msg.slice(0, 500) });
      }
    });
  });
}

export function defaultSendNotify(notice: DeadLetterNotice): Promise<void> {
  return new Promise((resolve) => {
    const title = `pi job wake failed (${notice.group})`;
    const body = `Job ${notice.jobId} finished (${notice.outcome}) but wake delivery dead-lettered: ${notice.error ?? "unknown error"}`;
    const child = spawn("notify-send", [title, body], { stdio: "ignore" });
    child.once("error", () => resolve());
    child.once("exit", () => resolve());
  });
}

export class JobsController {
  readonly dir: string;
  private readonly reconcileIntervalMs: number;
  private readonly backoffBaseMs: number;
  private readonly maxBackoffMs: number;
  private readonly deliverWake: (req: WakeDeliveryRequest) => Promise<WakeDeliveryResult>;
  private readonly sendNotify: (notice: DeadLetterNotice) => Promise<void>;

  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private pendingTick = false;
  private activeTickPromise: Promise<void> | null = null;

  constructor(options: ControllerOptions = {}) {
    this.dir = jobDir(options);
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5000;
    this.backoffBaseMs = options.backoffBaseMs ?? 15_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 5 * 60_000;
    this.deliverWake = options.deliverWake ?? ((req) => defaultDeliverWake(req, this.dir));
    this.sendNotify = options.sendNotify ?? defaultSendNotify;
  }

  private computeRetryAt(attempt: number): string {
    const delay = Math.min(this.backoffBaseMs * Math.pow(2, Math.max(0, attempt - 1)), this.maxBackoffMs);
    return new Date(Date.now() + delay).toISOString();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Dead-letter workflows whose pinned chart source changed or vanished while
    // this controller was down (ADR 0001: hash pinning across restarts).
    verifyPinnedCharts(this.dir);
    // Ensure DB & migrations exist and recover any mid-delivery jobs from a prior crash.
    await this.recoverInFlightDeliveries();

    const sockPath = controllerSocketPath(this.dir);
    try { unlinkSync(sockPath); } catch {}
    try {
      await new Promise<void>((resolve, reject) => {
        const server = net.createServer((conn) => {
          this.sockets.add(conn);
          conn.on("close", () => { this.sockets.delete(conn); });
          conn.on("data", () => { this.poke(); });
          conn.on("error", () => {});
          conn.end();
        });
        server.once("error", reject);
        server.listen(sockPath, () => {
          try { chmodSync(sockPath, 0o600); } catch {}
          this.server = server;
          resolve();
        });
      });
    } catch (e) {
      this.running = false;
      throw e;
    }

    this.poke();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const sock of this.sockets) {
      try { sock.destroy(); } catch {}
    }
    this.sockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try { unlinkSync(controllerSocketPath(this.dir)); } catch {}
    if (this.activeTickPromise) {
      await this.activeTickPromise;
    }
  }

  poke(): void {
    if (!this.running) return;
    if (this.ticking) {
      this.pendingTick = true;
      return;
    }
    this.activeTickPromise = this.runTickLoop().catch(() => {});
  }

  private async runTickLoop(): Promise<void> {
    this.ticking = true;
    try {
      do {
        this.pendingTick = false;
        await this.tickOnce();
      } while (this.running && this.pendingTick);
    } finally {
      this.ticking = false;
      this.activeTickPromise = null;
      if (this.running) this.scheduleNext();
    }
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.running) return;

    let delay = this.reconcileIntervalMs;
    const db = openDb(this.dir);
    try {
      ensureWorkflowSchema(db);
      const nextJob = db.prepare(
        "SELECT MIN(delivery_next_at) AS next_at FROM jobs WHERE delivery_state='pending' AND delivery_next_at IS NOT NULL",
      ).get() as { next_at: string | null } | undefined;
      const nextWf = db.prepare(
        "SELECT MIN(delivery_next_at) AS next_at FROM workflows WHERE delivery_state='pending' AND delivery_next_at IS NOT NULL",
      ).get() as { next_at: string | null } | undefined;
      for (const candidate of [nextJob?.next_at, nextWf?.next_at]) {
        if (candidate) {
          const ms = Math.max(10, Date.parse(candidate) - Date.now());
          delay = Math.min(delay, ms);
        }
      }
    } finally {
      db.close();
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      this.poke();
    }, delay);
    this.timer.unref?.();
  }

  async recoverInFlightDeliveries(): Promise<void> {
    const notices: DeadLetterNotice[] = [];
    const db = openDb(this.dir);
    try {
      ensureWorkflowSchema(db);
      const stuck = db.prepare("SELECT * FROM jobs WHERE delivery_state='delivering'").all() as unknown as Row[];
      for (const r of stuck) {
        const snap = loadDeliverySnapshot(r);
        const retryAt = this.computeRetryAt(r.delivery_attempts || 1);
        const res = stepJob(snap, {
          type: "delivery.fail",
          error: "controller restarted during delivery",
          retryAt,
        });
        const nextState = deliveryStateFromSnapshot(res.snapshot);
        transaction(db, () => {
          db.prepare(
            "UPDATE jobs SET delivery_state=?, delivery_next_at=?, delivery_error=?, delivery_notified=? WHERE id=? AND delivery_state='delivering'",
          ).run(
            nextState,
            res.snapshot.context.nextDeliveryAt,
            res.snapshot.context.lastDeliveryError,
            res.snapshot.context.notified ? 1 : 0,
            r.id,
          );
        });
        for (const eff of res.effects) {
          if (eff.type === "notify.dead_letter") {
            notices.push({
              jobId: eff.jobId,
              group: eff.group,
              outcome: eff.outcome,
              error: eff.error,
            });
          }
        }
      }

      const stuckWfs = db.prepare("SELECT * FROM workflows WHERE delivery_state='delivering'").all() as unknown as WorkflowRow[];
      for (const wf of stuckWfs) {
        let loaded: LoadedChart;
        try {
          loaded = await moduleForWorkflow(wf);
        } catch (e) {
          deadLetterAndHarvest(db, this.dir, wf.id, `chart load failed: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        const snap = JSON.parse(wf.snapshot_json) as Snapshot<unknown>;
        const retryAt = this.computeRetryAt(wf.delivery_attempts || 1);
        const res = step(loaded.module.chart, snap, {
          type: "delivery.fail",
          error: "controller restarted during delivery",
          retryAt,
        });
        // Only emit dead-letter notices if the recovery step actually persisted;
        // a concurrently-updated or terminal row must not trigger a spurious notify.
        let persisted = false;
        transaction(db, () => {
          // Re-read inside the transaction: skip if delivery moved on, the row
          // was concurrently updated, or it reached a terminal state.
          const fresh = db.prepare("SELECT state, delivery_state, updated FROM workflows WHERE id=?").get(wf.id) as { state: string; delivery_state: string; updated: string } | undefined;
          if (!fresh || fresh.delivery_state !== "delivering" || fresh.updated !== wf.updated) return;
          if (WORKFLOW_TERMINAL_STATES.includes(fresh.state as (typeof WORKFLOW_TERMINAL_STATES)[number])) return;
          persistWorkflow(db, wf.id, res.snapshot, loaded.module, new Date().toISOString());
          persisted = true;
        });
        if (persisted) {
          for (const eff of res.effects) {
            if (eff.type === "notify.dead_letter") {
              notices.push({
                jobId: eff.workflowId,
                group: eff.group,
                outcome: eff.state === "completed" ? "succeeded" : eff.state,
                error: eff.error,
              });
            }
          }
        }
      }
    } finally {
      db.close();
    }
    for (const notice of notices) {
      await this.sendNotify(notice);
    }
  }

  async tickOnce(): Promise<void> {
    // 1. Reconcile active jobs against systemd so missing units / crashes are detected automatically.
    const db = openDb(this.dir);
    let dueRows: Row[] = [];
    let dueWorkflows: WorkflowRow[] = [];
    try {
      ensureWorkflowSchema(db);
      const active = db.prepare("SELECT * FROM jobs WHERE state IN ('launching','running')").all() as unknown as Row[];
      for (const r of active) {
        try {
          reconcile(db, r);
        } catch {
          // Transient systemctl error: try again on the next tick.
        }
      }
    } finally {
      db.close();
    }

    // 2. Advance Layer 2 workflows whose child jobs/workflows reached a terminal state.
    await advanceWorkflows(this.dir);

    const dbDue = openDb(this.dir);
    try {
      ensureWorkflowSchema(dbDue);
      const nowIso = new Date().toISOString();
      dueRows = dbDue.prepare(
        "SELECT * FROM jobs WHERE delivery_state='pending' AND (delivery_next_at IS NULL OR delivery_next_at <= ?) ORDER BY created,id",
      ).all(nowIso) as unknown as Row[];
      dueWorkflows = dbDue.prepare(
        "SELECT * FROM workflows WHERE delivery_state='pending' AND (delivery_next_at IS NULL OR delivery_next_at <= ?) ORDER BY created,id",
      ).all(nowIso) as unknown as WorkflowRow[];
    } finally {
      dbDue.close();
    }

    // 3. Process due wake deliveries for jobs and workflows through their statecharts.
    for (const due of dueRows) {
      if (!this.running) break;
      await this.processDelivery(due.id);
    }
    for (const wf of dueWorkflows) {
      if (!this.running) break;
      await this.processWorkflowDelivery(wf.id);
    }
  }

  private async processWorkflowDelivery(workflowId: string): Promise<void> {
    let wakeReq: WakeDeliveryRequest | null = null;
    const nowIso = new Date().toISOString();

    const dbStart = openDb(this.dir);
    let loaded: LoadedChart | null = null;
    try {
      ensureWorkflowSchema(dbStart);
      const wf0 = dbStart.prepare("SELECT * FROM workflows WHERE id=?").get(workflowId) as unknown as WorkflowRow | undefined;
      if (!wf0 || wf0.delivery_state !== "pending") return;
      try {
        loaded = await moduleForWorkflow(wf0);
      } catch (e) {
        deadLetterAndHarvest(dbStart, this.dir, wf0.id, `chart load failed: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const module = loaded.module;
      transaction(dbStart, () => {
        const wf = dbStart.prepare("SELECT * FROM workflows WHERE id=?").get(workflowId) as unknown as WorkflowRow | undefined;
        if (!wf || wf.delivery_state !== "pending") return;
        const snap = JSON.parse(wf.snapshot_json) as Snapshot<unknown>;
        const res = step(module.chart, snap, { type: "delivery.begin", now: nowIso });
        if (!res.changed) return;
        persistWorkflow(dbStart, wf.id, res.snapshot, module, nowIso);
        for (const eff of res.effects) {
          if (eff.type === "wake.deliver") {
            const w = (eff.wake ?? {}) as { session?: string; prompt?: string; cwd?: string; model?: string };
            const session = w.session ?? wf.owner_session ?? null;
            wakeReq = {
              jobId: wf.id,
              group: wf.group_name,
              attempt: eff.attempt,
              outcome: eff.state === "completed" ? "succeeded" : eff.state,
              wake: {
                session: session ?? "",
                prompt: w.prompt ?? "",
                cwd: w.cwd ?? wf.cwd ?? process.cwd(),
                ...(w.model ? { model: w.model } : {}),
              },
              log: "",
              exitCode: null,
              signal: null,
              error: (snap.context as Record<string, unknown>).error ?? null,
            };
          }
        }
      });
    } finally {
      dbStart.close();
    }

    if (!wakeReq) return;
    const req: WakeDeliveryRequest = wakeReq;
    let outcome: WakeDeliveryResult;
    if (!req.wake.session) {
      // No session to wake: run the normal fail/backoff/dead-letter path.
      outcome = { ok: false, error: "no wake session" };
    } else {
      try {
        outcome = await this.deliverWake(req);
      } catch (e) {
        outcome = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }

    const notices: DeadLetterNotice[] = [];
    const dbFinish = openDb(this.dir);
    try {
      ensureWorkflowSchema(dbFinish);
      const wf0 = dbFinish.prepare("SELECT * FROM workflows WHERE id=?").get(workflowId) as unknown as WorkflowRow | undefined;
      if (!wf0 || wf0.delivery_state !== "delivering") return;
      const module = (await moduleForWorkflow(wf0)).module;
      transaction(dbFinish, () => {
        const wf = dbFinish.prepare("SELECT * FROM workflows WHERE id=?").get(workflowId) as unknown as WorkflowRow | undefined;
        if (!wf || wf.delivery_state !== "delivering") return;
        const snap = JSON.parse(wf.snapshot_json) as Snapshot<unknown>;
        const evt = outcome.ok
          ? ({ type: "delivery.ack" } as const)
          : ({
              type: "delivery.fail",
              error: outcome.error,
              retryAt: this.computeRetryAt(wf.delivery_attempts),
            } as const);
        const res = step(module.chart, snap, evt);
        persistWorkflow(dbFinish, wf.id, res.snapshot, module, new Date().toISOString());
        for (const eff of res.effects) {
          if (eff.type === "notify.dead_letter") {
            notices.push({
              jobId: eff.workflowId,
              group: eff.group,
              outcome: eff.state === "completed" ? "succeeded" : eff.state,
              error: eff.error,
            });
          }
        }
      });
    } finally {
      dbFinish.close();
    }

    for (const notice of notices) {
      await this.sendNotify(notice);
    }
  }

  private async processDelivery(jobId: string): Promise<void> {
    let wakeReq: WakeDeliveryRequest | null = null;
    const nowIso = new Date().toISOString();

    const dbStart = openDb(this.dir);
    try {
      transaction(dbStart, () => {
        const r = row(dbStart, jobId);
        if (r.delivery_state !== "pending") return;
        const snap = loadDeliverySnapshot(r);
        const res = stepJob(snap, { type: "delivery.begin", now: nowIso });
        if (!res.changed) return;
        const nextState = deliveryStateFromSnapshot(res.snapshot);
        dbStart.prepare(
          "UPDATE jobs SET delivery_state=?, delivery_attempts=?, delivery_next_at=? WHERE id=? AND delivery_state='pending'",
        ).run(
          nextState,
          res.snapshot.context.deliveryAttempts,
          res.snapshot.context.nextDeliveryAt,
          jobId,
        );
        for (const eff of res.effects) {
          if (eff.type === "wake.deliver") {
            wakeReq = {
              jobId: r.id,
              group: r.group_name,
              attempt: eff.attempt,
              outcome: eff.outcome,
              wake: eff.wake,
              log: r.log,
              exitCode: r.exit_code,
              signal: r.signal,
              error: r.error,
            };
          }
        }
      });
    } finally {
      dbStart.close();
    }

    if (!wakeReq) return;
    const req: WakeDeliveryRequest = wakeReq;
    let outcome: WakeDeliveryResult;
    try {
      outcome = await this.deliverWake(req);
    } catch (e) {
      outcome = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }

    const notices: DeadLetterNotice[] = [];
    const dbFinish = openDb(this.dir);
    try {
      transaction(dbFinish, () => {
        const r = row(dbFinish, jobId);
        if (r.delivery_state !== "delivering") return;
        const snap = loadDeliverySnapshot(r);
        const evt = outcome.ok
          ? ({ type: "delivery.ack" } as const)
          : ({
              type: "delivery.fail",
              error: outcome.error,
              retryAt: this.computeRetryAt(r.delivery_attempts),
            } as const);
        const res = stepJob(snap, evt);
        const nextState = deliveryStateFromSnapshot(res.snapshot);
        dbFinish.prepare(
          "UPDATE jobs SET delivery_state=?, delivery_next_at=?, delivery_error=?, delivery_notified=? WHERE id=? AND delivery_state='delivering'",
        ).run(
          nextState,
          res.snapshot.context.nextDeliveryAt,
          res.snapshot.context.lastDeliveryError,
          res.snapshot.context.notified ? 1 : 0,
          jobId,
        );
        for (const eff of res.effects) {
          if (eff.type === "notify.dead_letter") {
            notices.push({
              jobId: eff.jobId,
              group: eff.group,
              outcome: eff.outcome,
              error: eff.error,
            });
          }
        }
      });
    } finally {
      dbFinish.close();
    }

    for (const notice of notices) {
      await this.sendNotify(notice);
    }
  }
}

export async function startController(options: ControllerOptions = {}): Promise<JobsController> {
  const controller = new JobsController(options);
  await controller.start();
  return controller;
}
