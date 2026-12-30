# Agent scheduling

Prerequisites (the payload scripts assume all of these): a systemd **user**
session, `pi` at `/usr/bin/pi` (wakes exec that absolute path — symlink if
your install lives elsewhere), `python3`, GNU `timeout` and `flock` for wakes,
and for notifications `notify-send` plus a session D-Bus (`/run/user/<uid>/bus`). Wake output is stored in the
schedule directory's `logs/`; service failures are also reported to systemd.

`extensions/schedule.ts` gives agents four tools over a shared core
(`src/schedule/core.ts`): `schedule_notification` (desktop alert),
`schedule_wake` (headless `pi --session <id> --print <prompt>` resume),
`list_scheduled`, `cancel_scheduled`.

- **Backend**: durable systemd user units (`pi-notify-*` / `pi-wake-*`) with
  `Persistent=true` — survives reboot and suspend. JSON sidecar registry in
  `~/.pi/agent/schedule/` (or `PI_SCHEDULE_DIR`).
- **Schedule shapes**: `when` (ISO or relative `90s/30m/2h/1d`), `times`
  (2–8 firings), `recurring` (daily/weekly/hourly/monthly, `HH:MM`, or an
  OnCalendar spec — validated by `systemd-analyze calendar`, not by hand).
- **Self-cleaning**: one-shot and multi-up units attempt to remove themselves
  and their sidecar after firing; recurring items persist until
  `cancel_scheduled`.
- **Wake safety**: one scheduled wake per session at a time (`flock`; busy
  wakes skip, log and exit 75), execution timeout (default 30 min, max 240),
  stale `node_modules/.bin` PATH entries stripped, full output under the
  schedule directory's `logs/`. The lock does not detect interactive Pi sessions or
  other processes that do not use it.
- **Calendar validation authority is systemd** — do not hand-validate
  OnCalendar grammar in code.

Wakes pass the stored session ID and prompt as separate Pi arguments and run in
the saved session cwd. A missing saved cwd fails the wake rather than selecting
a different project. Legacy entries without a cwd use the service's inherited
cwd. Pi resolves the session ID; the scheduler does not independently verify
which session Pi opens. Prompts starting with `@` are rejected because Pi can
interpret them as file arguments. NUL bytes are not supported in arguments.

## Recurring wakes and the session-resume cost trap

A recurring wake **resumes the same session every fire** (`pi --session <id>
--print`). On external inference (any per-token-priced provider), each fire
re-sends the **entire accumulated conversation history** as input tokens. For a
long-lived monitored session the context grows monotonically, so a 30-minute
check-in wake gets more expensive every fire and can drain a credit balance to
HTTP 402 within a day. This is the single largest recurring-wake cost driver
and it is invisible from the scheduler's side (fires succeed; the bill grows).

**When to resume vs. start fresh.** Resume only when the wake genuinely needs
the prior conversation (an orchestrator continuing its own deliberation). For
**self-contained periodic checks** — read a status file, list jobs, act on what
you find, append a dated record — the prompt carries everything the wake needs,
and a fresh session is correct and far cheaper.

There is no per-wake `fresh` flag today; the runner always passes `--session`.
Until one exists, the options are:

- Write the check-in prompt to be fully self-contained (status file +
  job_list + skill, not prior conversation) and accept the resume cost, or
- Run the check as a `job_launch`d ephemeral `pi --no-session --print <prompt>`
  from a cron/systemd timer instead of `schedule_wake` (no registry entry, no
  session resume), or
- Patch the generated `wake-run.sh` to invoke `--no-session` for the specific
  session id (fragile: the payload is regenerated on new schedules).

**Candidate change (not implemented):** a `fresh: true` field on the wake
registry entry that makes the runner use `--no-session` (keeping the
session-keyed `flock` so overlap is still prevented). This is the durable fix
and removes the need to patch the generated payload. Related: session-scoped
gating for `list_scheduled`/`cancel_scheduled` (a cross-session cancel of a
monitoring wake is how the nanotern grid stalled; see that repo's
OPERATIONS.md 2026-11-19).

