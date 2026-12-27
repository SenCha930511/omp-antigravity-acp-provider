import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CatalogStore } from "../extension/catalog-store.ts";
import { PARTNER_FALLBACK_MODELS, knownModelMetadata, projectCatalog, readModels, thoughtRoute, parseThoughtRoute, selectRuntimeModel } from "../extension/model-catalog.ts";
import { modelLimits, projectModels } from "../extension/runtime/models.ts";
import type { TierConnection } from "../extension/tier-connection.ts";
import type { SessionCleanup } from "../extension/session-cleanup.ts";
import { offlineFallbackModels } from "../extension/index.ts";
import { advertisedRecord, choices, resolveSelection } from "../extension/selectors.ts";
import { classifyAcpFailure, isAcpFailure } from "../extension/acp-errors.ts";

const state = (models: string[], levels = ["low", "medium", "high"]) => ({ configOptions: [
  { id: "model", category: "model", type: "select", currentValue: models[0], options: models.map(value => ({ value, name: value })) },
  { id: "thinking_level", category: "thought_level", type: "select", currentValue: levels[0], options: levels.map(value => ({ value, name: value })) },
] });

test("catalog includes Gemini, Claude, GPT-OSS and future server IDs", () => {
  const ids = ["gemini-4-argon", "claude-sonnet-5-5", "gpt-oss-120b", "future-vendor/model"];
  assert.deepEqual(projectCatalog(ids.map(modelId => ({ modelId, name: modelId, selector: true }))).map(m => m.id), ids);
});

test("legacy effort groups work for every vendor and preserve exact server IDs", () => {
  const model = projectCatalog(["low", "high", "max"].map(effort => ({ modelId: `claude-opus-5-5-${effort}`, name: `Claude Opus (${effort})` })))[0];
  assert.equal(model.id, "claude-opus-5-5");
  assert.deepEqual(model.thinking.efforts, ["low", "high", "max"]);
  assert.equal(selectRuntimeModel(model, "max").thinkingLevelMap.high, "claude-opus-5-5-max");
});

test("single legacy tier retains its exact ID without inventing more tiers", () => {
  const models = projectCatalog([{ modelId: "some-model-high", name: "Some Model (high)" }]);
  assert.equal(models[0].id, "some-model-high");
  assert.deepEqual(models[0].thinking.efforts, ["high"]);
});

test("a legacy base entry does not hide its advertised effort variants", () => {
  const records = ["custom", "custom-low", "custom-high"].map(modelId => ({ modelId, name: modelId }));
  const models = projectCatalog(records);
  assert.equal(models.length, 1);
  assert.deepEqual(models[0].thinking.efforts, ["low", "high"]);
});

test("new selector routes are local and preserve all recognized reasoning levels", () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const model = projectCatalog([{ modelId: "future-model", name: "Future", selector: true, thoughtLevels: levels, defaultThoughtLevel: "max" }])[0];
  for (const effort of levels) {
    const runtime = selectRuntimeModel(model, effort);
    assert.deepEqual(parseThoughtRoute(runtime.thinkingLevelMap.high), { modelId: "future-model", effort });
    assert.equal(runtime.id, "future-model");
  }
  assert.equal(parseThoughtRoute(selectRuntimeModel(model, "auto").thinkingLevelMap.low)?.effort, "max");
});

test("per-model configuration does not leak reasoning tiers to another model", () => {
  const first = advertisedRecord(state(["one"], ["low", "high"]), "one", "One");
  const second = advertisedRecord({ configOptions: [state(["two"]).configOptions[0]] }, "two", "Two");
  const models = projectCatalog([first, second]);
  assert.deepEqual(models[0].thinking.efforts, ["low", "high"]);
  assert.equal(models[1].reasoning, false);
});

test("unknown labels retain a usable model without fictional OMP effort choices", () => {
  const model = projectCatalog([{ modelId: "custom", name: "Custom", selector: true, thoughtLevels: ["turbo"] }])[0];
  assert.equal(model.id, "custom");
  assert.equal(model.reasoning, false);
});

