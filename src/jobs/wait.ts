export const TERMINAL_JOB_STATES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

export const PIPELINE_WAIT_DONE_STATES = new Set([
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
]);

export const WORKFLOW_WAIT_DONE_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export interface JobStatusLike {
  id: string;
  group?: string;
  state: string;
  exitCode?: number | null;
  signal?: string | null;
  error?: string | null;
  log?: string;
}

export interface PipelineStatusLike {
  id: string;
  group?: string;
  state: string;
  error?: string | null;
}

export interface WorkflowStatusLike {
  id: string;
  group?: string;
  kind?: string;
  state: string;
  error?: string | null;
}

export interface WaitForJobsOptions<T extends JobStatusLike = JobStatusLike> {
  ids: string[];
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  fetchStatus: (id: string, signal?: AbortSignal) => Promise<T>;
  onProgress?: (summary: string, jobs: T[]) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface WaitForJobsResult<T extends JobStatusLike = JobStatusLike> {
  completed: boolean;
  timedOut: boolean;
  cancelled: boolean;
  elapsedMs: number;
  jobs: T[];
}

export interface WaitForPipelineOptions<T extends PipelineStatusLike = PipelineStatusLike> {
  id: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  fetchStatus: (id: string, signal?: AbortSignal) => Promise<T>;
  onProgress?: (summary: string, pipeline: T) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface WaitForPipelineResult<T extends PipelineStatusLike = PipelineStatusLike> {
  completed: boolean;
  pausedForApproval: boolean;
  timedOut: boolean;
  cancelled: boolean;
  elapsedMs: number;
  pipeline: T | null;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function nextPollDelay(attempt: number, maxPollMs: number): number {
  const ramp = [250, 500, 1000, maxPollMs];
  const base = ramp[Math.min(attempt, ramp.length - 1)];
  return Math.min(base, maxPollMs);
}

function summarizeJobs(jobs: JobStatusLike[], elapsedMs: number): string {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    counts.set(job.state, (counts.get(job.state) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([state, count]) => `${state}=${count}`);
  const secs = Math.floor(elapsedMs / 1000);
  return `Waiting on ${jobs.length} job(s) (${secs}s): ${parts.join(", ")}`;
}

export async function waitForJobs<T extends JobStatusLike>(
  options: WaitForJobsOptions<T>,
): Promise<WaitForJobsResult<T>> {
  const uniqueIds = [...new Set(options.ids)];
  if (uniqueIds.length === 0 || uniqueIds.length > 32) {
    throw new Error("ids must contain between 1 and 32 unique job IDs");
  }
  const timeoutSeconds = options.timeoutSeconds ?? 600;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
    throw new Error("timeoutSeconds must be between 1 and 3600");
  }

  const maxPollMs = Math.max(50, options.pollIntervalMs ?? 2000);
  const sleepFn = options.sleep ?? abortableSleep;
  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const deadline = startedAt + timeoutSeconds * 1000;

  const latest = new Map<string, T>();
  const pending = new Set<string>(uniqueIds);
  let lastProgressKey = "";
  let lastProgressAt = 0;
  let attempt = 0;

  const orderedJobs = () => uniqueIds.map((id) => latest.get(id)).filter((j): j is T => j !== undefined);

  while (true) {
    if (options.signal?.aborted) {
      return {
        completed: false,
        timedOut: false,
        cancelled: true,
        elapsedMs: Math.max(0, nowFn() - startedAt),
        jobs: orderedJobs(),
      };
    }

    for (const id of [...pending]) {
      if (options.signal?.aborted) break;
      try {
        const status = await options.fetchStatus(id, options.signal);
        latest.set(id, status);
        if (TERMINAL_JOB_STATES.has(status.state)) {
          pending.delete(id);
        }
      } catch (err) {
        if (options.signal?.aborted) break;
        throw err;
      }
    }

    const elapsedMs = Math.max(0, nowFn() - startedAt);
    const jobs = orderedJobs();

    if (options.signal?.aborted) {
      return { completed: false, timedOut: false, cancelled: true, elapsedMs, jobs };
    }
    if (pending.size === 0) {
      return { completed: true, timedOut: false, cancelled: false, elapsedMs, jobs };
    }
    if (nowFn() >= deadline) {
      return { completed: false, timedOut: true, cancelled: false, elapsedMs, jobs };
    }

    const progressKey = jobs.map((j) => `${j.id}:${j.state}`).join(",");
    if (options.onProgress && (progressKey !== lastProgressKey || nowFn() - lastProgressAt >= 10_000)) {
      lastProgressKey = progressKey;
      lastProgressAt = nowFn();
      options.onProgress(summarizeJobs(jobs, elapsedMs), jobs);
    }

    const remainingMs = Math.max(0, deadline - nowFn());
    const delayMs = Math.min(nextPollDelay(attempt, maxPollMs), remainingMs);
    attempt += 1;
    if (delayMs > 0) {
      await sleepFn(delayMs, options.signal);
    }
  }
}

export interface WaitForWorkflowOptions<T extends WorkflowStatusLike = WorkflowStatusLike> {
  id: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  fetchStatus: (id: string, signal?: AbortSignal) => Promise<T>;
  onProgress?: (summary: string, workflow: T) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface WaitForWorkflowResult<T extends WorkflowStatusLike = WorkflowStatusLike> {
  completed: boolean;
  timedOut: boolean;
  cancelled: boolean;
  elapsedMs: number;
  workflow: T | null;
}

/** Wait for a generic workflow to reach a terminal state (completed/failed/cancelled). */
export async function waitForWorkflow<T extends WorkflowStatusLike>(
  options: WaitForWorkflowOptions<T>,
): Promise<WaitForWorkflowResult<T>> {
  if (!options.id || typeof options.id !== "string") {
    throw new Error("workflow id is required");
  }
  const timeoutSeconds = options.timeoutSeconds ?? 600;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
    throw new Error("timeoutSeconds must be between 1 and 3600");
  }

  const maxPollMs = Math.max(50, options.pollIntervalMs ?? 2000);
  const sleepFn = options.sleep ?? abortableSleep;
  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const deadline = startedAt + timeoutSeconds * 1000;

  let latest: T | null = null;
  let lastState = "";
  let lastProgressAt = 0;
  let attempt = 0;

  while (true) {
    if (options.signal?.aborted) {
      return { completed: false, timedOut: false, cancelled: true, elapsedMs: Math.max(0, nowFn() - startedAt), workflow: latest };
    }

    try {
      latest = await options.fetchStatus(options.id, options.signal);
    } catch (err) {
      if (options.signal?.aborted) {
        return { completed: false, timedOut: false, cancelled: true, elapsedMs: Math.max(0, nowFn() - startedAt), workflow: latest };
      }
      throw err;
    }

    const elapsedMs = Math.max(0, nowFn() - startedAt);
    if (WORKFLOW_WAIT_DONE_STATES.has(latest.state)) {
      return { completed: true, timedOut: false, cancelled: false, elapsedMs, workflow: latest };
    }
    if (nowFn() >= deadline) {
      return { completed: false, timedOut: true, cancelled: false, elapsedMs, workflow: latest };
    }

    if (options.onProgress && (latest.state !== lastState || nowFn() - lastProgressAt >= 10_000)) {
      lastState = latest.state;
      lastProgressAt = nowFn();
      const secs = Math.floor(elapsedMs / 1000);
      options.onProgress(`Waiting on workflow ${latest.id} (${secs}s): state=${latest.state}`, latest);
    }

    const remainingMs = Math.max(0, deadline - nowFn());
    const delayMs = Math.min(nextPollDelay(attempt, maxPollMs), remainingMs);
    attempt += 1;
    if (delayMs > 0) {
      await sleepFn(delayMs, options.signal);
    }
  }
}

export async function waitForPipeline<T extends PipelineStatusLike>(
  options: WaitForPipelineOptions<T>,
): Promise<WaitForPipelineResult<T>> {
  if (!options.id || typeof options.id !== "string") {
    throw new Error("pipeline id is required");
  }
  const timeoutSeconds = options.timeoutSeconds ?? 600;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
    throw new Error("timeoutSeconds must be between 1 and 3600");
  }

  const maxPollMs = Math.max(50, options.pollIntervalMs ?? 2000);
  const sleepFn = options.sleep ?? abortableSleep;
  const nowFn = options.now ?? Date.now;
  const startedAt = nowFn();
  const deadline = startedAt + timeoutSeconds * 1000;

  let latest: T | null = null;
  let lastState = "";
  let lastProgressAt = 0;
  let attempt = 0;

  while (true) {
    if (options.signal?.aborted) {
      return {
        completed: false,
        pausedForApproval: false,
        timedOut: false,
        cancelled: true,
        elapsedMs: Math.max(0, nowFn() - startedAt),
        pipeline: latest,
      };
    }

    try {
      latest = await options.fetchStatus(options.id, options.signal);
    } catch (err) {
      if (options.signal?.aborted) {
        return {
          completed: false,
          pausedForApproval: false,
          timedOut: false,
          cancelled: true,
          elapsedMs: Math.max(0, nowFn() - startedAt),
          pipeline: latest,
        };
      }
      throw err;
    }

    const elapsedMs = Math.max(0, nowFn() - startedAt);
    if (PIPELINE_WAIT_DONE_STATES.has(latest.state)) {
      const pausedForApproval = latest.state === "awaiting_approval";
      return {
        completed: !pausedForApproval,
        pausedForApproval,
        timedOut: false,
        cancelled: false,
        elapsedMs,
        pipeline: latest,
      };
    }
    if (nowFn() >= deadline) {
      return {
        completed: false,
        pausedForApproval: false,
        timedOut: true,
        cancelled: false,
        elapsedMs,
        pipeline: latest,
      };
    }

    if (options.onProgress && (latest.state !== lastState || nowFn() - lastProgressAt >= 10_000)) {
      lastState = latest.state;
      lastProgressAt = nowFn();
      const secs = Math.floor(elapsedMs / 1000);
      options.onProgress(`Waiting on pipeline ${latest.id} (${secs}s): state=${latest.state}`, latest);
    }

    const remainingMs = Math.max(0, deadline - nowFn());
    const delayMs = Math.min(nextPollDelay(attempt, maxPollMs), remainingMs);
    attempt += 1;
    if (delayMs > 0) {
      await sleepFn(delayMs, options.signal);
    }
  }
}
