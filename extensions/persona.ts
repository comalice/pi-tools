import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  appendPersonaMemory,
  listPersonas,
  loadPersona,
  personaExists,
  personasRoot,
} from "../src/persona/store.ts";

const MAX_INJECTED_MEMORY_CHARS = 16_000;

const RememberParams = Type.Object({
  note: Type.String({
    minLength: 1,
    maxLength: 2000,
    description: "Concise durable fact, preference, decision, or ongoing thread to store in the active persona's memory.md.",
  }),
  section: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 80,
      description: "Markdown ## section heading in memory.md (e.g. Preferences, Decisions, Ongoing Work, Facts). Defaults to Notes.",
    }),
  ),
});

const ReadMemoryParams = Type.Object({
  name: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 48,
      description: "Optional persona name. Omit to read the active persona's identity and full durable memory.",
    }),
  ),
});

function toolError(error: unknown) {
  return {
    content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

function updateStatus(ctx: ExtensionContext, activeName: string | null) {
  if (!ctx.hasUI) return;
  try {
    ctx.ui.setStatus("persona", activeName ? `persona:${activeName}` : undefined);
  } catch {
    // Ignore stale ctx during session replacement
  }
}

export default function (pi: ExtensionAPI) {
  let activePersonaName: string | null = null;

  pi.registerFlag("persona", {
    description: "Activate a named persona with durable memory from ~/.pi/agent/personas/<name>",
    type: "string",
  });

  pi.on("session_start", (_event, ctx) => {
    const flagVal = pi.getFlag("persona");
    const requested = (typeof flagVal === "string" && flagVal.trim()) || process.env.PI_PERSONA?.trim() || "";
    if (!requested) {
      updateStatus(ctx, activePersonaName);
      return;
    }
    try {
      const loaded = loadPersona(requested);
      activePersonaName = loaded.name;
      updateStatus(ctx, activePersonaName);
    } catch (error) {
      activePersonaName = null;
      updateStatus(ctx, null);
      if (ctx.hasUI) {
        ctx.ui.notify(
          `Persona "${requested}" failed to load: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
    }
  });

  pi.on("before_agent_start", (event) => {
    if (!activePersonaName) return;
    let loaded;
    try {
      loaded = loadPersona(activePersonaName);
    } catch {
      return;
    }

    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;

    if (loaded.personaText.trim()) {
      sections.persona =
        `Active persona: ${loaded.name}\n` +
        `Persona files: ${loaded.paths.personaPath}, ${loaded.paths.memoryPath}\n\n` +
        loaded.personaText.trim();
    }

    if (loaded.memoryText.trim()) {
      const raw = loaded.memoryText.trim();
      const body =
        raw.length > MAX_INJECTED_MEMORY_CHARS
          ? `${raw.slice(0, MAX_INJECTED_MEMORY_CHARS)}\n\n[Truncated at ${MAX_INJECTED_MEMORY_CHARS} chars; call persona_read_memory for the full file.]`
          : raw;
      sections.persona_memory =
        `Durable memory for persona "${loaded.name}" (update with persona_remember when durable facts, preferences, decisions, or ongoing threads emerge):\n\n${body}`;
    }
  });

  pi.registerCommand("persona", {
    description: "Inspect or switch the active persona (/persona [list|status|memory|off|<name>])",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0]?.toLowerCase() ?? "status";

      if (sub === "status") {
        if (!activePersonaName) {
          ctx.ui.notify(`No active persona. Personas dir: ${personasRoot()}. Run /persona list.`, "info");
          return;
        }
        const loaded = loadPersona(activePersonaName);
        ctx.ui.notify(
          `Active persona: ${loaded.name} (${loaded.paths.dir})`,
          "info",
        );
        return;
      }

      if (sub === "list") {
        const items = listPersonas();
        if (items.length === 0) {
          ctx.ui.notify(`No personas found in ${personasRoot()}. Create one with: pi-persona create <name>`, "info");
          return;
        }
        const text = items
          .map((p) => `${p.name === activePersonaName ? "* " : "  "}${p.name}${p.description ? ` — ${p.description}` : ""}`)
          .join("\n");
        ctx.ui.notify(text, "info");
        return;
      }

      if (sub === "off" || sub === "clear") {
        activePersonaName = null;
        updateStatus(ctx, null);
        ctx.ui.notify("Persona deactivated for this session.", "info");
        return;
      }

      if (sub === "memory") {
        if (!activePersonaName) {
          ctx.ui.notify("No active persona.", "warning");
          return;
        }
        const loaded = loadPersona(activePersonaName);
        ctx.ui.notify(loaded.memoryText.trim() || "(memory.md is empty)", "info");
        return;
      }

      const target = sub === "use" ? parts[1] : parts[0];
      if (!target) {
        ctx.ui.notify("Usage: /persona [list|status|memory|off|<name>]", "warning");
        return;
      }
      if (!personaExists(target)) {
        ctx.ui.notify(`Persona "${target}" not found. Create it with: pi-persona create ${target}`, "warning");
        return;
      }
      const loaded = loadPersona(target);
      activePersonaName = loaded.name;
      updateStatus(ctx, activePersonaName);
      ctx.ui.notify(`Switched active persona to "${loaded.name}".`, "info");
    },
  });

  pi.registerTool({
    name: "persona_remember",
    label: "Remember in Persona Memory",
    description:
      "Append a durable fact, preference, decision, or ongoing-work note to the active persona's memory.md so it persists across sessions.",
    parameters: RememberParams,
    async execute(_id, params) {
      if (!activePersonaName) {
        return toolError("No active persona. Start pi with a persona (e.g. `pi calder`) or run `/persona <name>`.");
      }
      try {
        const res = appendPersonaMemory(activePersonaName, params.note, params.section ?? "Notes");
        return {
          content: [{ type: "text", text: `Saved to ${activePersonaName} memory (${res.path}):\n${res.line}` }],
          details: { persona: activePersonaName, path: res.path, line: res.line },
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });

  pi.registerTool({
    name: "persona_read_memory",
    label: "Read Persona Memory",
    description:
      "Read the active (or named) persona's persona.md and full durable memory.md, or list available personas when none is active.",
    parameters: ReadMemoryParams,
    async execute(_id, params) {
      const target = params.name?.trim() || activePersonaName;
      if (!target) {
        const items = listPersonas();
        const text = items.length
          ? `No active persona. Available personas:\n${items.map((p) => `- ${p.name}${p.description ? `: ${p.description}` : ""}`).join("\n")}`
          : `No active persona and no personas created yet in ${personasRoot()}.`;
        return { content: [{ type: "text", text }], details: { personas: items.map((p) => p.name) } };
      }
      try {
        const loaded = loadPersona(target);
        const text =
          `Persona: ${loaded.name}\n` +
          `Directory: ${loaded.paths.dir}\n\n` +
          `--- persona.md ---\n${loaded.personaText.trim()}\n\n` +
          `--- memory.md ---\n${loaded.memoryText.trim()}`;
        return { content: [{ type: "text", text }], details: { persona: loaded.name, dir: loaded.paths.dir } };
      } catch (error) {
        return toolError(error);
      }
    },
  });
}
