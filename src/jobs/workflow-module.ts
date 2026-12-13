import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Chart, Snapshot } from "../statechart/core.ts";
import type { DeliveryState, ExecutionOutcome } from "./chart.ts";

/**
 * Chart module contract (ADR 0001-agent-workflows). A chart module is a plain
 * `.chart.ts` file the controller loads and steps through the statechart
 * kernel. Loading is pinned by source hash: the module URL carries the hash
 * as a query parameter, so a changed source can never be masked by the ESM
 * loader cache, and an unchanged source reuses one instance.
 */

export interface WorkflowWake {
  readonly session?: string;
  readonly prompt: string;
  readonly maxRetries?: number;
  readonly model?: string;
}

export interface JobTerminalInfo {
  readonly jobId: string;
  readonly status: ExecutionOutcome;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly error: string | null;
  readonly finished: string;
  readonly log: string;
}

export interface WorkflowEventTypeContract {
  readonly type: string;
  readonly description: string;
  readonly payload: Record<string, unknown>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface WorkflowModule {
  readonly chart: Chart<any, any, any>;
  readonly eventTypes: readonly WorkflowEventTypeContract[];
  createSnapshot(input: any): { snapshot: Snapshot<any>; effects: readonly any[] };
  isTerminal(snapshot: Snapshot<any>): boolean;
  stateFromSnapshot(snapshot: Snapshot<any>): string;
  deliveryFromSnapshot(snapshot: Snapshot<any>): DeliveryState | null;
  eventForJobTerminal(job: JobTerminalInfo): any | null;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface LoadedChart {
  readonly sourcePath: string;
  readonly chartHash: string;
  readonly module: WorkflowModule;
}

export class ChartHashMismatchError extends Error {
  readonly sourcePath: string;
  readonly expected: string;
  readonly actual: string;
  constructor(sourcePath: string, expected: string, actual: string) {
    super(`chart source changed since launch: ${sourcePath} (expected ${expected}, found ${actual})`);
    this.name = "ChartHashMismatchError";
    this.sourcePath = sourcePath;
    this.expected = expected;
    this.actual = actual;
  }
}

const chartNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export function projectChartDir(cwd: string): string {
  // Resolved so a relative cwd or PI_CODING_AGENT_DIR can never yield a
  // relative sourcePath (ADR 0001: absolute paths only).
  return path.join(path.resolve(cwd), ".agents", "workflows");
}

export function userChartDir(): string {
  const base = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(path.resolve(base), "workflows");
}

export interface ResolvedChart {
  readonly sourcePath: string;
  readonly tier: "project" | "user" | "explicit";
  readonly searched: readonly string[];
}

/**
 * Resolve a chart by bare name (search tiers: project `.agents/workflows/`,
 * then the user-global tier) or by absolute path. Relative paths are rejected.
 */
export function resolveChart(chart: string, cwd: string): ResolvedChart {
  if (typeof chart !== "string" || !chart.trim()) throw new Error("chart must be a chart name or an absolute path");
  if (!chartNamePattern.test(chart)) {
    if (!path.isAbsolute(chart)) throw new Error(`chart path must be absolute: ${chart}`);
    if (!chart.endsWith(".chart.ts")) throw new Error(`chart source files must end in .chart.ts: ${chart}`);
    const st = statSync(chart, { throwIfNoEntry: false });
    if (!st?.isFile()) throw new Error(`chart file not found: ${chart}`);
    return { sourcePath: chart, tier: "explicit", searched: [chart] };
  }
  const fileName = `${chart}.chart.ts`;
  const project = path.join(projectChartDir(cwd), fileName);
  const user = path.join(userChartDir(), fileName);
  const searched: string[] = [];
  for (const [candidate, tier] of [[project, "project"], [user, "user"]] as const) {
    searched.push(candidate);
    const st = statSync(candidate, { throwIfNoEntry: false });
    if (st?.isFile()) return { sourcePath: candidate, tier, searched };
  }
  throw new Error(`chart "${chart}" not found; searched: ${searched.join(", ")}`);
}

export function chartSourceHash(source: string | Uint8Array): string {
  return createHash("sha256").update(source).digest("hex");
}

/** Hash the raw bytes: UTF-8 decoding is lossy and could mask byte-level edits. */
export function readChartSource(sourcePath: string): { hash: string } {
  return { hash: chartSourceHash(readFileSync(sourcePath)) };
}

function validateEventTypeContract(value: unknown, index: number): WorkflowEventTypeContract {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`eventTypes[${index}] must be an object`);
  }
  const c = value as Record<string, unknown>;
  if (typeof c.type !== "string" || !c.type) throw new Error(`eventTypes[${index}].type must be a non-empty string`);
  if (typeof c.description !== "string") throw new Error(`eventTypes[${index}].description must be a string`);
  if (!c.payload || typeof c.payload !== "object" || Array.isArray(c.payload)) {
    throw new Error(`eventTypes[${index}].payload must be a JSON Schema object`);
  }
  return c as unknown as WorkflowEventTypeContract;
}

