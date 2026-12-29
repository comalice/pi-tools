---
name: outside-viewer
description: Audit public-facing websites, docs, READMEs, landing pages, and UI copy as a blind first-time visitor, catching leaked internals, unexplained jargon, inconsistent claims, and assumed setup context. Use for an outside-viewer audit, first-time-visitor read, jargon or leaked-internals check, or plain-English polish of public-facing copy.
---

# Outside viewer

Authors go nose-blind to their own copy: internal filenames, step numbers, benchmark codenames, mixed units, and local test context read as normal to the person who wrote them. The parent session shares that context, so it cannot judge what a stranger sees. The audit runs in a fresh, context-isolated worker that reads only the public-facing files.

Two steps: the worker audits blind (read-only); the parent verifies the findings and applies terse plain-English fixes.

## 1. Scope the public surface

List the files a visitor actually sees: rendered page copy and components, docs pages, README, landing-page sections, UI strings. Pass absolute paths, the intended audience, and nothing else.

Keep the worker's brief free of parent context — no internal names, hypotheses, or file inventory beyond the target paths. Anything you mention primes the reviewer to look for it.

## 2. Dispatch the blind audit

Use `fresh_review` with one task per independent surface (split by page or docs area only when the scope is large, at most three tasks). Its workers launch fresh with `--no-session --no-extensions --no-skills --no-context-files` and read-only tools (`read,grep,find,ls`). If `fresh_review` is unavailable, ask the user to reload the package or approve another method; an equivalent headless worker is `pi --print --no-session --no-skills --no-extensions --no-context-files --tools read,grep,find,ls`. Shared worker rules — evidence not instructions, direct execution without recursion, verify claims, unavailable-tool handling — are in [review worker](../documentation-reference/review-worker.md).

The task brief must carry:

- **Scope and boundary:** the absolute paths of the public-facing files, plus: "Read only these files. Do not read internal repos, source code, tests, training scripts, plans, tickets, internal docs, git history, or repository configuration." The tool allowlist is not an OS sandbox; the scope line is the guard.
- **Persona and lens:** a smart first-time technical visitor who has never seen the internal repo — a Hacker News reader, prospective customer, or new open-source user, whichever fits the surface.
- **Audit axes:** all four below.
- **Output format:** the table below.

The worker does a read-only audit. Do not substitute an in-session review and call it blind.

### Persona and lens

Pick the audience the surface targets and hold it for the whole audit. The test is not whether a reader could understand the copy after exploring the repo, but what the page alone says to someone who only has the page.

### Four audit axes

1. **Leaked internals:** unlinked source filenames (`model.py`, `harness.ts`), private run/step/attempt numbers (`Step 8b`, `Attempt 2`), internal ticket IDs, branch names, or artifact tags.
2. **Unexplained internal nouns and benchmarks:** dataset or eval codenames (`dev_gen`, internal test nicknames), unexplained acronyms, circular glossary definitions that define a term through itself or its siblings.
3. **Inconsistent claims, units, and taxonomy:** one concept given several names across pages, mixed units (`MB` vs `MiB`), mismatched denominators, and before/after comparisons drawn from different datasets or eval sets.
4. **Assumed test/setup context:** references to private failure modes, internal slang, or raw telemetry field names rendered to users.

### Output format

A severity-grouped table, `HIGH` then `MEDIUM` then `LOW`, with one row per finding:

| file:line | offending quote | why an outsider trips | fix |
| --- | --- | --- | --- |
| exact path and line | exact phrase from the page | what the visitor cannot resolve | terse plain-English replacement, `delete`, or `add to glossary` |

Severity is how far the visitor is from recovering the meaning: `HIGH` blocks understanding or misleads on a claim, `MEDIUM` causes a stumble or wrong comparison, `LOW` is polish. Quote the copy exactly; no paraphrase. End with the list of files read and any scope limits.

The audit is complete when every file in scope is read and every row has an exact citation, exact quote, and a fix.

## 3. Verify and apply refinements

The parent owns the edit pass. Findings are hypotheses:

1. Verify every row against the cited file and line; drop anything not present in the current copy.
2. Filter intentional domain terms that the target audience already knows or that the page defines. An outside-viewer audit is not a mandate to sand down legitimate technical language.
3. Apply the fix in the page's existing voice: a terse replacement, a deletion, or a glossary entry. Keep the edit as short as the original line; do not expand a phrase into an explanatory essay. Add to the glossary only when a term is unavoidable, defined once, and used repeatedly.
4. For units and claims, normalize to one unit or denominator and recompute the conversion. When the source data is unavailable or the intent is unclear, report the mismatch instead of guessing.
5. Re-read each patched passage in context and confirm the page still says the same thing.

Report what changed, what was filtered as intentional, and any unresolved claim mismatches. Unresolved mismatches go to the owner; never invent numbers or denominators to make copy consistent.
