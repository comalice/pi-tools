import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const SESSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/;
const MAX_UNIX_PATH_BYTES = 100;
const MAX_LINE_BYTES = 64 * 1024;

export interface LiveWakePayload {
  type: "wake";
  jobId: string;
  group: string;
  outcome: string;
  prompt: string;
  model?: string;
}

export type LiveWakeDeliverResult =
  | { delivered: true }
  | { delivered: false; fallback: boolean; error: string };

export interface LiveSessionServer {
  socketPath: string;
  close(): Promise<void>;
}

export function defaultJobsDir(dir?: string): string {
  return path.resolve(
    dir ??
      process.env.PI_JOBS_DIR ??
      path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "jobs"),
  );
}

export function isValidSessionId(sessionId: string): boolean {
  return typeof sessionId === "string" && SESSION_PATTERN.test(sessionId);
}

export function liveSessionSocketPath(dir: string, sessionId: string): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error("invalid sessionId");
  }
  const liveDir = path.join(path.resolve(dir), "live");
  const direct = path.join(liveDir, `${sessionId}.sock`);
  if (Buffer.byteLength(direct, "utf8") <= MAX_UNIX_PATH_BYTES) {
    return direct;
  }
  const hashed = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return path.join(liveDir, `${hashed}.sock`);
}

export async function startLiveSessionServer(options: {
  dir?: string;
  sessionId: string;
  onWake: (payload: LiveWakePayload) => void | Promise<void>;
}): Promise<LiveSessionServer> {
  const baseDir = defaultJobsDir(options.dir);
  const socketPath = liveSessionSocketPath(baseDir, options.sessionId);
  const liveDir = path.dirname(socketPath);
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  try { chmodSync(liveDir, 0o700); } catch {}
  try { unlinkSync(socketPath); } catch {}

  const sockets = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    sockets.add(conn);
    conn.on("close", () => { sockets.delete(conn); });
    conn.on("error", () => {});

    let buf = "";
    let handled = false;
    const reply = (obj: { ok: boolean; error?: string }) => {
      if (handled) return;
      handled = true;
      try {
        conn.end(`${JSON.stringify(obj)}\n`);
      } catch {}
    };

    conn.on("data", (chunk) => {
      if (handled) return;
      buf += chunk.toString("utf8");
      if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) {
        reply({ ok: false, error: "payload too large" });
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        reply({ ok: false, error: "invalid JSON" });
        return;
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        (parsed as LiveWakePayload).type !== "wake" ||
        typeof (parsed as LiveWakePayload).prompt !== "string" ||
        !(parsed as LiveWakePayload).prompt.trim()
      ) {
        reply({ ok: false, error: "invalid wake payload" });
        return;
      }
      Promise.resolve(options.onWake(parsed as LiveWakePayload))
        .then(() => reply({ ok: true }))
        .catch((err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      try { chmodSync(socketPath, 0o600); } catch {}
      resolve();
    });
  });
  server.unref();

  let closed = false;
  return {
    socketPath,
    async close() {
      if (closed) return;
      closed = true;
      for (const sock of sockets) {
        try { sock.destroy(); } catch {}
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try { unlinkSync(socketPath); } catch {}
    },
  };
}

export function tryDeliverLiveWake(options: {
  dir?: string;
  sessionId: string;
  payload: LiveWakePayload;
  timeoutMs?: number;
}): Promise<LiveWakeDeliverResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  let socketPath: string;
  try {
    socketPath = liveSessionSocketPath(defaultJobsDir(options.dir), options.sessionId);
  } catch (err) {
    return Promise.resolve({
      delivered: false,
      fallback: true,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let buf = "";

    const finish = (res: LiveWakeDeliverResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(res);
    };

    const sock = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      finish({
        delivered: false,
        // Only fall back to headless if we never connected; after sending the
        // payload, falling back risks double-delivery to both live + headless.
        fallback: !connected,
        error: connected ? "live session wake ack timed out" : "live session connect timed out",
      });
    }, timeoutMs);
    timer.unref?.();

    sock.once("connect", () => {
      connected = true;
      sock.write(`${JSON.stringify(options.payload)}\n`);
    });

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      try {
        const res = JSON.parse(line) as { ok?: boolean; error?: string };
        if (res.ok === true) {
          finish({ delivered: true });
        } else {
          finish({
            delivered: false,
            fallback: false,
            error: res.error || "live session rejected wake",
          });
        }
      } catch {
        finish({
          delivered: false,
          fallback: false,
          error: "invalid response from live session",
        });
      }
    });

    sock.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? "";
      const unreachable = !connected && (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK");
      finish({
        delivered: false,
        fallback: unreachable,
        error: `live session socket error: ${err.message}`,
      });
    });

    sock.once("close", () => {
      if (!settled) {
        finish({
          delivered: false,
          fallback: !connected,
          error: connected ? "live session closed before ack" : "live session socket closed",
        });
      }
    });
  });
}
