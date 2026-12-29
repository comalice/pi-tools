import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RECALL_CONFIG,
  extractDistinctiveTerms,
  extractRecentMessages,
  formatInspirationSection,
  formatLongTermMemorySection,
  normalizeRecallConfig,
  RecallController,
  selectInspirationCandidates,
  shouldRefreshRecall,
  termJaccard,
  type RecallSearchHit,
  type RecallSearchRequest,
} from "../src/recall/engine.ts";

test("extractDistinctiveTerms filters stopwords/code noise and prioritizes distinctive recent terms", () => {
  const msgs = [
    { role: "assistant" as const, text: "Here is some ```python\ndef foo(): return 123\n``` and a file path /home/albert/git/nanotern-3/test.py" },
    { role: "user" as const, text: "Let's test DeepSeek Engram lookup tables with SIMD128 ternary quantization and conformal calibration." },
  ];
  const terms = extractDistinctiveTerms(msgs, 8);
  assert.ok(terms.includes("engram"));
  assert.ok(terms.includes("simd128"));
  assert.ok(terms.includes("quantization"));
  assert.ok(terms.includes("conformal"));
  assert.ok(!terms.includes("here"));
  assert.ok(!terms.includes("python"));
  assert.ok(!terms.includes("file"));
});

test("extractRecentMessages slices window and deduplicates trailing incoming prompt", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "old turn 1" } },
    { type: "message", message: { role: "assistant", content: "reply 1" } },
    { type: "message", message: { role: "toolResult", content: "huge tool dump" } },
    { type: "message", message: { role: "user", content: "turn 2" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "reply 2" }] } },
    { type: "message", message: { role: "user", content: "current prompt" } },
  ];
  const recent = extractRecentMessages(branch, "current prompt", 3);
  assert.equal(recent.length, 3);
  assert.deepEqual(
    recent.map((m) => m.text),
    ["turn 2", "reply 2", "current prompt"],
  );
});

test("shouldRefreshRecall enforces cadence and triggers early on topic shift", () => {
  const same = shouldRefreshRecall({
    turnCount: 2,
    lastRefreshTurn: 1,
    every: 4,
    prevTerms: ["engram", "simd128", "ternary", "wasm"],
    nextTerms: ["engram", "simd128", "ternary", "browser"],
    topicShiftJaccard: 0.22,
  });
  assert.equal(same.refresh, false);

  const shifted = shouldRefreshRecall({
    turnCount: 2,
    lastRefreshTurn: 1,
    every: 4,
    prevTerms: ["engram", "simd128", "ternary", "wasm"],
    nextTerms: ["coolify", "caddy", "cloudflare", "dns"],
    topicShiftJaccard: 0.22,
  });
  assert.equal(shifted.refresh, true);
  assert.match(shifted.reason, /topic_shift/);

  const cadence = shouldRefreshRecall({
    turnCount: 5,
    lastRefreshTurn: 1,
    every: 4,
    prevTerms: ["engram", "simd128", "ternary", "wasm"],
    nextTerms: ["engram", "simd128", "ternary", "wasm"],
    topicShiftJaccard: 0.22,
  });
  assert.equal(cadence.refresh, true);
  assert.equal(cadence.reason, "cadence_every_4");
  assert.equal(termJaccard(["a", "b"], ["a", "b"]), 1);
});

test("selectInspirationCandidates excludes LTM/current session and prefers cross-project oblique hits", () => {
  const hits: RecallSearchHit[] = [
    { result_id: "ltm1", source: "pi", role: "assistant", project: "/home/albert/git/nanotern-3", session_id: "s1", excerpt: "already in ltm" },
    { result_id: "cur1", source: "pi", role: "assistant", project: "/home/albert/git/nanotern-3", session_id: "cur-sess", excerpt: "current session" },
    { result_id: "same1", source: "pi", role: "assistant", project: "/home/albert/git/nanotern-3", session_id: "s2", excerpt: "same project hit" },
    { result_id: "other1", source: "pi", role: "assistant", project: "/home/albert/git/contracting", session_id: "s3", excerpt: "DMA double buffering on ESP32" },
    { result_id: "other2", source: "pi", role: "assistant", project: "/home/albert/git/ternagent", session_id: "s4", excerpt: "JEPA multi-view latent collapse" },
    { result_id: "wiki1", source: "wiki", role: "wiki", project: "wiki", session_id: "wiki", excerpt: "Cross-project wiki insight" },
  ];
  const picked = selectInspirationCandidates(hits, new Set(["ltm1"]), "/home/albert/git/nanotern-3", "cur-sess", 2);
  assert.equal(picked.length, 2);
  assert.ok(picked.every((h) => h.result_id !== "ltm1" && h.result_id !== "cur1"));
  assert.ok(picked.every((h) => h.project !== "/home/albert/git/nanotern-3"));
});