test("unknown limits and prices use conservative metadata without copying Gemini specifications", () => {
  const [known, gemini25, geminiProAgent, unknown] = projectCatalog(
    ["gemini-4-argon", "gemini-2.5-pro", "gemini-pro-agent", "claude-example"].map(modelId => ({ modelId, name: modelId, selector: true })),
  );
  assert.equal(known.contextWindow, 1_048_576, "a table-listed Gemini model uses its observed limit, not the generic floor");
  assert.equal(known.maxTokens, 65_536);
  assert.equal(gemini25.contextWindow, 1_048_576);
  assert.equal(geminiProAgent.contextWindow, 1_048_576);
  assert.equal(geminiProAgent.maxTokens, 65_536);
  assert.equal(unknown.contextWindow, 32_768);
  assert.equal(unknown.maxTokens, 8192);
  assert.equal(unknown.cost.input, 0);
});

test("unversioned or older Gemini aliases keep conservative limits", () => {
  const models = projectCatalog(["gemini-pro", "gemini-flash", "gemini-exp", "gemini-2.0-flash", "gemini-1.5-pro", "gemini-3-future", "gemini-4-future"]
    .map(modelId => ({ modelId, name: modelId, selector: true })));
  for (const model of models) {
    assert.equal(model.contextWindow, 32_768, `${model.id} must not claim a 1M window without a known version`);
    assert.equal(model.maxTokens, 8192);
  }
  assert.equal(knownModelMetadata("gemini-3-future"), undefined);
});