GNU `timeout` sends TERM to the execution process group at the configured
limit, then KILL two seconds later if the supervised command remains. A wrapper stays
alive through the grace period even if Pi exits on TERM, so ordinary children
in that group also receive KILL. Escalation normally returns status 137;
status 124 is also possible from `timeout`. The nominal execution bound is
the configured time plus two seconds, subject to OS scheduling and signal
delivery. It is not an exact wall-clock cap on the entire wake: setup, cleanup,
systemctl and filesystem operations have no independent deadline, and tasks in
uninterruptible kernel sleep cannot immediately be killed. Descendants that
change process group or session escape the timeout group; background children
can also survive if Pi exits before the deadline. Systemd normally cleans up
remaining processes in the service cgroup when the service stops, but this is
not tested here and does not cover processes that leave that cgroup. Do not
rely on this as a hard bound on all descendants or the session lock.

A fired one-shot or multi-up unit attempts cleanup after success, Pi failure,
timeout or a busy skip. Recurring units remain scheduled. The execution status
is returned; cleanup failures also fail an otherwise successful service. Wake
logs identify failed cleanup operations and their exit codes, and record final
service status; systemctl diagnostics are suppressed to avoid logging sensitive
inputs. Pi output itself can contain sensitive data. Invalid sidecars fail
without cleanup. Concurrent multi-up firings can leave an orphaned sidecar; cleanup is not transactional.
Busy skips are not queued or retried and can lose a wake. There is no durable
or exactly-once delivery or acknowledgment.

The shared payload is refreshed when a new item is scheduled in that registry;
already-installed three-argument wake units remain compatible and use the
standard `~/.config/systemd/user` cleanup path. Existing custom-unit-directory
three-argument units need manual cleanup or recreation; newly created units
record that directory. No installed units or sidecars are migrated automatically.

## Managed jobs

`extensions/jobs.ts` provides `job_launch`, `job_list`, `job_status`, `job_stop`,
`job_wait`, and the worker-pipeline tools `pipeline_launch`, `pipeline_list`,
`pipeline_status`, `pipeline_wait`, `pipeline_approve`, and `pipeline_cancel`.
For short sub-jobs while interactive, prefer launching without `wake` and
calling `job_wait` (or `pipeline_wait`, which also returns when a pipeline
pauses in `awaiting_approval`); cancelling a wait (Ctrl+C) leaves the detached
systemd job(s) running. Launch requires a caller-generated
lowercase UUID v4, a group, argv with an absolute executable, and an absolute
working directory (the session cwd by default). Reuse the same UUID and identical
inputs when retrying a launch. A different input under the same UUID is rejected.
Jobs and pipelines record `ownerSession` (populated from the active Pi session);
`job_list`, `job_stop`, and `pipeline_*` default to the caller's session scope and
require `allSessions: true` to inspect or mutate another session's items. To stop
jobs in one group, list that group and stop selected IDs individually. New
unit names include a random generation as well as the job ID, and the unit's
description is checked against the registry before a stop. This prevents
ordinary ID-only collisions, not deliberate interference by the same user.
Systemd's name-based stop does not atomically check the generation or
invocation identity: another same-user process can replace the exact unit
after the check and before the stop, causing the replacement to be stopped.
Do not use `job_stop` when a concurrent actor may replace these units. Older
registry entries retain their original ID-only unit names and are particularly
susceptible to accidental collisions.

Each command runs under a transient systemd user service, with
`KillMode=control-group`, a three-second stop timeout before systemd escalates,
and no restart policy. The runner uses direct argv
execution, not shell interpolation. Explicitly invoking a shell is possible
and makes its script the caller's responsibility. The service inherits the
systemd user manager's environment, which may differ from the Pi process.
It requires a user systemd manager, `systemd-run` with
`--expand-environment=no`. The Pi tools invoke the jobs CLI with
`node --experimental-strip-types`, and its service runner uses that Node
executable. Keep a compatible `node` on Pi's `PATH` and this package at its
installed path; set `PI_JOBS_NODE` to an explicit Node executable when PATH
resolution is wrong. Services are independent of Pi but are not restarted
on reboot. Logs, the
SQLite registry and historical outcomes are under `PI_JOBS_DIR` (default
`~/.pi/agent/jobs`), which must be user-owned and
private. Logs and the database are private; they can contain sensitive data.
There is currently no automatic retention or cleanup.

