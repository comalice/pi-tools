import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const RESERVED_PERSONA_NAMES = new Set([
  "install",
  "remove",
  "uninstall",
  "update",
  "list",
  "config",
  "auth",
  "mcp",
  "help",
  "version",
  "create",
  "show",
  "edit",
  "delete",
  "new",
  "off",
  "status",
  "use",
]);

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export interface PersonaConfig {
  name: string;
  description?: string;
  model?: string;
  thinking?: string;
  recall?: boolean | Record<string, unknown>;
  createdAt: string;
}

export interface PersonaPaths {
  dir: string;
  configPath: string;
  personaPath: string;
  memoryPath: string;
  sessionsDir: string;
}

export interface LoadedPersona {
  name: string;
  config: PersonaConfig;
  personaText: string;
  memoryText: string;
  paths: PersonaPaths;
  hasSessions: boolean;
}

export interface PersonaSummary {
  name: string;
  description: string;
  model?: string;
  thinking?: string;
  sessionCount: number;
  memoryBytes: number;
  dir: string;
}

export function personasRoot(override?: string): string {
  if (override) return override;
  if (process.env.PI_PERSONA_DIR) return process.env.PI_PERSONA_DIR;
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "personas");
}

export function validatePersonaName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new Error(
      `Invalid persona name "${raw}". Use 1-48 lowercase letters, digits, underscores, or hyphens starting with a letter or digit.`,
    );
  }
  if (RESERVED_PERSONA_NAMES.has(name)) {
    throw new Error(`Persona name "${name}" is reserved.`);
  }
  return name;
}

export function personaPaths(name: string, root?: string): PersonaPaths {
  const dir = path.join(personasRoot(root), name);
  return {
    dir,
    configPath: path.join(dir, "config.json"),
    personaPath: path.join(dir, "persona.md"),
    memoryPath: path.join(dir, "memory.md"),
    sessionsDir: path.join(dir, "sessions"),
  };
}

export function personaExists(rawName: string, root?: string): boolean {
  let name: string;
  try {
    name = validatePersonaName(rawName);
  } catch {
    return false;
  }
  const p = personaPaths(name, root);
  return existsSync(p.configPath) || existsSync(p.personaPath);
}

function countSessions(sessionsDir: string): number {
  if (!existsSync(sessionsDir)) return 0;
  try {
    return readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl")).length;
  } catch {
    return 0;
  }
}

