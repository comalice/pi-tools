import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type JobOperation =
  | "launch"
  | "list"
  | "status"
  | "stop"
  | "pipeline_launch"
  | "pipeline_list"
  | "pipeline_status"
  | "pipeline_approve"
  | "pipeline_cancel"
  | "workflow_launch"
  | "workflow_list"
  | "workflow_status"
  | "workflow_cancel"
  | "workflow_send_event";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
let pathNode: string | undefined;

function findNode(): string {
  // An explicit override wins and is validated by the call itself, so callers
  // can recover from a bad PATH without a restart.
  if (process.env.PI_JOBS_NODE) return process.env.PI_JOBS_NODE;
  if (pathNode) return pathNode;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, "node");
    const probe = spawnSync(candidate, ["--experimental-strip-types", "-e", ""], { stdio: "ignore", timeout: 5000 });
    if (!probe.error && probe.status === 0) { pathNode = candidate; return candidate; }
  }
  throw new Error("no compatible Node executable on PATH (needs --experimental-strip-types support); set PI_JOBS_NODE to one");
}

export function runJobOperation<T = unknown>(operation: JobOperation, input?: unknown): T {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-io-"));
  const resultPath = path.join(dir, "result.json");
  try {
    // The result rides a private temp file, not stdout: no buffer cap, and a
    // wrapper-script banner or stray diagnostic cannot corrupt the payload.
    const child = spawnSync(findNode(), ["--experimental-strip-types", cli, resultPath], {
      input: JSON.stringify({ operation, input }),
      timeout: 120_000,
      // stdout ignored on purpose; stderr carries the error message. Scrub
      // NODE_OPTIONS so --require hooks cannot print or inject into the child.
      stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    // Wrap spawn failures (ENOENT, EPIPE on a child that never reads stdin,
    // timeout kills) so callers get a stable, attributable message.
    if (child.error) throw new Error(`jobs CLI subprocess failed: ${child.error.message}`);
    if (child.status !== 0) {
      const stderr = child.stderr?.toString().trim();
      throw new Error(stderr || `jobs CLI exited ${child.status ?? child.signal}`);
    }
    return JSON.parse(readFileSync(resultPath, "utf8")) as T;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runJobOperationAsync<T = unknown>(
  operation: JobOperation,
  input?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new Error("aborted"));
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-io-"));
  const resultPath = path.join(dir, "result.json");
  let nodeBin: string;
  try {
    nodeBin = findNode();
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    return Promise.reject(err);
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    };
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cleanup();
      if (err) reject(err);
      else resolve(value as T);
    };

    const child = spawn(nodeBin, ["--experimental-strip-types", cli, resultPath], {
      stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, NODE_OPTIONS: "" },
    });

    const onAbort = () => {
      try { child.kill("SIGTERM"); } catch {}
      finish(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(new Error("jobs CLI subprocess timed out"));
    }, 120_000);
    timer.unref?.();

    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 16_384) stderr += chunk.toString();
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ operation, input }));

    child.once("error", (err) => {
      finish(new Error(`jobs CLI subprocess failed: ${err.message}`));
    });
    child.once("exit", (code, sig) => {
      if (code !== 0) {
        finish(new Error(stderr.trim() || `jobs CLI exited ${code ?? sig}`));
        return;
      }
      try {
        const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as T;
        finish(null, parsed);
      } catch (err) {
        finish(new Error(`jobs CLI result unreadable: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  });
}