function validateModule(mod: Record<string, unknown>, sourcePath: string): WorkflowModule {
  const missing: string[] = [];
  for (const name of ["createSnapshot", "isTerminal", "stateFromSnapshot", "deliveryFromSnapshot", "eventForJobTerminal"]) {
    if (typeof mod[name] !== "function") missing.push(name);
  }
  if (!mod.chart || typeof mod.chart !== "object") missing.push("chart");
  if (!Array.isArray(mod.eventTypes)) missing.push("eventTypes");
  if (missing.length > 0) {
    throw new Error(`chart module ${sourcePath} is missing exports: ${missing.join(", ")}`);
  }
  const chart = mod.chart as Record<string, unknown>;
  if (typeof chart.id !== "string" || !chart.id) throw new Error(`chart module ${sourcePath}: chart.id must be a non-empty string`);
  if (!chart.root || typeof chart.root !== "object") throw new Error(`chart module ${sourcePath}: chart.root must be an object`);
  const eventTypes = (mod.eventTypes as unknown[]).map(validateEventTypeContract);
  const seenTypes = new Set<string>();
  for (const contract of eventTypes) {
    if (seenTypes.has(contract.type)) throw new Error(`chart module ${sourcePath}: duplicate eventTypes entry "${contract.type}"`);
    seenTypes.add(contract.type);
  }
  const root = chart.root as Record<string, unknown>;
  if ((root.type === "compound" || root.type === "parallel" || root.type === undefined) && !root.states) {
    // Root kinds that contain children must declare them; catching this at
    // load time beats throwing mid-job from the kernel.
    throw new Error(`chart module ${sourcePath}: chart.root must declare child states`);
  }
  return {
    chart: mod.chart as Chart<never, never, never>,
    eventTypes,
    createSnapshot: mod.createSnapshot as WorkflowModule["createSnapshot"],
    isTerminal: mod.isTerminal as WorkflowModule["isTerminal"],
    stateFromSnapshot: mod.stateFromSnapshot as WorkflowModule["stateFromSnapshot"],
    deliveryFromSnapshot: mod.deliveryFromSnapshot as WorkflowModule["deliveryFromSnapshot"],
    eventForJobTerminal: mod.eventForJobTerminal as WorkflowModule["eventForJobTerminal"],
  };
}

/**
 * Load a chart module from disk, pinned by source hash. When expectedHash is
 * supplied and the file no longer matches, throw ChartHashMismatchError rather
 * than loading a different graph (ADR 0001: staleness is version pinning).
 */
export async function loadChartModule(sourcePath: string, expectedHash?: string): Promise<LoadedChart> {
  const { hash } = readChartSource(sourcePath);
  if (expectedHash !== undefined && hash !== expectedHash) {
    throw new ChartHashMismatchError(sourcePath, expectedHash, hash);
  }
  let mod: unknown;
  try {
    mod = await import(`${pathToFileURL(sourcePath).href}?chart=${hash}`);
  } catch (e) {
    throw new Error(`chart module ${sourcePath} failed to load: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!mod || typeof mod !== "object") throw new Error(`chart module ${sourcePath} did not export a module object`);
  // The ESM loader re-read the file; if the source changed while it was being
  // evaluated, the evaluated code does not match the hash we pinned. Refuse
  // rather than bind a workflow to code its hash does not describe.
  const afterHash = readChartSource(sourcePath).hash;
  if (afterHash !== hash) {
    throw new ChartHashMismatchError(sourcePath, hash, afterHash);
  }
  const module = validateModule(mod as Record<string, unknown>, sourcePath);
  return { sourcePath, chartHash: hash, module };
}
