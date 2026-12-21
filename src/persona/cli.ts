import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import {
  buildPiLaunchArgs,
  createPersona,
  listPersonas,
  loadPersona,
  personasRoot,
} from "./store.ts";

function usage(): void {
  console.log(`Usage:
  pi-persona list
  pi-persona create <name> [--description "..."] [--model "..."] [--thinking "..."]
  pi-persona show <name>
  pi-persona edit <name> [--memory]
  pi-persona <name> [--new] [pi args...]

With the pi shim installed, you can also run:
  pi <name> [--new] [pi args...]`);
}

function parseCreateFlags(args: string[]): {
  description?: string;
  model?: string;
  thinking?: string;
  force?: boolean;
} {
  const opts: { description?: string; model?: string; thinking?: string; force?: boolean } = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--description" || a === "-d") {
      opts.description = args[++i];
    } else if (a === "--model" || a === "-m") {
      opts.model = args[++i];
    } else if (a === "--thinking") {
      opts.thinking = args[++i];
    } else if (a === "--force") {
      opts.force = true;
    } else {
      throw new Error(`Unknown option for create: ${a}`);
    }
  }
  return opts;
}

function resolveRealPi(): string {
  return process.env.PI_REAL_BIN || "/usr/bin/pi";
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    usage();
    return 0;
  }

  if (cmd === "list") {
    const items = listPersonas();
    if (items.length === 0) {
      console.log(`No personas yet in ${personasRoot()}. Create one with: pi-persona create <name>`);
      return 0;
    }
    for (const item of items) {
      const meta = [
        `${item.sessionCount} session${item.sessionCount === 1 ? "" : "s"}`,
        `${item.memoryBytes}B memory`,
        item.model ? `model=${item.model}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      console.log(`${item.name} (${meta})${item.description ? ` — ${item.description}` : ""}`);
    }
    return 0;
  }

  if (cmd === "create") {
    const [name, ...flagArgs] = rest;
    if (!name) {
      console.error("Missing persona name. Usage: pi-persona create <name> [--description ...]");
      return 1;
    }
    const opts = parseCreateFlags(flagArgs);
    const created = createPersona(name, opts);
    console.log(`Created persona "${created.name}" at ${created.paths.dir}`);
    console.log(`  persona: ${created.paths.personaPath}`);
    console.log(`  memory:  ${created.paths.memoryPath}`);
    console.log(`Launch with: pi ${created.name}`);
    return 0;
  }

  if (cmd === "show") {
    const [name] = rest;
    if (!name) {
      console.error("Missing persona name. Usage: pi-persona show <name>");
      return 1;
    }
    const p = loadPersona(name);
    console.log(`Persona: ${p.name}`);
    console.log(`Dir:     ${p.paths.dir}`);
    if (p.config.description) console.log(`Desc:    ${p.config.description}`);
    if (p.config.model) console.log(`Model:   ${p.config.model}`);
    if (p.config.thinking) console.log(`Think:   ${p.config.thinking}`);
    console.log("\n--- persona.md ---");
    console.log(p.personaText.trimEnd());
    console.log("\n--- memory.md ---");
    console.log(p.memoryText.trimEnd());
    return 0;
  }

  if (cmd === "edit") {
    const [name, flag] = rest;
    if (!name) {
      console.error("Missing persona name. Usage: pi-persona edit <name> [--memory]");
      return 1;
    }
    const p = loadPersona(name);
    const target = flag === "--memory" ? p.paths.memoryPath : p.paths.personaPath;
    const editor = process.env.VISUAL || process.env.EDITOR || "nano";
    const res = spawnSync(editor, [target], { stdio: "inherit" });
    return res.status ?? 1;
  }

  // Launch pi with the named persona
  const persona = loadPersona(cmd);
  mkdirSync(persona.paths.sessionsDir, { recursive: true });
  const piArgs = buildPiLaunchArgs(persona, rest);
  const res = spawnSync(resolveRealPi(), piArgs, {
    stdio: "inherit",
    env: { ...process.env, PI_PERSONA: persona.name },
  });
  if (res.error) {
    console.error(`Failed to launch ${resolveRealPi()}: ${res.error.message}`);
    return 1;
  }
  return res.status ?? 0;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