test("RecallController maintains byte-identical sections between cadence ticks and refreshes on schedule", async () => {
  const cfg = normalizeRecallConfig({ enabled: true, ltmEvery: 3, inspirationEvery: 4, windowMessages: 4 });
  const ctrl = new RecallController(cfg);
  const calls: RecallSearchRequest[] = [];

  const mockSearch = async (req: RecallSearchRequest): Promise<RecallSearchHit[]> => {
    calls.push(req);
    if (req.scope === "project") {
      return [
        { result_id: `p-${calls.length}-a`, source: "pi", role: "assistant", project: "/home/albert/git/nanotern-3", session_id: "sA", excerpt: "Historical ternary QAT parity check passed." },
        { result_id: `p-${calls.length}-b`, source: "wiki", role: "wiki", project: "wiki", session_id: "w1", excerpt: "Wiki note on split-conformal calibration." },
      ];
    }
    return [
      { result_id: `x-${calls.length}-a`, source: "pi", role: "assistant", project: "/home/albert/git/hardware", session_id: "sH1", excerpt: "Reflective LCD timing diagram and SPI DMA notes." },
      { result_id: `x-${calls.length}-b`, source: "pi", role: "assistant", project: "/home/albert/git/ternagent", session_id: "sT1", excerpt: "Latent curriculum blurring prevented shortcut leakage." },
    ];
  };

  const baseMsgs = [
    { role: "user" as const, text: "Check ternary QAT calibration and split-conformal parity in WASM." },
  ];

  // Turn 1: initial pull for both LTM and inspiration
  const r1 = await ctrl.step({ recentMessages: baseMsgs, incomingPrompt: baseMsgs[0].text, cwd: "/home/albert/git/nanotern-3", sessionId: "cur" }, mockSearch);
  assert.equal(r1.ltmRefreshed, true);
  assert.equal(r1.inspirationRefreshed, true);
  assert.ok(r1.ltmSection && r1.ltmSection.length <= DEFAULT_RECALL_CONFIG.maxLtmChars);
  assert.ok(r1.inspirationSection && r1.inspirationSection.length <= DEFAULT_RECALL_CONFIG.maxInspirationChars);
  const callsAfterT1 = calls.length;

  // Turn 2: same topic -> cached (zero new queries, byte-identical strings!)
  const r2 = await ctrl.step({ recentMessages: baseMsgs, incomingPrompt: baseMsgs[0].text, cwd: "/home/albert/git/nanotern-3", sessionId: "cur" }, mockSearch);
  assert.equal(r2.ltmRefreshed, false);
  assert.equal(r2.inspirationRefreshed, false);
  assert.equal(r2.ltmSection, r1.ltmSection);
  assert.equal(r2.inspirationSection, r1.inspirationSection);
  assert.equal(calls.length, callsAfterT1);

  // Turn 3: still cached (elapsed 2 < 3)
  const r3 = await ctrl.step({ recentMessages: baseMsgs, incomingPrompt: baseMsgs[0].text, cwd: "/home/albert/git/nanotern-3", sessionId: "cur" }, mockSearch);
  assert.equal(r3.ltmRefreshed, false);
  assert.equal(r3.inspirationRefreshed, false);

  // Turn 4: LTM refreshes (elapsed 3 >= 3), inspiration still cached (elapsed 3 < 4)
  const r4 = await ctrl.step({ recentMessages: baseMsgs, incomingPrompt: baseMsgs[0].text, cwd: "/home/albert/git/nanotern-3", sessionId: "cur" }, mockSearch);
  assert.equal(r4.ltmRefreshed, true);
  assert.equal(r4.inspirationRefreshed, false);

  // Turn 5: inspiration refreshes (elapsed 4 >= 4)
  const r5 = await ctrl.step({ recentMessages: baseMsgs, incomingPrompt: baseMsgs[0].text, cwd: "/home/albert/git/nanotern-3", sessionId: "cur" }, mockSearch);
  assert.equal(r5.ltmRefreshed, false);
  assert.equal(r5.inspirationRefreshed, true);

  assert.ok(formatLongTermMemorySection([], [], 500) === null);
  assert.ok(formatInspirationSection([], [], 500) === null);
});
