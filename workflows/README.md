# Packaged workflow charts

Globally useful workflow charts live here. `make install-workflows` symlinks each
`*.chart.ts` into `~/.pi/agent/workflows/`, the user-global chart tier, so every pi
session on this machine can find them. Charts authored per project live in that
project's `.agents/workflows/` directory instead; the project tier takes precedence
over the user tier on name collisions.

The search order and resolution rules are defined in ADR 0001
(`docs/adr/0001-agent-workflows.md`) and the workflow-authoring skill.

## Promoting a chart

1. Copy the chart from a project's `.agents/workflows/<name>.chart.ts` into this
   directory, and add or update its `node:test` file under `tests/` (the repo runs
   `tests/*.test.ts` via `npm test`; the pipeline chart follows the same split).
2. Run `make install-workflows` to link it locally; run `npm test` before committing.
3. Commit. Other machines pick it up with `git pull && make install-workflows`.

Existing workflows are unaffected: charts are pinned at launch by `chart_hash`, so
changes here only affect newly launched workflows. A restarted in-flight workflow
whose pinned source changed is dead-lettered, never silently resumed on new source.

## Uninstalling

`make uninstall-workflows` removes the symlinks this directory installed from
`~/.pi/agent/workflows/` without touching hand-placed charts.