The runner records a command's exit code or signal only after the service
cgroup and nested cgroups contain no other processes. A background worker can
therefore keep a job running after the foreground command exits. This requires
readable cgroup v2 membership at `/sys/fs/cgroup`; if it cannot be inspected,
the runner waits instead of reporting completion. The guarantee covers the
service cgroup, not processes that deliberately move to another service or
cgroup. A requested stop commits its intent before invoking systemd and reports
`cancelled` only after the recorded cgroup is empty or gone. An uncertain stop
may raise an error while preserving the intent, or reconcile as `interrupted`
if ownership or cleanup cannot be established. If the runner disappears or the
unit is missing or replaced before an exit is recorded, status reports
`interrupted`, not success. Status reconciles with systemd; if the manager
cannot be queried, the operation fails rather than guessing. A launch reservation is committed
before starting the unit, and the runner atomically claims execution before
spawning; retries and manual service restarts cannot start it again. A crash
after the claim but before spawn sacrifices execution rather than risking a
duplicate. Existing reservations are conservatively treated as claimed on
migration, including unfinished ones. A reservation left in `launching` is
reconciled after 30 seconds; stop may ask for a retry during this interval. Start errors can be
ambiguous and are reported in status. If the user manager stops at reboot,
incomplete jobs are reconciled as interrupted on the next query. Each recorded
terminal transition atomically creates one `terminalEvent`, returned by
`job_status` and `job_list`, with job ID, group, status and finish time. A
terminal event is not proof of success; inspect the job state and exit details.
The runner retries SQLite lock contention while it remains alive; a crash,
forced stop, non-lock database error, reboot or storage failure can still lose
an exit that was not committed. Legacy terminal records predate cgroup-aware
completion; `job_stop` attempts identity-checked cleanup of their surviving
cgroup and refuses to claim cleanup when it cannot establish the tree is gone.
Their original terminal event is retained. Duplicate status or stop requests
retain the same event. Existing terminal records are backfilled when the
registry is opened. When `pi-jobs-controller.service` is running, it actively
reconciles running/launching jobs against systemd and advances terminal
transitions automatically; without the controller, unexpected interruptions
are recorded on the next status/list/stop call. No process or reboot
fault-injection test proves every filesystem failure scenario.

## Statechart controller & durable completion wakes

`src/statechart/core.ts` provides a pure statechart transition kernel (compound
states, parallel regions, guards, declarative effects, and `done.<region>`
microsteps). `src/jobs/chart.ts` models each managed job as parallel
`Execution × Delivery` regions, driven by the single-user systemd daemon
`pi-jobs-controller.service` (`src/jobs/daemon.ts` + `src/jobs/controller.ts`,
installed via `make install-systemd`).

- **Push + active reconciliation**: `runner.ts` pokes `PI_JOBS_DIR/controller.sock`
  (`0600`) after committing a terminal exit so the controller wakes immediately;
  a periodic reconciler catches killed units, crashes, and reboots even if the
  runner never poked the socket.
- **Atomic terminal handoff**: a SQLite trigger (`jobs_terminal_delivery`)
  atomically moves `delivery_state` from `armed` to `pending` in the same
  transaction that commits any terminal job state, eliminating the crash window
  between job exit and queueing delivery.