function atomicWrite(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

export interface CreatePersonaOptions {
  description?: string;
  model?: string;
  thinking?: string;
  personaText?: string;
  memoryText?: string;
  force?: boolean;
}

export function createPersona(
  rawName: string,
  opts: CreatePersonaOptions = {},
  root?: string,
): LoadedPersona {
  const name = validatePersonaName(rawName);
  const p = personaPaths(name, root);
  if (!opts.force && (existsSync(p.configPath) || existsSync(p.personaPath))) {
    throw new Error(`Persona "${name}" already exists at ${p.dir}`);
  }

  mkdirSync(p.sessionsDir, { recursive: true });

  const config: PersonaConfig = {
    name,
    createdAt: new Date().toISOString(),
  };
  if (opts.description) config.description = opts.description;
  if (opts.model) config.model = opts.model;
  if (opts.thinking) config.thinking = opts.thinking;

  const title = name.charAt(0).toUpperCase() + name.slice(1);
  const personaText =
    opts.personaText ??
    `# Persona: ${title}\n\n${opts.description ? `${opts.description}\n\n` : ""}You are ${title}, a persistent collaborator with durable memory across sessions. Use \`persona_remember\` when you learn durable facts, preferences, decisions, or ongoing threads worth carrying into future sessions.\n`;

  const memoryText =
    opts.memoryText ??
    `# ${title} — Durable Memory\n\n## Preferences\n\n## Decisions\n\n## Ongoing Work\n`;

  atomicWrite(p.configPath, JSON.stringify(config, null, 2) + "\n");
  atomicWrite(p.personaPath, personaText);
  atomicWrite(p.memoryPath, memoryText);

  return loadPersona(name, root);
}

export function loadPersona(rawName: string, root?: string): LoadedPersona {
  const name = validatePersonaName(rawName);
  const p = personaPaths(name, root);
  if (!existsSync(p.configPath) && !existsSync(p.personaPath)) {
    throw new Error(`Persona "${name}" does not exist. Create it with: pi-persona create ${name}`);
  }

  let config: PersonaConfig = { name, createdAt: "" };
  if (existsSync(p.configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(p.configPath, "utf8")) as Partial<PersonaConfig>;
      config = {
        name,
        description: parsed.description,
        model: parsed.model,
        thinking: parsed.thinking,
        ...(parsed.recall !== undefined ? { recall: parsed.recall } : {}),
        createdAt: parsed.createdAt ?? "",
      };
    } catch (error) {
      throw new Error(`Invalid config.json for persona "${name}": ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const personaText = existsSync(p.personaPath) ? readFileSync(p.personaPath, "utf8") : "";
  const memoryText = existsSync(p.memoryPath) ? readFileSync(p.memoryPath, "utf8") : "";

  return {
    name,
    config,
    personaText,
    memoryText,
    paths: p,
    hasSessions: countSessions(p.sessionsDir) > 0,
  };
}

export function listPersonas(root?: string): PersonaSummary[] {
  const dir = personasRoot(root);
  if (!existsSync(dir)) return [];

  const summaries: PersonaSummary[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!personaExists(entry.name, root)) continue;
    try {
      const loaded = loadPersona(entry.name, root);
      let memoryBytes = 0;
      try {
        memoryBytes = statSync(loaded.paths.memoryPath).size;
      } catch {
        memoryBytes = 0;
      }
      summaries.push({
        name: loaded.name,
        description: loaded.config.description ?? "",
        model: loaded.config.model,
        thinking: loaded.config.thinking,
        sessionCount: countSessions(loaded.paths.sessionsDir),
        memoryBytes,
        dir: loaded.paths.dir,
      });
    } catch {
      // Skip malformed persona directories when listing
    }
  }
  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

export function appendPersonaMemory(
  rawName: string,
  note: string,
  section = "Notes",
  root?: string,
  now: Date = new Date(),
): { path: string; line: string } {
  const loaded = loadPersona(rawName, root);
  const cleanedNote = note.trim().replace(/\r?\n+/g, " ");
  if (!cleanedNote) throw new Error("Memory note cannot be empty.");
  const cleanedSection = section.trim().replace(/^#+\s*/, "") || "Notes";
  const date = now.toISOString().slice(0, 10);
  const line = `- [${date}] ${cleanedNote}`;

  let content = loaded.memoryText;
  if (!content.trim()) {
    const title = loaded.name.charAt(0).toUpperCase() + loaded.name.slice(1);
    content = `# ${title} — Durable Memory\n\n## ${cleanedSection}\n${line}\n`;
  } else {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const headingRe = new RegExp(`^##\\s+${escapeRegExp(cleanedSection)}\\s*$`, "i");
    const headingIdx = lines.findIndex((l) => headingRe.test(l));

    if (headingIdx === -1) {
      const base = content.endsWith("\n") ? content : `${content}\n`;
      content = `${base}\n## ${cleanedSection}\n${line}\n`;
    } else {
      let insertIdx = headingIdx + 1;
      while (insertIdx < lines.length && !/^##\s+/.test(lines[insertIdx])) {
        insertIdx++;
      }
      // Trim trailing blank lines inside the section before inserting
      let pos = insertIdx;
      while (pos > headingIdx + 1 && lines[pos - 1].trim() === "") {
        pos--;
      }
      lines.splice(pos, 0, line);
      content = lines.join("\n");
      if (!content.endsWith("\n")) content += "\n";
    }
  }

  atomicWrite(loaded.paths.memoryPath, content);
  return { path: loaded.paths.memoryPath, line };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAnyFlag(args: string[], flags: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    for (const flag of flags) {
      if (arg === flag || arg.startsWith(`${flag}=`)) return true;
    }
  }
  return false;
}

export function buildPiLaunchArgs(
  persona: LoadedPersona,
  rawExtraArgs: string[] = [],
): string[] {
  let forceNew = false;
  const extraArgs: string[] = [];
  let afterDoubleDash = false;

  for (const arg of rawExtraArgs) {
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      extraArgs.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg === "--new") {
      forceNew = true;
      continue;
    }
    extraArgs.push(arg);
  }

  const args: string[] = ["--persona", persona.name];

  if (!hasAnyFlag(extraArgs, ["--session-dir"])) {
    args.push("--session-dir", persona.paths.sessionsDir);
  }

  const hasExplicitSessionControl = hasAnyFlag(extraArgs, [
    "-c",
    "--continue",
    "-r",
    "--resume",
    "--session",
    "--session-id",
    "--fork",
    "--no-session",
  ]);

  if (!hasExplicitSessionControl) {
    if (!forceNew && persona.hasSessions) {
      args.push("--continue");
    } else if (!hasAnyFlag(extraArgs, ["-n", "--name"])) {
      args.push("--name", persona.name);
    }
  }

  if (persona.config.model && !hasAnyFlag(extraArgs, ["--model"])) {
    args.push("--model", persona.config.model);
  }
  if (persona.config.thinking && !hasAnyFlag(extraArgs, ["--thinking"])) {
    args.push("--thinking", persona.config.thinking);
  }

  args.push(...extraArgs);
  return args;
}
