import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JobsController, defaultDeliverWake, type WakeDeliveryRequest } from "../src/jobs/controller.ts";
import { jobStatus, launchJob } from "../src/jobs/core.ts";
import {
  liveSessionSocketPath,
  startLiveSessionServer,
  tryDeliverLiveWake,
  type LiveWakePayload,
} from "../src/jobs/live.ts";
import { waitForJobs, waitForPipeline } from "../src/jobs/wait.ts";
import { runJobOperationAsync } from "../src/jobs/bridge.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function captureHeadlessWake(options: {
  dir: string;
  schedDir: string;
  sessionId: string;
  agentDir?: string;
  sessionFile?: string;
  sessionIdEnv?: string;
  controllerCwd?: string;
  requestCwd?: string;
}) {
  const fakePiLog = path.join(options.dir, "fake-pi.log");
  const fakePi = path.join(options.dir, "fake-pi.sh");
  writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\0' "$@" >> "${fakePiLog}"\nexit 0\n`, { mode: 0o755 });
  const keys = [
    "PI_BIN",
    "PI_SCHEDULE_DIR",
    "PI_CODING_AGENT_DIR",
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
    "PI_CODING_AGENT_SESSION_DIR",
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  const previousCwd = process.cwd();
  process.env.PI_BIN = fakePi;
  process.env.PI_SCHEDULE_DIR = options.schedDir;
  if (options.agentDir) process.env.PI_CODING_AGENT_DIR = options.agentDir;
  else delete process.env.PI_CODING_AGENT_DIR;
  if (options.sessionIdEnv) process.env.PI_SESSION_ID = options.sessionIdEnv;
  else delete process.env.PI_SESSION_ID;
  if (options.sessionFile) process.env.PI_SESSION_FILE = options.sessionFile;
  else delete process.env.PI_SESSION_FILE;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  if (options.controllerCwd) process.chdir(options.controllerCwd);
  try {
    const result = await defaultDeliverWake({
      jobId: randomUUID(),
      group: "capture-test",
      attempt: 1,
      outcome: "succeeded",
      wake: {
        session: options.sessionId,
        prompt: "Capture headless wake.",
        cwd: options.requestCwd ?? options.dir,
      },
      log: "",
      exitCode: 0,
      signal: null,
      error: null,
    }, options.dir);
    const args = existsSync(fakePiLog)
      ? readFileSync(fakePiLog).toString().split("\0").filter(Boolean)
      : [];
    return { result, args };
  } finally {
    process.chdir(previousCwd);
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("waitForJobs waits for multiple jobs, emits progress, and stops once all are terminal", async () => {
  const states: Record<string, string[]> = {
    j1: ["launching", "running", "succeeded"],
    j2: ["running", "running", "failed"],
  };
  const idx: Record<string, number> = { j1: 0, j2: 0 };
  const progress: string[] = [];
  let fakeNow = 1000;

  const res = await waitForJobs({
    ids: ["j1", "j2"],
    timeoutSeconds: 60,
    pollIntervalMs: 100,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    onProgress: (summary) => { progress.push(summary); },
    fetchStatus: async (id) => {
      const list = states[id];
      const state = list[Math.min(idx[id]++, list.length - 1)];
      return { id, state };
    },
  });

  assert.equal(res.completed, true);
  assert.equal(res.timedOut, false);
  assert.equal(res.cancelled, false);
  assert.deepEqual(res.jobs.map((j) => [j.id, j.state]), [
    ["j1", "succeeded"],
    ["j2", "failed"],
  ]);
  assert.ok(progress.length >= 2, `expected progress updates, got ${progress.length}`);
});

test("waitForJobs returns timedOut when deadline expires", async () => {
  let fakeNow = 0;
  const res = await waitForJobs({
    ids: ["j1"],
    timeoutSeconds: 2,
    pollIntervalMs: 500,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    fetchStatus: async (id) => ({ id, state: "running" }),
  });

  assert.equal(res.completed, false);
  assert.equal(res.timedOut, true);
  assert.equal(res.cancelled, false);
  assert.equal(res.jobs.length, 1);
  assert.equal(res.jobs[0].state, "running");
});

test("waitForJobs returns cancelled immediately when AbortSignal fires", async () => {
  const ac = new AbortController();
  let calls = 0;

  const res = await waitForJobs({
    ids: ["j1"],
    timeoutSeconds: 60,
    pollIntervalMs: 10_000,
    signal: ac.signal,
    fetchStatus: async (id) => {
      calls += 1;
      if (calls === 1) {
        setTimeout(() => ac.abort(), 15);
      }
      return { id, state: "running" };
    },
  });

  assert.equal(res.completed, false);
  assert.equal(res.timedOut, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.jobs[0]?.state, "running");
});

test("waitForJobs validates ids and timeoutSeconds", async () => {
  await assert.rejects(
    () => waitForJobs({ ids: [], fetchStatus: async (id) => ({ id, state: "succeeded" }) }),
    /between 1 and 32/,
  );
  await assert.rejects(
    () => waitForJobs({ ids: ["j1"], timeoutSeconds: 0, fetchStatus: async (id) => ({ id, state: "succeeded" }) }),
    /between 1 and 3600/,
  );
});

test("waitForPipeline stops on awaiting_approval and marks pausedForApproval", async () => {
  const states = ["diagnosing", "awaiting_approval"];
  let i = 0;
  let fakeNow = 0;
  const progress: string[] = [];

  const res = await waitForPipeline({
    id: "wf-1",
    timeoutSeconds: 60,
    pollIntervalMs: 100,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    onProgress: (s) => { progress.push(s); },
    fetchStatus: async (id) => ({ id, state: states[Math.min(i++, states.length - 1)] }),
  });

  assert.equal(res.completed, false);
  assert.equal(res.pausedForApproval, true);
  assert.equal(res.timedOut, false);
  assert.equal(res.cancelled, false);
  assert.equal(res.pipeline?.state, "awaiting_approval");
  assert.equal(progress.length, 1);
});

test("waitForPipeline returns completed=true when pipeline finishes", async () => {
  const states = ["implementing", "reviewing", "completed"];
  let i = 0;
  let fakeNow = 0;

  const res = await waitForPipeline({
    id: "wf-2",
    timeoutSeconds: 60,
    pollIntervalMs: 100,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    fetchStatus: async (id) => ({ id, state: states[Math.min(i++, states.length - 1)] }),
  });

  assert.equal(res.completed, true);
  assert.equal(res.pausedForApproval, false);
  assert.equal(res.pipeline?.state, "completed");
});

test("liveSessionSocketPath hashes overly long session IDs to stay within Unix socket limits", async () => {
  const dir = makeTempDir("pi-live-long-");
  try {
    const longSession = `sess-${"a".repeat(120)}`;
    const sockPath = liveSessionSocketPath(dir, longSession);
    assert.ok(Buffer.byteLength(sockPath, "utf8") <= 104, `socket path too long: ${sockPath.length}`);

    const received: LiveWakePayload[] = [];
    const server = await startLiveSessionServer({
      dir,
      sessionId: longSession,
      onWake: (p) => { received.push(p); },
    });
    try {
      const res = await tryDeliverLiveWake({
        dir,
        sessionId: longSession,
        payload: { type: "wake", jobId: "j1", group: "g", outcome: "succeeded", prompt: "hello" },
      });
      assert.deepEqual(res, { delivered: true });
      assert.equal(received.length, 1);
      assert.equal(received[0].prompt, "hello");
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tryDeliverLiveWake falls back when socket is missing or stale (ECONNREFUSED)", async () => {
  const dir = makeTempDir("pi-live-fallback-");
  try {
    // 1. Missing socket -> fallback: true
    const missing = await tryDeliverLiveWake({
      dir,
      sessionId: "no-such-session",
      payload: { type: "wake", jobId: "j1", group: "g", outcome: "succeeded", prompt: "hi" },
    });
    assert.equal(missing.delivered, false);
    assert.equal(missing.fallback, true);

    // 2. Stale socket file left after crash -> ECONNREFUSED -> fallback: true
    const staleSession = "stale-session";
    const sockPath = liveSessionSocketPath(dir, staleSession);
    const tmpSrv = await startLiveSessionServer({ dir, sessionId: staleSession, onWake: () => {} });
    // Close underlying server without unlinking by creating a fresh listener then closing raw socket:
    await tmpSrv.close();
    const rawSrv = net.createServer();
    await new Promise<void>((r) => rawSrv.listen(sockPath, r));
    rawSrv.close(); // leaves socket file on disk in some setups; if unlinked, write a dummy non-listening socket
    if (existsSync(sockPath)) {
      const stale = await tryDeliverLiveWake({
        dir,
        sessionId: staleSession,
        payload: { type: "wake", jobId: "j1", group: "g", outcome: "succeeded", prompt: "hi" },
      });
      assert.equal(stale.delivered, false);
      assert.equal(stale.fallback, true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tryDeliverLiveWake does not fall back to headless if live session hangs after connect", async () => {
  const dir = makeTempDir("pi-live-hang-");
  try {
    const sessionId = "hanging-session";
    const sockPath = liveSessionSocketPath(dir, sessionId);
    const liveDir = path.dirname(sockPath);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(liveDir, { recursive: true, mode: 0o700 });

    const sockets: net.Socket[] = [];
    const srv = net.createServer((conn) => {
      sockets.push(conn);
      // Accept connection and read payload, but never reply.
      conn.resume();
    });
    await new Promise<void>((r) => srv.listen(sockPath, r));

    try {
      const res = await tryDeliverLiveWake({
        dir,
        sessionId,
        payload: { type: "wake", jobId: "j1", group: "g", outcome: "succeeded", prompt: "hi" },
        timeoutMs: 120,
      });
      assert.equal(res.delivered, false);
      assert.equal(res.fallback, false);
      assert.match(res.error, /timed out/);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultDeliverWake delivers to live interactive session without spawning headless pi, and falls back when closed", async () => {
  const dir = makeTempDir("pi-live-deliver-");
  const schedDir = makeTempDir("pi-live-sched-");
  const fakePiLog = path.join(dir, "fake-pi.log");
  const fakePi = path.join(dir, "fake-pi.sh");
  writeFileSync(
    fakePi,
    `#!/bin/sh\necho "$@" >> "${fakePiLog}"\nexit 0\n`,
    { mode: 0o755 },
  );
  chmodSync(fakePi, 0o755);

  const prevPiBin = process.env.PI_BIN;
  const prevSchedDir = process.env.PI_SCHEDULE_DIR;
  process.env.PI_BIN = fakePi;
  process.env.PI_SCHEDULE_DIR = schedDir;

  try {
    const sessionId = "live-sess-1";
    const req: WakeDeliveryRequest = {
      jobId: randomUUID(),
      group: "centurion",
      attempt: 1,
      outcome: "succeeded",
      wake: {
        session: sessionId,
        prompt: "Review finished; inspect findings.",
        cwd: dir,
        maxRetries: 3,
        model: "gpt-test",
      },
      log: path.join(dir, "job.log"),
      exitCode: 0,
      signal: null,
      error: null,
    };

    const received: LiveWakePayload[] = [];
    const srv = await startLiveSessionServer({
      dir,
      sessionId,
      onWake: (p) => { received.push(p); },
    });

    try {
      const liveRes = await defaultDeliverWake(req, dir);
      assert.deepEqual(liveRes, { ok: true });
      assert.equal(received.length, 1);
      assert.match(received[0].prompt, /Review finished; inspect findings\./);
      assert.match(received[0].prompt, /requested model gpt-test/);
      assert.equal(existsSync(fakePiLog), false, "headless pi must not run when live session is attached");
    } finally {
      await srv.close();
    }

    // Now that the interactive session is closed, defaultDeliverWake should fall back to headless pi.
    const fallbackRes = await defaultDeliverWake(req, dir);
    assert.deepEqual(fallbackRes, { ok: true });
    assert.equal(existsSync(fakePiLog), true, "headless pi should run when live session is closed");
    const argsLogged = readFileSync(fakePiLog, "utf8");
    assert.match(argsLogged, new RegExp(`--session ${sessionId}`));
    assert.match(argsLogged, /--model gpt-test/);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN; else process.env.PI_BIN = prevPiBin;
    if (prevSchedDir === undefined) delete process.env.PI_SCHEDULE_DIR; else process.env.PI_SCHEDULE_DIR = prevSchedDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(schedDir, { recursive: true, force: true });
  }
});

test("defaultDeliverWake uses matching PI_SESSION_FILE for headless persona sessions", async () => {
  const dir = makeTempDir("pi-persona-deliver-");
  const schedDir = makeTempDir("pi-persona-sched-");
  const fakePiLog = path.join(dir, "fake-pi.log");
  const fakePi = path.join(dir, "fake-pi.sh");
  const sessionId = randomUUID();
  const sessionFile = path.join(dir, "persona-session.jsonl");
  writeFileSync(sessionFile, "");
  writeFileSync(
    fakePi,
    `#!/bin/sh\nprintf '%s\\0' "$@" >> "${fakePiLog}"\nexit 0\n`,
    { mode: 0o755 },
  );

  const prevPiBin = process.env.PI_BIN;
  const prevSchedDir = process.env.PI_SCHEDULE_DIR;
  const prevSessionId = process.env.PI_SESSION_ID;
  const prevSessionFile = process.env.PI_SESSION_FILE;
  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_BIN = fakePi;
  process.env.PI_SCHEDULE_DIR = schedDir;
  process.env.PI_SESSION_ID = sessionId;
  process.env.PI_SESSION_FILE = sessionFile;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;

  try {
    const req: WakeDeliveryRequest = {
      jobId: randomUUID(),
      group: "persona-test",
      attempt: 1,
      outcome: "succeeded",
      wake: { session: sessionId, prompt: "Inspect persona wake.", cwd: dir },
      log: path.join(dir, "job.log"),
      exitCode: 0,
      signal: null,
      error: null,
    };
    const result = await defaultDeliverWake(req, dir);
    assert.deepEqual(result, { ok: true });
    const args = readFileSync(fakePiLog).toString().split("\0").filter(Boolean);
    assert.equal(args[0], "--session");
    assert.equal(args[1], sessionFile);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN; else process.env.PI_BIN = prevPiBin;
    if (prevSchedDir === undefined) delete process.env.PI_SCHEDULE_DIR; else process.env.PI_SCHEDULE_DIR = prevSchedDir;
    if (prevSessionId === undefined) delete process.env.PI_SESSION_ID; else process.env.PI_SESSION_ID = prevSessionId;
    if (prevSessionFile === undefined) delete process.env.PI_SESSION_FILE; else process.env.PI_SESSION_FILE = prevSessionFile;
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(schedDir, { recursive: true, force: true });
  }
});

test("defaultDeliverWake discovers a unique persona session without session-specific environment", async () => {
  const dir = makeTempDir("pi-persona-discover-");
  const schedDir = makeTempDir("pi-persona-discover-sched-");
  const agentDir = path.join(dir, "agent");
  const fakePiLog = path.join(dir, "fake-pi.log");
  const fakePi = path.join(dir, "fake-pi.sh");
  const sessionId = randomUUID();
  const sessionFile = path.join(
    agentDir,
    "personas",
    "rowan",
    "sessions",
    `2026-12-30T21-00-00-000Z_${sessionId}.jsonl`,
  );
  mkdirSync(path.dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, "");
  writeFileSync(
    fakePi,
    `#!/bin/sh\nprintf '%s\\0' "$@" >> "${fakePiLog}"\nexit 0\n`,
    { mode: 0o755 },
  );

  const prevPiBin = process.env.PI_BIN;
  const prevSchedDir = process.env.PI_SCHEDULE_DIR;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevSessionId = process.env.PI_SESSION_ID;
  const prevSessionFile = process.env.PI_SESSION_FILE;
  const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_BIN = fakePi;
  process.env.PI_SCHEDULE_DIR = schedDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SESSION_ID;
  delete process.env.PI_SESSION_FILE;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;

  try {
    const req: WakeDeliveryRequest = {
      jobId: randomUUID(),
      group: "persona-discovery-test",
      attempt: 1,
      outcome: "succeeded",
      wake: { session: sessionId, prompt: "Inspect discovered persona wake.", cwd: dir },
      log: path.join(dir, "job.log"),
      exitCode: 0,
      signal: null,
      error: null,
    };
    const result = await defaultDeliverWake(req, dir);
    assert.deepEqual(result, { ok: true });
    const args = readFileSync(fakePiLog).toString().split("\0").filter(Boolean);
    assert.equal(args[0], "--session");
    assert.equal(args[1], sessionFile);
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN; else process.env.PI_BIN = prevPiBin;
    if (prevSchedDir === undefined) delete process.env.PI_SCHEDULE_DIR; else process.env.PI_SCHEDULE_DIR = prevSchedDir;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevSessionId === undefined) delete process.env.PI_SESSION_ID; else process.env.PI_SESSION_ID = prevSessionId;
    if (prevSessionFile === undefined) delete process.env.PI_SESSION_FILE; else process.env.PI_SESSION_FILE = prevSessionFile;
    if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(schedDir, { recursive: true, force: true });
  }
});

test("defaultDeliverWake does not guess when persona session matches are ambiguous", async () => {
  const dir = makeTempDir("pi-persona-ambiguous-");
  const schedDir = makeTempDir("pi-persona-ambiguous-sched-");
  const agentDir = path.join(dir, "agent");
  const fakePiLog = path.join(dir, "fake-pi.log");
  const fakePi = path.join(dir, "fake-pi.sh");
  const sessionId = randomUUID();
  for (const persona of ["rowan", "calder"]) {
    const sessionFile = path.join(agentDir, "personas", persona, "sessions", `${sessionId}.jsonl`);
    mkdirSync(path.dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, "");
  }
  writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\0' "$@" >> "${fakePiLog}"\nexit 0\n`, { mode: 0o755 });

  const prevPiBin = process.env.PI_BIN;
  const prevSchedDir = process.env.PI_SCHEDULE_DIR;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevSessionId = process.env.PI_SESSION_ID;
  const prevSessionFile = process.env.PI_SESSION_FILE;
  process.env.PI_BIN = fakePi;
  process.env.PI_SCHEDULE_DIR = schedDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SESSION_ID;
  delete process.env.PI_SESSION_FILE;

  try {
    const req: WakeDeliveryRequest = {
      jobId: randomUUID(),
      group: "persona-ambiguity-test",
      attempt: 1,
      outcome: "succeeded",
      wake: { session: sessionId, prompt: "Inspect ambiguous wake.", cwd: dir },
      log: path.join(dir, "job.log"),
      exitCode: 0,
      signal: null,
      error: null,
    };
    const result = await defaultDeliverWake(req, dir);
    assert.equal(result.ok, false);
    assert.match(result.error, /ambiguous/i);
    assert.equal(existsSync(fakePiLog), false, "ambiguous wakes must not spawn Pi");
  } finally {
    if (prevPiBin === undefined) delete process.env.PI_BIN; else process.env.PI_BIN = prevPiBin;
    if (prevSchedDir === undefined) delete process.env.PI_SCHEDULE_DIR; else process.env.PI_SCHEDULE_DIR = prevSchedDir;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevSessionId === undefined) delete process.env.PI_SESSION_ID; else process.env.PI_SESSION_ID = prevSessionId;
    if (prevSessionFile === undefined) delete process.env.PI_SESSION_FILE; else process.env.PI_SESSION_FILE = prevSessionFile;
    rmSync(dir, { recursive: true, force: true });
    rmSync(schedDir, { recursive: true, force: true });
  }
});

test("defaultDeliverWake does not suffix-match a different session ID", async () => {
  const dir = makeTempDir("pi-persona-decoy-");
  const schedDir = makeTempDir("pi-persona-decoy-sched-");
  const agentDir = path.join(dir, "agent");
  const decoy = path.join(
    agentDir,
    "personas",
    "rowan",
    "sessions",
    "2026-12-30T21-00-00-000Z_foo_bar.jsonl",
  );
  mkdirSync(path.dirname(decoy), { recursive: true });
  writeFileSync(decoy, "");
  const { result, args } = await captureHeadlessWake({
    dir,
    schedDir,
    agentDir,
    sessionId: "bar",
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(args[0], "--session");
  assert.equal(args[1], "bar");
  assert.equal(args.includes(decoy), false);
  rmSync(dir, { recursive: true, force: true });
  rmSync(schedDir, { recursive: true, force: true });
});

test("defaultDeliverWake rejects invalid session IDs before headless spawn", async () => {
  const dir = makeTempDir("pi-invalid-session-");
  const schedDir = makeTempDir("pi-invalid-session-sched-");
  const { result, args } = await captureHeadlessWake({
    dir,
    schedDir,
    sessionId: "../escape",
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /invalid session/i);
  assert.deepEqual(args, [], "invalid IDs must not spawn Pi");
  rmSync(dir, { recursive: true, force: true });
  rmSync(schedDir, { recursive: true, force: true });
});

test("defaultDeliverWake resolves relative session files against the controller cwd", async () => {
  const dir = makeTempDir("pi-relative-session-");
  const schedDir = makeTempDir("pi-relative-session-sched-");
  const controllerCwd = path.join(dir, "controller");
  const requestCwd = path.join(dir, "request");
  mkdirSync(controllerCwd, { recursive: true });
  mkdirSync(requestCwd, { recursive: true });
  const sessionId = randomUUID();
  writeFileSync(path.join(controllerCwd, "persona.jsonl"), "");
  const { result, args } = await captureHeadlessWake({
    dir,
    schedDir,
    sessionId,
    sessionIdEnv: sessionId,
    sessionFile: "persona.jsonl",
    controllerCwd,
    requestCwd,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(args[0], "--session");
  assert.equal(args[1], path.join(controllerCwd, "persona.jsonl"));
  rmSync(dir, { recursive: true, force: true });
  rmSync(schedDir, { recursive: true, force: true });
});

test("JobsController delivers completion wake live when interactive session server is running", async () => {
  const dir = makeTempDir("pi-live-ctrl-");
  const sessionId = `sess-${randomUUID()}`;
  const received: LiveWakePayload[] = [];

  const prevPiBin = process.env.PI_BIN;
  // Trap: if headless fallback ever runs, fail loudly.
  process.env.PI_BIN = "/bin/false";

  const liveSrv = await startLiveSessionServer({
    dir,
    sessionId,
    onWake: (p) => { received.push(p); },
  });
  const controller = new JobsController({
    dir,
    reconcileIntervalMs: 500,
    backoffBaseMs: 50,
  });
  await controller.start();

  try {
    const jobId = randomUUID();
    launchJob(
      {
        id: jobId,
        group: "live-test",
        argv: ["/bin/sh", "-c", "echo done"],
        cwd: dir,
        ownerSession: sessionId,
        wake: {
          session: sessionId,
          prompt: "Check live wake delivery.",
          maxRetries: 2,
        },
      },
      { dir },
    );

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const st = jobStatus(jobId, { dir });
      if (st.delivery.state === "acked") break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const final = jobStatus(jobId, { dir });
    assert.equal(final.state, "succeeded");
    assert.equal(final.delivery.state, "acked");
    assert.equal(received.length, 1);
    assert.equal(received[0].jobId, jobId);
    assert.match(received[0].prompt, /Check live wake delivery\./);
  } finally {
    await controller.stop();
    await liveSrv.close();
    if (prevPiBin === undefined) delete process.env.PI_BIN; else process.env.PI_BIN = prevPiBin;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runJobOperationAsync lists jobs asynchronously and respects AbortSignal", async () => {
  const dir = makeTempDir("pi-bridge-async-");
  const prevDir = process.env.PI_JOBS_DIR;
  process.env.PI_JOBS_DIR = dir;
  try {
    const jobs = await runJobOperationAsync<unknown[]>("list", { allSessions: true });
    assert.deepEqual(jobs, []);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => runJobOperationAsync("list", {}, ac.signal), /aborted/);
  } finally {
    if (prevDir === undefined) delete process.env.PI_JOBS_DIR; else process.env.PI_JOBS_DIR = prevDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