test("Neon orchestrator reports its advertised 1M context and 65k output", () => {
  const [model] = projectCatalog([{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", selector: true }]);
  assert.equal(model?.contextWindow, 1_048_576);
  assert.equal(model?.maxTokens, 65_536);
});

test("advertised Claude and GPT-OSS models carry CloudCode-observed limits", () => {
  const models = projectCatalog([
    "claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-4-6", "claude-opus-4-6", "gpt-oss-120b",
  ].map(modelId => ({ modelId, name: modelId, selector: true })));
  const byId = new Map(models.map(model => [model.id, model]));
  for (const id of ["claude-sonnet-5-5", "claude-opus-5-5"]) {
    assert.equal(byId.get(id)?.contextWindow, 1_000_000, id);
    assert.equal(byId.get(id)?.maxTokens, 128_000, id);
  }
  for (const id of ["claude-sonnet-4-6", "claude-opus-4-6"]) {
    assert.equal(byId.get(id)?.contextWindow, 250_000, id);
    assert.equal(byId.get(id)?.maxTokens, 64_000, id);
  }
  assert.equal(byId.get("gpt-oss-120b")?.contextWindow, 131_072);
  assert.equal(byId.get("gpt-oss-120b")?.maxTokens, 32_768);
  assert.equal(byId.get("gpt-oss-120b")?.reasoning, false);
  assert.deepEqual(knownModelMetadata("claude-opus-5-5-high"), { contextWindow: 1_000_000, maxTokens: 128_000 });
  assert.deepEqual(knownModelMetadata("models/claude-opus-5-5"), { contextWindow: 1_000_000, maxTokens: 128_000 });
});

test("unknown partner IDs keep the generic floor instead of inheriting Claude limits", () => {
  for (const id of ["claude-sonnet-5-6", "claude-opus-4-7", "gpt-oss-20b", "claude-example"]) {
    const [model] = projectCatalog([{ modelId: id, name: id, selector: true }]);
    assert.equal(model?.contextWindow, 32_768, id);
    assert.equal(model?.maxTokens, 8_192, id);
    assert.equal(knownModelMetadata(id), undefined, id);
  }
});

test("partner fallback models mirror the advertised catalog and current limits", () => {
  assert.deepEqual(PARTNER_FALLBACK_MODELS.map(model => model.id),
    ["claude-sonnet-5-5", "claude-opus-5-5", "gpt-oss-120b"]);
  const sonnet = PARTNER_FALLBACK_MODELS[0]!;
  assert.deepEqual(sonnet.thinking?.efforts, ["low", "medium", "high"]);
  assert.equal(sonnet.thinkingLevelMap?.high, "claude-sonnet-5-5-high");
  assert.equal(sonnet.contextWindow, 1_000_000);
  assert.equal(sonnet.maxTokens, 128_000);
  const gpt = PARTNER_FALLBACK_MODELS[2]!;
  assert.equal(gpt.reasoning, false);
  assert.equal(gpt.contextWindow, 131_072);
  for (const model of PARTNER_FALLBACK_MODELS) assert.equal(model.api, "antigravity-acp-provider");
});

test("offline fallback exposes Hydrogen with xhigh and the partner models", () => {
  const fallback = offlineFallbackModels();
  const byId = new Map(fallback.map(model => [model.id, model]));
  assert.ok(byId.has("gemini-4-hydrogen"), "a fresh install must see Hydrogen without a refresh");
  assert.ok(byId.has("gemini-4-argon"));
  assert.deepEqual(byId.get("gemini-4-hydrogen")?.thinking?.efforts, ["low", "medium", "high", "xhigh"]);
  assert.equal(byId.get("gemini-4-hydrogen")?.contextWindow, 1_048_576);
  assert.equal(byId.get("gemini-4-hydrogen")?.maxTokens, 262_144);
  assert.equal(selectRuntimeModel(byId.get("gemini-4-hydrogen")!, "xhigh").thinkingLevelMap?.high, "gemini-4-hydrogen-xhigh");
  assert.deepEqual(byId.get("gemini-4-argon")?.thinking?.efforts, ["low", "medium", "high"]);
  assert.ok(byId.has("claude-sonnet-5-5"));
  assert.ok(byId.has("claude-opus-5-5"));
  assert.ok(byId.has("gpt-oss-120b"));
  assert.equal(byId.get("claude-sonnet-5-5")?.contextWindow, 1_000_000);
});

test("cache validation accepts all vendors and rejects malformed data", () => {
  assert.equal(readModels([{ modelId: "claude/x", name: "Claude" }]).length, 1);
  assert.equal(readModels([{ modelId: "bad\nmodel", name: "Bad" }]).length, 0);
  assert.equal(readModels([{ modelId: "x", name: "X", thoughtLevels: [null] }]).length, 0);
});

test("grouped server selectors are flattened using their exact values", () => {
  assert.deepEqual(choices({ options: [{ group: "claude", options: [{ value: "claude-a", name: "Claude A" }] }] }), [{ value: "claude-a", name: "Claude A" }]);
});

test("an exact model ID takes precedence over a tier-like suffix", () => {
  assert.deepEqual(resolveSelection(state(["claude-high", "claude"]), "claude-high"), { modelId: "claude-high" });
});

test("legacy compatibility translates only when the base is actually advertised", () => {
  assert.deepEqual(resolveSelection(state(["claude"]), "claude-high"), { modelId: "claude", effort: "high" });
  assert.deepEqual(resolveSelection(state(["other"]), "claude-high"), { modelId: "claude-high" });
});

test("local routes reject removed models and malformed payloads", () => {
  assert.throws(() => resolveSelection(state(["other"]), thoughtRoute("removed", "high")), /no longer advertises/);
  assert.throws(() => parseThoughtRoute("__omp_acp_thought__:bad-data"), /Invalid local/);
  assert.deepEqual(resolveSelection(state(["claude"]), thoughtRoute("claude", "max")), { modelId: "claude", effort: "max" });
});

test("a local route on an empty model selector is a server failure, not a removed model", () => {
  const classify = (models: string[]) => {
    try {
      resolveSelection(state(models), thoughtRoute("gemini-4-neon", "high"));
    } catch (error) {
      return classifyAcpFailure(error);
    }
    throw new Error("expected resolveSelection to throw");
  };
  const empty = classify([]);
  assert.ok(isAcpFailure(empty));
  assert.equal(empty.code, "server");
  const missing = classify(["other"]);
  assert.ok(isAcpFailure(missing));
  assert.equal(missing.code, "model");
});

test("CatalogStore closes discovery session before discarding and closing the connection", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-catalog-close-"));
  const events: string[] = [];
  try {
    const store = new CatalogStore(
      path.join(dir, "models-cache.json"),
      {} as SessionCleanup,
      async () => {},
      () => [],
      async () => {},
      () => ({
        async initialize() { return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }; },
        async authenticate() {},
        async newSession() { return { sessionId: "disc-1", models: { availableModels: [{ modelId: "m1", name: "M1" }] } }; },
        getSessionState() { return {}; },
        async closeSession(id: string) { events.push(`closeSession:${id}`); return true; },
        async discardSession(id: string) { events.push(`discardSession:${id}`); },
        async close() { events.push("close"); },
      }) as unknown as TierConnection,
    );
    const models = await store.discoverModels();
    assert.equal(models.length, 1);
    assert.deepEqual(events, ["closeSession:disc-1", "discardSession:disc-1", "close"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP-discovered contextWindow and maxTokens override static limits and validate bounds", () => {
  const valid = advertisedRecord(state(["gemini-helium"], ["low", "high"]), "gemini-helium", "Gemini Helium", {
    contextWindow: 1_048_576,
    maxTokens: 131_072,
  });
  assert.equal(valid.contextWindow, 1_048_576);
  assert.equal(valid.maxTokens, 131_072);

  const [projected] = projectCatalog([
    valid,
    { modelId: "claude-opus-5-5", name: "Claude Opus 5.5", selector: true, contextWindow: 500_000 },
    { modelId: "legacy-x-low", name: "Legacy X (low)", contextWindow: 262_144 },
    { modelId: "legacy-x-high", name: "Legacy X (high)" },
  ]);
  assert.equal(projected?.contextWindow, 1_048_576);
  assert.equal(projected?.maxTokens, 131_072);

  const all = projectCatalog([
    valid,
    { modelId: "claude-opus-5-5", name: "Claude Opus 5.5", selector: true, contextWindow: 500_000 },
    { modelId: "legacy-x-low", name: "Legacy X (low)", contextWindow: 262_144 },
    { modelId: "legacy-x-high", name: "Legacy X (high)" },
  ]);
  assert.equal(all[1]?.contextWindow, 500_000);
  assert.equal(all[1]?.maxTokens, 128_000); // falls back to KNOWN_MODEL_LIMITS
  assert.equal(all[2]?.contextWindow, 262_144); // inherited from grouped variant

  assert.equal(readModels([{ modelId: "bad-ctx", name: "Bad", contextWindow: 100 }]).length, 0);
  assert.equal(readModels([{ modelId: "bad-max", name: "Bad", maxTokens: 0 }]).length, 0);
  assert.equal(readModels([{ modelId: "bad-float", name: "Bad", contextWindow: 8192.5 }]).length, 0);
});

test("CatalogStore does not attribute a previous model's usage size to a model without a new usage_update", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-catalog-stale-usage-"));
  const contextUsage = new Map<string, { used: number; size: number; rev: number; promptStartRev: number }>();
  try {
    const store = new CatalogStore(
      path.join(dir, "models-cache.json"),
      {} as SessionCleanup,
      async () => {},
      () => [],
      async () => {},
      () => ({
        contextUsage,
        async initialize() { return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }; },
        async authenticate() {},
        async newSession() {
          contextUsage.set("disc-stale", { used: 0, size: 1_048_576, rev: 1, promptStartRev: 0 });
          return { sessionId: "disc-stale", ...state(["model-a", "model-b"]) };
        },
        async setModel() {},
        getSessionState() { return state(["model-a", "model-b"]); },
        async closeSession() { return true; },
        async discardSession() {},
        async close() {},
      }) as unknown as TierConnection,
    );
    const models = projectCatalog(await store.discoverModels());
    assert.deepEqual(models.map(m => [m.id, m.contextWindow]), [
      ["model-a", 1_048_576],
      ["model-b", 32_768],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CatalogStore captures dynamic contextWindow from usage_update during model discovery", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-catalog-usage-"));
  const contextUsage = new Map<string, { used: number; size: number; rev: number; promptStartRev: number }>();
  const sizes: Record<string, number> = { "gemini-helium": 1_048_576, "claude-opus-5-5": 1_000_000 };
  try {
    const store = new CatalogStore(
      path.join(dir, "models-cache.json"),
      {} as SessionCleanup,
      async () => {},
      () => [],
      async () => {},
      () => ({
        contextUsage,
        async initialize() { return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }; },
        async authenticate() {},
        async newSession() {
          contextUsage.set("disc-2", { used: 0, size: 1_048_576, rev: 1, promptStartRev: 0 });
          return { sessionId: "disc-2", ...state(["gemini-helium", "claude-opus-5-5"]) };
        },
        async setModel(sessionId: string, modelId: string) {
          const size = sizes[modelId];
          if (size !== undefined && contextUsage.get(sessionId)?.size !== size) {
            contextUsage.set(sessionId, { used: 0, size, rev: 2, promptStartRev: 0 });
          }
        },
        getSessionState() { return state(["gemini-helium", "claude-opus-5-5"]); },
        async closeSession() { return true; },
        async discardSession() {},
        async close() {},
      }) as unknown as TierConnection,
    );
    const models = await store.discoverModels();
    assert.deepEqual(models.map(m => [m.modelId, m.contextWindow]), [
      ["gemini-helium", 1_048_576],
      ["claude-opus-5-5", 1_000_000],
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("catalog rows declare the 300-second prompt cache lifetime", () => {
  const models = projectCatalog([
    { modelId: "gemini-4-argon-low", name: "Gemini 4 Argon (low)" },
    { modelId: "gemini-4-argon-high", name: "Gemini 4 Argon (high)" },
    { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", selector: true },
  ]);
  assert.ok(models.length > 0);
  for (const model of models) {
    assert.deepEqual(model.promptCache, { short: 300 }, model.id);
  }
});

test("partner and offline fallback rows declare the 300-second prompt cache lifetime", () => {
  assert.ok(PARTNER_FALLBACK_MODELS.length > 0);
  for (const model of PARTNER_FALLBACK_MODELS) {
    assert.deepEqual(model.promptCache, { short: 300 }, model.id);
  }
  const offline = offlineFallbackModels();
  assert.ok(offline.length > 0);
  for (const model of offline) {
    assert.deepEqual(model.promptCache, { short: 300 }, model.id);
  }
});

test("knownModelMetadata and modelLimits agree on gemini-pro-agent-foo and projectModels deduplicates colliding IDs", () => {
  assert.deepEqual(knownModelMetadata("gemini-pro-agent-foo"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-pro-agent-foo"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  const variants = [
    { modelId: "gemini-4-argon-low", name: "Gemini 4 Argon (low)" },
    { modelId: "gemini-4-argon-high", name: "Gemini 4 Argon (high)" },
  ];
  const canonical = { modelId: "gemini-4-argon", name: "Gemini 4 Argon" };
  for (const models of [[...variants, canonical], [canonical, ...variants]]) {
    const projected = projectModels(models);
    assert.deepEqual(projected.map(m => m.id), ["gemini-4-argon"]);
    assert.equal(projected[0]!.reasoning, true);
    assert.equal(projected[0]!.thinkingLevelMap?.low, "gemini-4-argon-low");
    assert.equal(projected[0]!.thinkingLevelMap?.high, "gemini-4-argon-high");
  }
});
