import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  ChartHashMismatchError,
  chartSourceHash,
  loadChartModule,
  readChartSource,
  resolveChart,
} from "../src/jobs/workflow-module.ts";

const dirs: string[] = [];
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wf-module-"));
  dirs.push(dir);
  return dir;
}

after(() => {
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function chartSource(id: string): string {
  return `
export const chart = { id: "${id}", root: { type: "atomic" } };
export const eventTypes = [];
export function createSnapshot(input) {
  return { snapshot: { value: "idle", context: { ...(input ?? {}) } }, effects: [] };
}
export function isTerminal() { return false; }
export function stateFromSnapshot() { return "idle"; }
export function deliveryFromSnapshot() { return null; }
export function eventForJobTerminal() { return null; }
`;
}

function writeChart(dir: string, name: string, id = "minimal"): string {
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${name}.chart.ts`);
  writeFileSync(p, chartSource(id));
  return p;
}

test("resolveChart: project tier wins over user tier", () => {
  const cwd = tmp();
  const agentDir = tmp();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const project = writeChart(path.join(cwd, ".agents", "workflows"), "dup", "project-chart");
  const user = writeChart(path.join(agentDir, "workflows"), "dup", "user-chart");

  const resolved = resolveChart("dup", cwd);
  assert.equal(resolved.sourcePath, project);
  assert.equal(resolved.tier, "project");

  const asUser = resolveChart("dup", tmp());
  assert.equal(asUser.sourcePath, user);
  assert.equal(asUser.tier, "user");
});

test("resolveChart: unknown name lists searched paths", () => {
  const cwd = tmp();
  process.env.PI_CODING_AGENT_DIR = tmp();
  assert.throws(
    () => resolveChart("missing", cwd),
    (e: Error) => e.message.includes(".agents/workflows/missing.chart.ts") && e.message.includes("workflows/missing.chart.ts"),
  );
});

test("resolveChart: relative and malformed paths are rejected", () => {
  const cwd = tmp();
  assert.throws(() => resolveChart("./charts/x.chart.ts", cwd), /absolute/);
  assert.throws(() => resolveChart("a/b.chart.ts", cwd), /absolute/);
  assert.throws(() => resolveChart("", cwd), /name or an absolute path/);
  assert.throws(() => resolveChart("/etc/passwd", cwd), /\.chart\.ts/);
  assert.throws(() => resolveChart(`${cwd}/nope.chart.ts`, cwd), /not found/);
});

test("resolveChart: absolute path resolves as explicit tier", () => {
  const cwd = tmp();
  const p = writeChart(tmp(), "explicit", "x");
  const resolved = resolveChart(p, cwd);
  assert.equal(resolved.sourcePath, p);
  assert.equal(resolved.tier, "explicit");
});

test("loadChartModule: validates the export contract", async () => {
  const p = writeChart(tmp(), "good");
  const loaded = await loadChartModule(p);
  assert.equal(loaded.module.chart.id, "minimal");
  assert.deepEqual(loaded.module.eventTypes, []);
  assert.equal(loaded.chartHash, readChartSource(p).hash);

  const bad = path.join(tmp(), "bad.chart.ts");
  writeFileSync(bad, "export const chart = { id: 'x', root: {} };\n");
  await assert.rejects(() => loadChartModule(bad), /missing exports/);

  const broken = path.join(tmp(), "broken.chart.ts");
  writeFileSync(broken, "export const chart = { id: 'x' };\nthrow new Error('boom');\n");
  await assert.rejects(() => loadChartModule(broken), /failed to load/);
});

test("loadChartModule: hash pinning dead-letters on source drift", async () => {
  const p = writeChart(tmp(), "pinned", "v1");
  const first = await loadChartModule(p);
  writeFileSync(p, chartSource("v2"));
  const { hash: v2Hash } = readChartSource(p);

  await assert.rejects(
    () => loadChartModule(p, first.chartHash),
    (e: Error) => e instanceof ChartHashMismatchError && e.expected === first.chartHash && e.actual === v2Hash,
  );
  // Loading with the current hash picks up the new source.
  const second = await loadChartModule(p, v2Hash);
  assert.equal(second.module.chart.id, "v2");
});

test("loadChartModule: same hash serves the cached module instance", async () => {
  const p = writeChart(tmp(), "cached");
  const a = await loadChartModule(p);
  const b = await loadChartModule(p);
  // Same hash -> same module URL -> the loader reuses one module instance.
  assert.equal(a.module.chart, b.module.chart);
});

test("chartSourceHash is stable for identical bytes", () => {
  assert.equal(chartSourceHash("abc"), chartSourceHash(Buffer.from("abc")));
});
