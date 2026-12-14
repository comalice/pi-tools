import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runJobOperation, runJobOperationAsync } from "../src/jobs/bridge.ts";
import { isValidSessionId, startLiveSessionServer, type LiveSessionServer } from "../src/jobs/live.ts";
import { waitForJobs, waitForPipeline, waitForWorkflow, type JobStatusLike, type PipelineStatusLike, type WorkflowStatusLike } from "../src/jobs/wait.ts";

function result(value: unknown) {
  const text = JSON.stringify(value, null, 2);
  return { content: [{ type: "text" as const, text: text.length > 12000 ? `${text.slice(0, 12000)}\n[Output truncated; use job_status for individual jobs or inspect the jobs registry.]` : text }], details: value };
}

export default function (pi: ExtensionAPI) {
  let liveServer: LiveSessionServer | null = null;
  let liveSeq = 0;

  async function stopLiveServer() {
    liveSeq += 1;
    const prev = liveServer;
    liveServer = null;
    if (prev) {
      await prev.close().catch(() => {});
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    await stopLiveServer();
    if (!ctx.hasUI) return;
    const sessionId = ctx.sessionManager.getSessionId?.();
    if (!sessionId || !isValidSessionId(sessionId)) return;
    const seq = liveSeq;
    try {
      const srv = await startLiveSessionServer({
        sessionId,
        onWake(payload) {
          pi.sendUserMessage(payload.prompt, { deliverAs: "followUp" });
        },
      });
      if (seq !== liveSeq) {
        await srv.close().catch(() => {});
        return;
      }
      liveServer = srv;
    } catch {
      // Live wake delivery is best-effort; controller falls back to headless wake.
    }
  });

  pi.on("session_shutdown", async () => {
    await stopLiveServer();
  });

  pi.registerTool({
    name: "job_launch", label: "Launch Managed Job",
    description: "Launch an owned systemd user service. Supply a new UUID v4 as an idempotency key and reuse it for retries. Runs argv directly, without a shell; specify a shell explicitly if needed. For short sub-jobs while interactive, launch without wake and call job_wait; supply wake for long-running or unattended jobs (delivered in-process if this interactive session stays open, or via headless pi --session fallback if closed). Never launch training without user approval.",
    parameters: Type.Object({
      id: Type.String({ description: "Caller-generated lowercase UUID v4; never reuse for different inputs." }),
      group: Type.String({ description: "Project/group label (letters, digits, dot, underscore, hyphen)." }),
      argv: Type.Array(Type.String(), { minItems: 1, maxItems: 256, description: "Executable and arguments; executable must be an absolute path." }),
      cwd: Type.Optional(Type.String({ description: "Absolute working directory; defaults to the current session cwd." })),
      wake: Type.Optional(Type.Object({
        session: Type.Optional(Type.String({ description: "Session id to wake on terminal state (default: current session)." })),
        prompt: Type.String({ minLength: 1, maxLength: 4000, description: "Idempotent wake prompt delivered when the job reaches a terminal state." }),
        maxRetries: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Maximum wake delivery attempts before dead-letter + desktop notification (default 5)." })),
        model: Type.Optional(Type.String({ description: "Optional model override for the wake run." })),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      const wake = p.wake
        ? { ...p.wake, session: p.wake.session ?? ownerSession }
        : undefined;
      return result(runJobOperation("launch", {
        ...p,
        cwd: p.cwd ?? ctx.sessionManager.getCwd(),
        ...(ownerSession ? { ownerSession } : {}),
        ...(wake ? { wake } : {}),
      }));
    },
  });
  pi.registerTool({
    name: "job_list", label: "List Managed Jobs",
    description: "List owned jobs, including historical outcomes and delivery state. Scoped to the current session by default; set allSessions true to view jobs from other sessions.",
    parameters: Type.Object({
      group: Type.Optional(Type.String()),
      allSessions: Type.Optional(Type.Boolean({ description: "Include jobs owned by other sessions (default false)." })),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("list", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });
  pi.registerTool({
    name: "job_status", label: "Managed Job Status",
    description: "Get an owned job's state, terminal event, delivery status, exit status, error and log path; missing service evidence is interrupted, not success.",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, p) { return result(runJobOperation("status", p)); },
  });
  pi.registerTool({
    name: "job_stop", label: "Stop Managed Job",
    description: "Stop one owned job's systemd cgroup, retaining history. Refuses to stop jobs owned by another session unless allSessions is true. Use job_list to select a group and stop jobs individually.",
    parameters: Type.Object({
      id: Type.String(),
      allSessions: Type.Optional(Type.Boolean({ description: "Allow stopping a job owned by a different session (default false)." })),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("stop", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "job_wait", label: "Wait for Managed Jobs",
    description: "Wait in-process until one or more managed jobs reach a terminal state (succeeded, failed, cancelled, interrupted) or timeoutSeconds elapses. Preferred over wake for short interactive sub-jobs so results stay in the live CLI session. Cancelling the wait (Ctrl+C) does not stop the underlying systemd job(s).",
    parameters: Type.Object({
      ids: Type.Array(Type.String(), { minItems: 1, maxItems: 32, description: "One or more managed job UUIDs to wait on." }),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600, description: "Maximum seconds to wait before returning current statuses (default 600)." })),
    }, { additionalProperties: false }),
    async execute(_id, p, signal, onUpdate) {
      const waitResult = await waitForJobs<JobStatusLike>({
        ids: p.ids,
        timeoutSeconds: p.timeoutSeconds,
        signal,
        fetchStatus: (id, sig) => runJobOperationAsync<JobStatusLike>("status", { id }, sig),
        onProgress(summary, jobs) {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: { jobs } });
        },
      });
      return result(waitResult);
    },
  });

  pi.registerTool({
    name: "pipeline_launch", label: "Launch Worker Pipeline",
    description: "Launch a statechart-driven diagnose -> [optional approval] -> implement -> review worker pipeline managed by pi-jobs-controller. Stage argv entries may reference {{diagnose.log}}, {{diagnose.jobId}}, {{implement.log}}, {{implement.jobId}}. For interactive sessions, call pipeline_wait to wait for completion or awaiting_approval, or supply wake for background delivery (delivered in-process while interactive, or via headless fallback if closed).",
    parameters: Type.Object({
      id: Type.String({ description: "Caller-generated lowercase UUID v4 idempotency key." }),
      group: Type.String({ description: "Project/group label." }),
      cwd: Type.Optional(Type.String({ description: "Absolute working directory; defaults to current session cwd." })),
      diagnose: Type.Array(Type.String(), { minItems: 1, maxItems: 256, description: "Argv for the diagnose stage (absolute executable)." }),
      implement: Type.Array(Type.String(), { minItems: 1, maxItems: 256, description: "Argv for the implement stage (may use {{diagnose.log}})." }),
      review: Type.Array(Type.String(), { minItems: 1, maxItems: 256, description: "Argv for the review stage (may use {{diagnose.log}}, {{implement.log}})." }),
      requireApproval: Type.Optional(Type.Boolean({ description: "Pause in awaiting_approval after diagnose until pipeline_approve is called (default false)." })),
      maxStageRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, description: "Bounded retries per stage on worker failure (default 0)." })),
      wake: Type.Optional(Type.Object({
        session: Type.Optional(Type.String({ description: "Session id to wake when the pipeline reaches a terminal state (default: current session)." })),
        prompt: Type.String({ minLength: 1, maxLength: 4000, description: "Idempotent wake prompt delivered on pipeline completion/failure/cancellation." }),
        maxRetries: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        model: Type.Optional(Type.String()),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      const wake = p.wake ? { ...p.wake, session: p.wake.session ?? ownerSession } : undefined;
      return result(runJobOperation("pipeline_launch", {
        ...p,
        cwd: p.cwd ?? ctx.sessionManager.getCwd(),
        ...(ownerSession ? { ownerSession } : {}),
        ...(wake ? { wake } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "pipeline_status", label: "Worker Pipeline Status",
    description: "Inspect a worker pipeline's current stage, child job records/logs, and completion delivery state. Scoped to the current session by default.",
    parameters: Type.Object({
      id: Type.String(),
      allSessions: Type.Optional(Type.Boolean({ description: "Allow inspecting a pipeline owned by a different session (default false)." })),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("pipeline_status", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "pipeline_list", label: "List Worker Pipelines",
    description: "List worker pipelines, scoped to the current session by default.",
    parameters: Type.Object({
      group: Type.Optional(Type.String()),
      allSessions: Type.Optional(Type.Boolean({ description: "Include pipelines owned by other sessions (default false)." })),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("pipeline_list", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "pipeline_approve", label: "Approve Worker Pipeline",
    description: "Approve a pipeline paused in awaiting_approval so it advances to the implement stage.",
    parameters: Type.Object({
      id: Type.String(),
      allSessions: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("pipeline_approve", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "pipeline_wait", label: "Wait for Worker Pipeline",
    description: "Wait in-process until a worker pipeline reaches awaiting_approval, completed, failed, or cancelled, or timeoutSeconds elapses. Cancelling the wait (Ctrl+C) does not cancel the pipeline.",
    parameters: Type.Object({
      id: Type.String({ description: "Worker pipeline UUID to wait on." }),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600, description: "Maximum seconds to wait before returning current status (default 600)." })),
      allSessions: Type.Optional(Type.Boolean({ description: "Allow waiting on a pipeline owned by a different session (default false)." })),
    }, { additionalProperties: false }),
    async execute(_id, p, signal, onUpdate, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      const waitResult = await waitForPipeline<PipelineStatusLike>({
        id: p.id,
        timeoutSeconds: p.timeoutSeconds,
        signal,
        fetchStatus: (id, sig) =>
          runJobOperationAsync<PipelineStatusLike>(
            "pipeline_status",
            {
              id,
              allSessions: p.allSessions,
              ...(ownerSession ? { ownerSession } : {}),
            },
            sig,
          ),
        onProgress(summary, pipeline) {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: { pipeline } });
        },
      });
      return result(waitResult);
    },
  });

  pi.registerTool({
    name: "pipeline_cancel", label: "Cancel Worker Pipeline",
    description: "Cancel a worker pipeline, stopping any active child worker job first.",
    parameters: Type.Object({
      id: Type.String(),
      allSessions: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("pipeline_cancel", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "workflow_launch", label: "Launch Workflow",
    description: "Launch a chart-driven workflow on the generic workflow engine. The chart is a TypeScript module (project .agents/workflows or user ~/.pi/agent/workflows tier, or an absolute path ending in .chart.ts) pinned by source hash for the workflow's lifetime. Supply a new UUID v4 as an idempotency key and reuse it for retries; input must be JSON-serializable. For interactive sessions, call workflow_wait to wait for completion, or supply wake for background delivery.",
    parameters: Type.Object({
      id: Type.String({ description: "Caller-generated lowercase UUID v4 idempotency key; reuse the same id for retries." }),
      group: Type.String({ description: "Project/group label (letters, digits, dot, underscore, hyphen)." }),
      chart: Type.String({ description: "Chart name resolved through the two-tier search, or an absolute path ending in .chart.ts." }),
      cwd: Type.Optional(Type.String({ description: "Absolute working directory; defaults to current session cwd." })),
      input: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Chart-specific JSON-serializable input." })),
      wake: Type.Optional(Type.Object({
        session: Type.Optional(Type.String({ description: "Session id to wake when the workflow reaches a terminal state (default: current session)." })),
        prompt: Type.String({ minLength: 1, maxLength: 4000, description: "Idempotent wake prompt delivered on completion/failure/cancellation." }),
        maxRetries: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        model: Type.Optional(Type.String()),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      const wake = p.wake ? { ...p.wake, session: p.wake.session ?? ownerSession } : undefined;
      return result(runJobOperation("workflow_launch", {
        id: p.id,
        group: p.group,
        chart: p.chart,
        cwd: p.cwd ?? ctx.sessionManager.getCwd(),
        ...(p.input !== undefined ? { input: p.input } : {}),
        ...(ownerSession ? { ownerSession } : {}),
        ...(wake ? { wake } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "workflow_list", label: "List Workflows",
    description: "List workflows on the generic engine, scoped to the current session by default. Filter by group or chart kind.",
    parameters: Type.Object({
      group: Type.Optional(Type.String()),
      kind: Type.Optional(Type.String({ description: "Filter by chart id (the workflow kind)." })),
      allSessions: Type.Optional(Type.Boolean({ description: "Include workflows owned by other sessions (default false)." })),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("workflow_list", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "workflow_status", label: "Workflow Status",
    description: "Inspect a workflow's state, chart pin, context, child jobs, and delivery state. Scoped to the current session by default.",
    parameters: Type.Object({
      id: Type.String(),
      allSessions: Type.Optional(Type.Boolean({ description: "Allow inspecting a workflow owned by a different session (default false)." })),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("workflow_status", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "workflow_cancel", label: "Cancel Workflow",
    description: "Cancel a workflow, stepping its chart's cancel transition and stopping active child work.",
    parameters: Type.Object({
      id: Type.String(),
      allSessions: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("workflow_cancel", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "workflow_send_event", label: "Send Workflow Event",
    description: "Send an event declared in the chart's eventTypes contract into a running workflow. The payload is validated against the chart's JSON Schema before stepping. Controller-generated events (job.terminal, child.terminal, delivery.*) cannot be sent.",
    parameters: Type.Object({
      id: Type.String(),
      type: Type.String({ description: "Event type declared in the chart's eventTypes contract." }),
      payload: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Event payload; validated against the chart's schema." })),
      allSessions: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false }),
    async execute(_id, p, _signal, _update, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      return result(runJobOperation("workflow_send_event", {
        ...p,
        ...(ownerSession ? { ownerSession } : {}),
      }));
    },
  });

  pi.registerTool({
    name: "workflow_wait", label: "Wait for Workflow",
    description: "Wait in-process until a workflow reaches a terminal state (completed, failed, cancelled) or timeoutSeconds elapses. Cancelling the wait (Ctrl+C) does not cancel the workflow.",
    parameters: Type.Object({
      id: Type.String({ description: "Workflow UUID to wait on." }),
      timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600, description: "Maximum seconds to wait before returning current status (default 600)." })),
      allSessions: Type.Optional(Type.Boolean({ description: "Allow waiting on a workflow owned by a different session (default false)." })),
    }, { additionalProperties: false }),
    async execute(_id, p, signal, onUpdate, ctx) {
      const ownerSession = ctx.sessionManager.getSessionId?.() || undefined;
      const waitResult = await waitForWorkflow<WorkflowStatusLike>({
        id: p.id,
        timeoutSeconds: p.timeoutSeconds,
        signal,
        fetchStatus: (id, sig) =>
          runJobOperationAsync<WorkflowStatusLike>(
            "workflow_status",
            {
              id,
              allSessions: p.allSessions,
              ...(ownerSession ? { ownerSession } : {}),
            },
            sig,
          ),
        onProgress(summary, workflow) {
          onUpdate?.({ content: [{ type: "text", text: summary }], details: { workflow } });
        },
      });
      return result(waitResult);
    },
  });
}
