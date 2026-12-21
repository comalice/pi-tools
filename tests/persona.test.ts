import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendPersonaMemory,
  buildPiLaunchArgs,
  createPersona,
  listPersonas,
  loadPersona,
  personaExists,
  validatePersonaName,
} from "../src/persona/store.ts";

function makeTempRoot(): string {
  return mkdtempSync(path.join(os.tmpdir(), "pi-persona-test-"));
}

test("validatePersonaName accepts valid slugs and rejects invalid or reserved names", () => {
  assert.equal(validatePersonaName("Calder"), "calder");
  assert.equal(validatePersonaName("hw-eng_01"), "hw-eng_01");
  assert.throws(() => validatePersonaName(""), /Invalid persona name/);
  assert.throws(() => validatePersonaName("-bad"), /Invalid persona name/);
  assert.throws(() => validatePersonaName("bad name"), /Invalid persona name/);
  assert.throws(() => validatePersonaName("install"), /reserved/);
  assert.throws(() => validatePersonaName("list"), /reserved/);
  assert.throws(() => validatePersonaName("create"), /reserved/);
});

test("createPersona, loadPersona, personaExists, and listPersonas round-trip cleanly", () => {
  const root = makeTempRoot();
  try {
    assert.equal(personaExists("calder", root), false);
    const created = createPersona(
      "calder",
      { description: "Hardware & contracting collaborator", model: "sonnet", thinking: "medium" },
      root,
    );
    assert.equal(created.name, "calder");
    assert.equal(created.config.description, "Hardware & contracting collaborator");
    assert.equal(created.config.model, "sonnet");
    assert.equal(created.config.thinking, "medium");
    assert.equal(created.hasSessions, false);
    assert.equal(personaExists("calder", root), true);

    assert.throws(() => createPersona("calder", {}, root), /already exists/);

    createPersona("alpha", { description: "First" }, root);
    const list = listPersonas(root);
    assert.deepEqual(
      list.map((p) => p.name),
      ["alpha", "calder"],
    );

    const loaded = loadPersona("calder", root);
    assert.match(loaded.personaText, /# Persona: Calder/);
    assert.match(loaded.memoryText, /## Ongoing Work/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("appendPersonaMemory appends under existing sections and creates missing sections", () => {
  const root = makeTempRoot();
  try {
    createPersona("calder", {}, root);
    const fixedDate = new Date("2026-12-20T12:00:00Z");

    const r1 = appendPersonaMemory("calder", "Target rate is $100/hr.", "Preferences", root, fixedDate);
    assert.equal(r1.line, "- [2026-12-20] Target rate is $100/hr.");

    appendPersonaMemory("calder", "Submitted HoskBrew DMG-01 LCD proposal.", "Ongoing Work", root, fixedDate);
    appendPersonaMemory("calder", "Sharp LH5076F/LH5077F drivers.", "Hardware Facts", root, fixedDate);

    const loaded = loadPersona("calder", root);
    assert.match(loaded.memoryText, /## Preferences\n- \[2026-12-20\] Target rate is \$100\/hr\./);
    assert.match(loaded.memoryText, /## Ongoing Work\n- \[2026-12-20\] Submitted HoskBrew DMG-01 LCD proposal\./);
    assert.match(loaded.memoryText, /## Hardware Facts\n- \[2026-12-20\] Sharp LH5076F\/LH5077F drivers\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildPiLaunchArgs resumes existing sessions by default and respects --new and overrides", () => {
  const root = makeTempRoot();
  try {
    const p = createPersona("calder", { model: "sonnet", thinking: "medium" }, root);

    // No sessions yet -> uses --name, no --continue
    const freshArgs = buildPiLaunchArgs(p, []);
    assert.deepEqual(freshArgs, [
      "--persona",
      "calder",
      "--session-dir",
      p.paths.sessionsDir,
      "--name",
      "calder",
      "--model",
      "sonnet",
      "--thinking",
      "medium",
    ]);

    // Add a session file -> defaults to --continue
    writeFileSync(path.join(p.paths.sessionsDir, "2026-12-20_abc.jsonl"), "{}\n", "utf8");
    const withSession = loadPersona("calder", root);
    assert.equal(withSession.hasSessions, true);

    const resumeArgs = buildPiLaunchArgs(withSession, ["check status"]);
    assert.deepEqual(resumeArgs, [
      "--persona",
      "calder",
      "--session-dir",
      withSession.paths.sessionsDir,
      "--continue",
      "--model",
      "sonnet",
      "--thinking",
      "medium",
      "check status",
    ]);

    // --new skips --continue and strips --new before passing to pi
    const newArgs = buildPiLaunchArgs(withSession, ["--new", "--model", "opus"]);
    assert.deepEqual(newArgs, [
      "--persona",
      "calder",
      "--session-dir",
      withSession.paths.sessionsDir,
      "--name",
      "calder",
      "--thinking",
      "medium",
      "--model",
      "opus",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