- **Live-session-aware + durable at-least-once delivery**: pass
  `wake: { session?, prompt, maxRetries?, model? }` to `job_launch` (or
  `pipeline_launch`). Interactive Pi sessions running `extensions/jobs.ts`
  listen on a private Unix socket at `PI_JOBS_DIR/live/<session>.sock` (`0600`,
  or a SHA-256 fallback if the path would exceed Unix socket length limits).
  When delivering a wake, the controller tries that live socket first; if the
  interactive session is attached, `extensions/jobs.ts` injects the wake prompt
  in-process via `pi.sendUserMessage(..., { deliverAs: "followUp" })` so the
  CLI stays in sync without forking the session tree (note: live delivery uses
  the active session's model and notes any requested `wake.model` in the wake
  header). If no live session is reachable (`ENOENT` / `ECONNREFUSED`), the
  controller resolves the target to an absolute session file when
  `PI_SESSION_FILE` matches the requested ID or exactly one persona session
  file matches. With no file match it uses the normal Pi ID lookup. Ambiguous
  matches, discovery errors, missing environment-specified files, and malformed
  IDs fail without spawning Pi. The fallback is
  `flock -n -E 75 <session-lock> timeout 30m pi --session <id-or-absolute-file> --print <prompt>`
  sharing the schedule session lock. Busy sessions (`exit 75`) or transient
  failures transition back to `pending` with exponential backoff up to
  `maxRetries` (default 5). Exhausting retries transitions to `dead_lettered`
  and fires a best-effort `notify-send` desktop alert.
- **Crash recovery & idempotency**: on startup, the controller recovers any row
  stuck in `delivering` as a failed attempt (retry or dead-letter). Because a
  crash can occur after `pi` starts (or after a live wake is sent) and before
  acknowledgment is persisted, delivery is at-least-once and wake prompts must
  be idempotent. For headless fallback, as with `schedule_wake`, `flock` does
  not detect interactive Pi sessions that do not have `extensions/jobs.ts`
  loaded.

## Worker pipelines

`src/jobs/pipeline-chart.ts` and `src/jobs/pipeline.ts` layer a
`diagnose → [optional awaiting_approval] → implement → review` workflow
statechart on the same SQLite registry (`workflows` table) and controller:

- Entering each stage spawns one managed child job via `launchJob`; `implement`
  and `review` argv entries may reference `{{diagnose.log}}`, `{{diagnose.jobId}}`,
  `{{implement.log}}`, and `{{implement.jobId}}`.
- Set `requireApproval: true` to pause in `awaiting_approval` after `diagnose`
  succeeds until `pipeline_approve` is called.
- Set `maxStageRetries` (`0–3`, default `0`) for bounded per-stage retries on
  worker failure.
- `pipeline_cancel` stops any active child job first and only marks the pipeline
  `cancelled` once the child reaches a terminal state.
- Reaching `completed`, `failed`, or `cancelled` arms one workflow-level
  completion wake if `wake` was provided.

## Tests

Run `npm test`. `tests/schedule-wake.test.ts` runs generated wake payloads
with an isolated home, registry and stubbed external commands; it never invokes
Pi. It checks
arguments, cwd, output, timeouts, busy skips and cleanup. The timeout tests use
real GNU timeout with an accelerated deadline and fake Pi processes, including
TERM-resistant children; they do not prove an exact deadline or cgroup cleanup.
The generated units
are also checked with `systemd-analyze verify`, but the test does not start
those units through a real user manager. `tests/jobs.test.ts` and
`tests/jobs-review.test.ts` use private temporary registries and real uniquely
named transient user services when a user manager is available. They do not call a model or alter scheduled
wakes. They check launch deduplication, argv,
permissions, exit and cancellation including SIGTERM-resistant descendants,
group selection, fresh-process status,
missing units, unit-name collisions, cgroup completion, service restart, SQLite
contention, interrupted cancellation, and terminal-event snapshots. The
exact-name replacement race is a known failing TODO test.
`tests/statechart.test.ts` checks the pure statechart kernel;
`tests/jobs-controller.test.ts` checks push-driven wake delivery, busy-session
backoff, dead-letter notification, crash recovery mid-delivery, session-scoped
ownership, and active reconciliation; `tests/jobs-pipeline.test.ts` checks
3-stage auto execution with log binding, approval gating, stage retries, and
cancellation with real transient services and stubbed wake/notify handlers.
The tests do not test reboot fault-injection or live Pi wake invocations.
