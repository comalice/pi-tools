# Agent-created workflows

Build a "workflow" layer on top of the existing TypeScript statechart kernel so agents can create arbitrary, durable, long-running workflows without exposing statechart internals. A workflow is defined by a TypeScript chart module with a fixed export contract; the controller loads the module, steps the statechart, and interprets effects from a small closed vocabulary. On-the-fly charts are persisted under `PI_JOBS_DIR/charts`. The existing three-stage worker pipeline is ported onto this generic mechanism after it is working.

## Status

proposed, decisions locked

## Considered options

- **JSON/DSL charts.** Rejected. Guards, assignments, and conditional effects in the statechart kernel are JavaScript closures. A DSL would have to reimplement most of JS expression semantics. The repo already runs TS with `--experimental-strip-types`.
- **Re-import the chart every controller tick.** Rejected. Staleness is version pinning: a workflow runs the chart it was launched with, which is easier to reason about than in-flight version changes. The controller holds the loaded module for the workflow's lifetime.
- **Human-only chart authorship.** Rejected.

## Decisions

- **Pin the chart at launch.** The controller imports the chart module once, when the workflow is created, and steps that instance for the workflow's lifetime. A `chart_hash` column (sha256 of the source bytes) pins the source across daemon restarts; a hash mismatch dead-letters the row instead of silently stepping a different graph. In-flight source rewrites are ignored by design.
- **Single registry table.** Reuse the existing `workflows` table for both kinds (`worker-pipeline` and `workflow`) with additive columns: `chart_path`, `chart_hash`, `input_json`, `parent_workflow_id`. `state` is generalized from the `PipelineState` union to a plain string. The `jobs` table gains a nullable `workflow_id` so child jobs of generic workflows are attributable.
- **Closed effect vocabulary, plus a first-class spawn.** Effects: `job.launch`, `job.stop`, `workflow.spawn`, `wake.deliver`, `notify.dead_letter`. `workflow.spawn` creates a child workflow under the parent's group; when the child reaches a terminal state, the controller steps the parent with a controller-generated `child.terminal` event. The child's own durable wake is independent.
- **Absolute paths only.** Chart paths, workflow `cwd`, and `job.launch.cwd` must be absolute; tooling rejects relative paths.
- **Two-tier chart discovery.** `workflow_launch` resolves a chart by name (`<name>.chart.ts`) against an ordered search path: (1) `<cwd>/.agents/workflows/` — project-local, where cwd is the session's launch directory; (2) `~/.pi/agent/workflows/` — user-global, resolved through `PI_CODING_AGENT_DIR` when set. First match wins; the tool reports the resolved absolute path. No upward walk from cwd: pi's cwd is fixed at launch, so the search target is stable, and walking up makes precedence ambiguous in nested repos.
- **Packaged charts ride the user tier.** Globally useful charts are promoted into the pi-tools repo's `workflows/` directory and installed by `make install-workflows`, which symlinks each `*.chart.ts` into `~/.pi/agent/workflows/`. The controller knows only two tiers; distribution across machines is git + make, not a hardcoded repo path. Chart pinning interacts cleanly: `git pull` updating a packaged chart affects only new workflows; a restarted in-flight workflow whose pinned source changed is dead-lettered by the existing `chart_hash` check.
- **Standardized terminal labels.** A workflow is always `completed`, `failed`, or `cancelled`, so the existing wake outcome mapping (`state === "completed" → "succeeded"`) keeps working unchanged.
- **Payload validation with ajv.** Each chart module exports an `eventTypes` contract (per-event JSON Schema); `workflow_send_event` validates payloads against it with ajv.
- **Workflow context is JSON-serializable.** Snapshots persist to SQLite, so context must survive a JSON round trip; no `Set`, `Map`, functions, or closures.

## Consequences

- Loading agent-authored TypeScript from `PI_JOBS_DIR/charts` inside the daemon is a deliberate trust-boundary change, matching the existing trust in `job_launch` argv.
- The generic controller path must replace the pipeline-hardcoded `processWorkflowDelivery` so both kinds of workflow share one delivery loop.
- The port of `src/jobs/pipeline-chart.ts` becomes a first-party chart module plus a thin `pipeline_launch` wrapper.
