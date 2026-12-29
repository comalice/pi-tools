import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadMemoryHubConfig, postMemoryHub } from "../src/memory/remote.ts";
import { runMemoryWorker } from "../src/memory/worker.ts";
import { loadPersona } from "../src/persona/store.ts";
import {
  DEFAULT_RECALL_CONFIG,
  extractRecentMessages,
  normalizeRecallConfig,
  RecallController,
  type RecallSearchHit,
  type RecallSearchRequest,
} from "../src/recall/engine.ts";

const memoryWorkerPath = fileURLToPath(new URL("../src/memory/cli.ts", import.meta.url));

function memoryIndexPath(): string {
  return (
    process.env.PI_MEMORY_INDEX ||
    path.join(
      process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || ".", ".pi", "agent"),
      "memory",
      "archive.sqlite",
    )
  );
}

async function queryArchive(req: RecallSearchRequest): Promise<RecallSearchHit[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("recall timeout")), req.timeoutMs);
  try {
    let hub = null;
    try {
      hub = loadMemoryHubConfig();
    } catch {
      return [];
    }

    let raw: any;
    if (hub) {
      raw = await postMemoryHub(
        hub,
        "search",
        {
          query: req.query,
          cues: req.cues,
          limit: req.limit,
          mode: req.mode,
          cosineFloor: req.cosineFloor,
          scope: req.scope,
          project: req.scope === "all" ? undefined : req.project,
          currentSession: req.excludeSession,
        },
        controller.signal,
      );
    } else {
      const options: Record<string, string | string[]> = {
        "--query": req.query,
        "--limit": String(req.limit),
        "--mode": req.mode,
      };
      if (req.scope === "all") {
        options["--all"] = "true";
      } else if (req.project) {
        options["--project"] = req.project;
      }
      if (req.excludeSession) options["--exclude-session"] = req.excludeSession;
      if (req.cues?.length) options["--cue"] = req.cues;
      if (req.cosineFloor !== undefined) options["--cosine-floor"] = String(req.cosineFloor);
      raw = await runMemoryWorker(memoryWorkerPath, memoryIndexPath(), "search", options, controller.signal, req.timeoutMs);
    }

    const list = Array.isArray(raw?.results) ? raw.results : [];
    return list.map((r: any) => ({
      result_id: String(r.result_id ?? ""),
      source: String(r.source ?? "pi"),
      role: String(r.role ?? "assistant"),
      project: String(r.project ?? ""),
      session_id: String(r.session_id ?? ""),
      origin: typeof r.origin === "string" ? r.origin : undefined,
      excerpt: String(r.excerpt ?? ""),
      score: typeof r.score === "number" ? r.score : undefined,
    }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function updateRecallStatus(ctx: ExtensionContext, ctrl: RecallController) {
  if (!ctx.hasUI) return;
  try {
    if (!ctrl.config.enabled) {
      ctx.ui.setStatus("recall", undefined);
      return;
    }
    ctx.ui.setStatus(
      "recall",
      `recall:${ctrl.lastLtmHitCount}L/${ctrl.lastInspirationHitCount}I`,
    );
  } catch {
    // Ignore stale ctx during session replacement
  }
}

function resolveInitialConfig(pi: ExtensionAPI) {
  const flagEnabled = pi.getFlag("recall") === true;
  const envEnabled = process.env.PI_RECALL === "1" || process.env.PI_RECALL === "true";

  // Check active persona config.json for `"recall": true | { ... }`
  const personaFlag = pi.getFlag("persona");
  const personaName =
    (typeof personaFlag === "string" && personaFlag.trim()) || process.env.PI_PERSONA?.trim() || "";

  let cfg = { ...DEFAULT_RECALL_CONFIG };
  if (personaName) {
    try {
      const loaded = loadPersona(personaName);
      if (loaded.config.recall !== undefined) {
        cfg = normalizeRecallConfig(loaded.config.recall, cfg);
      }
    } catch {
      // Ignore missing/invalid persona; persona extension handles notification
    }
  }
  if (flagEnabled || envEnabled) {
    cfg.enabled = true;
  }
  return cfg;
}

export default function (pi: ExtensionAPI) {
  const controller = new RecallController(DEFAULT_RECALL_CONFIG);
  let forceNextRefresh = false;

  pi.registerFlag("recall", {
    description: "Enable ambient long_term_memory and oblique inspiration system prompt sections",
    type: "boolean",
  });

  pi.on("session_start", (_event, ctx) => {
    controller.reset();
    controller.config = resolveInitialConfig(pi);
    forceNextRefresh = false;
    updateRecallStatus(ctx, controller);
  });

  pi.on("session_compact", (_event, ctx) => {
    controller.reset();
    forceNextRefresh = true;
    updateRecallStatus(ctx, controller);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!controller.config.enabled) return;
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;

    const branch = ctx.sessionManager.getBranch();
    const recentMessages = extractRecentMessages(
      branch,
      typeof event.prompt === "string" ? event.prompt : "",
      controller.config.windowMessages,
    );

    const force = forceNextRefresh;
    forceNextRefresh = false;

    const res = await controller.step(
      {
        recentMessages,
        incomingPrompt: typeof event.prompt === "string" ? event.prompt : "",
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        forceRefresh: force,
      },
      queryArchive,
    );

    if (res.ltmSection) {
      sections.long_term_memory = res.ltmSection;
    }
    if (res.inspirationSection) {
      sections.inspiration = res.inspirationSection;
    }
    updateRecallStatus(ctx, controller);
  });

  pi.registerCommand("recall", {
    description: "Control ambient long_term_memory & inspiration sections (/recall [on|off|status|inspect|refresh|ltm <N>|insp <N>|window <N>])",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();

      if (sub === "on") {
        controller.config.enabled = true;
        forceNextRefresh = true;
        updateRecallStatus(ctx, controller);
        ctx.ui.notify(
          `Ambient recall ON (LTM every ${controller.config.ltmEvery} turns, inspiration every ${controller.config.inspirationEvery} turns, window ${controller.config.windowMessages} msgs).`,
          "info",
        );
        return;
      }

      if (sub === "off") {
        controller.config.enabled = false;
        controller.reset();
        updateRecallStatus(ctx, controller);
        ctx.ui.notify("Ambient recall OFF for this session.", "info");
        return;
      }

      if (sub === "refresh") {
        if (!controller.config.enabled) {
          ctx.ui.notify("Ambient recall is OFF. Run /recall on first.", "warning");
          return;
        }
        forceNextRefresh = true;
        ctx.ui.notify("Queued immediate long_term_memory + inspiration refresh on next turn.", "info");
        return;
      }

      if (sub === "ltm" && parts[1]) {
        const n = Number(parts[1]);
        if (!Number.isInteger(n) || n < 1 || n > 30) {
          ctx.ui.notify("Usage: /recall ltm <1..30>", "warning");
          return;
        }
        controller.config.ltmEvery = n;
        ctx.ui.notify(`long_term_memory cadence set to every ${n} user turns (or on topic shift).`, "info");
        return;
      }

      if ((sub === "insp" || sub === "inspiration") && parts[1]) {
        const n = Number(parts[1]);
        if (!Number.isInteger(n) || n < 1 || n > 40) {
          ctx.ui.notify("Usage: /recall insp <1..40>", "warning");
          return;
        }
        controller.config.inspirationEvery = n;
        ctx.ui.notify(`inspiration cadence set to every ${n} user turns (or on topic shift).`, "info");
        return;
      }

      if (sub === "window" && parts[1]) {
        const n = Number(parts[1]);
        if (!Number.isInteger(n) || n < 1 || n > 24) {
          ctx.ui.notify("Usage: /recall window <1..24>", "warning");
          return;
        }
        controller.config.windowMessages = n;
        ctx.ui.notify(`Recall message window set to last ${n} messages.`, "info");
        return;
      }

      if (sub === "inspect") {
        const summary = [
          `Recall: ${controller.config.enabled ? "ON" : "OFF"} | turns=${controller.userTurns}`,
          `LTM: ${controller.lastLtmHitCount} hits (last refresh turn ${controller.lastLtmTurn}, every ${controller.config.ltmEvery}) | terms: ${controller.lastLtmTerms.join(", ") || "—"}`,
          `Inspiration: ${controller.lastInspirationHitCount} hits (last refresh turn ${controller.lastInspirationTurn}, every ${controller.config.inspirationEvery}) | cues: ${controller.lastSparkCues.join(", ") || "—"}`,
          "",
          "--- long_term_memory ---",
          controller.ltmSection ?? "(none)",
          "",
          "--- inspiration ---",
          controller.inspirationSection ?? "(none)",
        ].join("\n");
        ctx.ui.notify(summary, "info");
        return;
      }

      // Default: status
      ctx.ui.notify(
        `Recall is ${controller.config.enabled ? "ON" : "OFF"} ` +
          `(LTM every ${controller.config.ltmEvery} turns [${controller.lastLtmHitCount} hits], ` +
          `inspiration every ${controller.config.inspirationEvery} turns [${controller.lastInspirationHitCount} hits], ` +
          `window ${controller.config.windowMessages} msgs). Use /recall inspect to view injected sections.`,
        "info",
      );
    },
  });
}
