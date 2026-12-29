import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { Diagnostics, instrumentRuntime } from "../extension/diagnostics.ts";
import { CatalogStore, type ConfiguredCatalogModel } from "../extension/catalog-store.ts";
import { SessionRuntimePool } from "../extension/runtime-pool.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import type { OmpCommandContext } from "../extension/auth-sync.ts";
import { PARTNER_FALLBACK_MODELS, parseThoughtRoute, selectRuntimeModel, type AdvertisedModel } from "../extension/model-catalog.ts";
import type { RebuildDiagnosticEvent } from "../extension/runtime/runtime.ts";
import { Type } from "../extension/runtime.mjs";

test("actual OMP wrapper refreshes tool audit for same-array additions/removals and schema/name edits", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tools-mutable-"));
  const hooks = new Map<string, Function>(), traces: string[] = [];
  const originalError = console.error, previousTrace = process.env.OMP_ACP_TRACE;
  let provider: any;
  try {
    process.env.OMP_ACP_TRACE = "1";
    // The wrapper publishes the audit it actually used through its trace line.
    console.error = (...args: unknown[]) => {
      if (args[0] === "[ACP tools]" && typeof args[1] === "string") traces.push(args[1]);
    };
    await registerOmpAdapter({ on: (name: string, fn: Function) => hooks.set(name, fn), registerTool() {},
      registerProvider: (_name: string, value: any) => { provider = value; },
      registerCommand() {} }, state);
    assert.equal(provider.usage?.id, "antigravity-acp-provider");
    assert.equal(typeof provider.usage?.fetchUsage, "function");
    const tools: any[] = [{ name: "read", description: "read", parameters: Type.Object({ path: Type.String() }) }];
    async function audit(): Promise<{ offered: string[]; available: string[]; omitted: Array<{ name: string; reason: string }> }> {
      // Abort before startup: exercises real tool projection, but never spawns
      // ACP, reads credentials or sends a model request.
      for await (const _ of provider.streamSimple(provider.models[0], { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools }, { signal: AbortSignal.abort() })) {}
      const trace = traces.pop();
      assert.ok(trace, "the wrapper must publish the tool audit it used");
      return JSON.parse(trace);
    }
    assert.deepEqual((await audit()).available, ["read"]);
    tools.push({ name: "bash", parameters: Type.Object({ cmd: Type.String() }) });
    assert.deepEqual((await audit()).available, ["read", "bash"]);
    tools.splice(0, 1); assert.deepEqual((await audit()).available, ["bash"]);
    tools[0].name = "renamed"; assert.deepEqual((await audit()).available, ["renamed"]);
    tools[0].parameters.type = "array";
    const omitted = (await audit()).omitted;
    assert.deepEqual(omitted.map(tool => tool.name), ["renamed"]);
    assert.match(omitted[0]!.reason, /schema omitted/);
  } finally {
    console.error = originalError;
    if (previousTrace === undefined) delete process.env.OMP_ACP_TRACE;
    else process.env.OMP_ACP_TRACE = previousTrace;
    await hooks.get("session_shutdown")?.({}, {});
    await fs.rm(state, { recursive: true, force: true });
  }
});

test("inference refuses to start ACP when the local Google login is absent", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-preflight-"));
  const geminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-preflight-home-"));
  const previousHome = process.env.GEMINI_HOME, previousKey = process.env.GEMINI_API_KEY;
  const { keychain, secretService } = await import("../extension/auth-sync.ts");
  const previousPresent = keychain.present;
  const previousSecretPresent = secretService.present;
  let provider: any, spawns = 0;
  try {
    process.env.GEMINI_HOME = geminiHome;
    delete process.env.GEMINI_API_KEY;
    keychain.present = async () => false;
    // Inference shares authReady(); keep the Linux keyring probe synthetic so
    // the preflight can never read the real user keyring.
    secretService.present = async () => false;
    await registerOmpAdapter({ on: () => {}, registerTool() {},
      registerProvider: (_name: string, value: any) => { provider = value; },
      registerCommand() {} }, state, () => { spawns++; throw new Error("ACP must not spawn"); });
    const events: any[] = [];
    for await (const event of provider.streamSimple(provider.models[0],
      { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, {})) events.push(event);
    assert.match(events.find(event => event.type === "error")?.error.errorMessage ?? "", /not signed in.*\/login/i);
    assert.equal(spawns, 0);
  } finally {
    keychain.present = previousPresent;
    secretService.present = previousSecretPresent;
    if (previousHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = previousHome;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previousKey;
    await fs.rm(state, { recursive: true, force: true });
    await fs.rm(geminiHome, { recursive: true, force: true });
  }
});

test("the initial offline catalog includes Argon without spawning ACP", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-offline-argon-"));
  let models: ConfiguredCatalogModel[] | undefined;
  let spawns = 0;
  try {
    await registerOmpAdapter({
      on() {},
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => {
        if (!value || typeof value !== "object" || !("models" in value) || !Array.isArray(value.models)) {
          throw new Error("provider did not expose its model catalog");
        }
        models = value.models as ConfiguredCatalogModel[];
      },
    }, state, () => { spawns++; throw new Error("offline catalog must not spawn ACP"); });
    const argon = models?.find(model => model.id === "gemini-4-argon");
    assert.ok(argon, "Argon must be selectable before dynamic discovery succeeds");
    assert.equal(argon.name, "Gemini 4 Argon");
    assert.equal(argon.contextWindow, 1_048_576);
    assert.equal(argon.maxTokens, 65_536);
    assert.equal(argon.reasoning, true);
    assert.deepEqual(argon.thinking?.efforts, ["low", "medium", "high"]);
    assert.equal(selectRuntimeModel(argon, "low").thinkingLevelMap?.low, "gemini-4-argon-low");
    assert.equal(selectRuntimeModel(argon, "high").thinkingLevelMap?.high, "gemini-4-argon-high");
    assert.equal(spawns, 0);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("catalog discovery refuses to prepare ACP when auth preflight fails", async () => {
  let prepared = 0, auth = 0;
  const store = new CatalogStore("/nonexistent/models.json", {} as any,
    async () => { prepared++; }, () => [], async () => { auth++; throw new Error("not signed in"); });
  await assert.rejects(store.discoverModels(), /not signed in/);
  assert.equal(auth, 1);
  assert.equal(prepared, 0);
});

test("idle runtime cap evicts LRU only, protects leases/busy work and awaits pending teardown", async () => {
  const closed: number[] = []; let serial = 0, busy = false;
  const pool = new SessionRuntimePool(() => ({ id: ++serial }), async entry => { closed.push(entry.id); },
    { timeoutMs: 0, maxIdleEntries: 1, canDispose: () => !busy });
  const active = pool.acquire("active");
  const old = pool.get("old"); pool.get("recent");
  assert.deepEqual(closed, [old.id]); assert.ok(pool.peek("active"));
  busy = true; pool.get("busy"); assert.ok(pool.peek("recent"));
  busy = false; active.release();
  assert.equal(pool.values().length, 1);
  await pool.closeAll(); assert.equal(new Set(closed).size, serial);
});

test("model discovery is single-flight, shares failure and retries on next refresh", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-discovery-shared-"));
  try {
    const store: any = new CatalogStore(path.join(state, "models.json"), {} as any, async () => {}, () => []);
    let calls = 0, fail = true;
    store.discoverOnce = async () => { calls++; await Promise.resolve(); if (fail) throw new Error("synthetic"); return [{ modelId: "gemini-3.8-flash", name: "Flash" }]; };
    const failed = await Promise.allSettled([store.refresh({ defaults: {}, models: {} }), store.refresh({ defaults: {}, models: {} })]);
    assert.equal(calls, 1); assert.ok(failed.every(r => r.status === "rejected"));
    fail = false;
    await Promise.all([store.refresh({ defaults: {}, models: {} }), store.refresh({ defaults: {}, models: {} })]);
    assert.equal(calls, 2); assert.equal(store.currentModels[0].id, "gemini-3.8-flash");
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("startup refresh treats only a recent non-empty discovery cache as fresh", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-freshness-"));
  try {
    const file = path.join(state, "models.json");
    const store = new CatalogStore(file, {} as any, async () => {}, () => []);
    assert.equal(store.cachedCatalogIsFresh(60_000), false, "a missing cache is not fresh");
    await fs.writeFile(file, JSON.stringify({
      schemaVersion: 2,
      discoveredAt: new Date().toISOString(),
      models: [{ modelId: "custom", name: "Custom" }],
      promptCapabilities: { audio: false, embeddedContext: false },
    }));
    assert.equal(store.cachedCatalogIsFresh(60_000), true);
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 2, discoveredAt: new Date().toISOString(), models: [] }));
    assert.equal(store.cachedCatalogIsFresh(60_000), false, "an empty discovery is not fresh");
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 2, models: [{ modelId: "custom", name: "Custom" }] }));
    assert.equal(store.cachedCatalogIsFresh(60_000), false, "an undated cache is not fresh");
    store.invalidate();
    assert.equal(store.cachedCatalogIsFresh(60_000), false, "an invalidated account cache is never fresh");
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("catalog discovery skips a model that rejects selection", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-discovery-skip-"));
  try {
    const sessionState = { configOptions: [{
      id: "model", category: "model", type: "select", currentValue: "good",
      options: [{ value: "bad", name: "Bad" }, { value: "good", name: "Good" }],
    }] };
    const connection = {
      async initialize() {},
      async newSession() { return { sessionId: "session", ...sessionState }; },
      async setModel(_sessionId: string, value: string) {
        if (value === "bad") throw new Error("unavailable");
      },
      getSessionState() { return sessionState; },
      async discardSession() {},
      async close() {},
    };
    const store = new CatalogStore(path.join(state, "models.json"), {} as any, async () => {}, () => [],
      async () => {}, () => connection as any);
    const models = await store.discoverModels();
    assert.deepEqual(models.map(model => model.modelId), ["good"]);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("shared refresh uses the latest settings and removes stale model entries", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-refresh-settings-"));
  try {
    const store = new CatalogStore(path.join(state, "models.json"), {} as any, async () => {}, () => []);
    const gate = Promise.withResolvers<any[]>();
    store.discoverModels = () => gate.promise;
    const first = store.refresh({ defaults: { contextWindow: 65536 }, models: {} });
    const second = store.refresh({ defaults: { contextWindow: 131072 }, models: {} });
    gate.resolve([{ modelId: "gemini-3.8-flash", name: "Flash" }]);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b); assert.equal(a[0].contextWindow, 131072);
    store.projectWithSettings([], { defaults: {}, models: {} });
    assert.equal(store.upstreamModels.size, 0);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("catalog reads and reconfiguration keep current models and lookup state consistent", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-state-"));
  try {
    const file = path.join(state, "models.json");
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 2, models: [{ modelId: "custom", name: "Custom" }] }));
    const store = new CatalogStore(file, {} as any, async () => {}, () => []);
    const defaults = { defaults: {}, models: {} };
    store.loadInitialOrCached(defaults);
    assert.equal(store.hasUpstreamCatalog, true, "a persisted catalog is already upstream-verified");
    const original = store.getDynamicModels(defaults);
    const changed = store.reconfigure({ defaults: { contextWindow: 65536 }, models: {} });
    assert.equal(changed[0].contextWindow, 65536);
    assert.equal(store.getDynamicModels(defaults)[0].contextWindow, 32768);
    assert.equal(store.currentModels, store.getDynamicModels(defaults));
    assert.equal(store.upstreamModels.get("custom"), store.currentModels[0]);
    store.reconfigure({ defaults: { contextWindow: 65536 }, models: {} });
    assert.equal(store.reconfigure(defaults)[0].contextWindow, original[0].contextWindow,
      "Removing an override restores the source model limits");

    const before = store.currentModels;
    assert.throws(() => store.projectWithSettings([
      ...before, { ...before[0], id: "invalid", contextWindow: 4096, maxTokens: 8192 },
    ], defaults), /Invalid token budgets/);
    assert.equal(store.currentModels, before);
    assert.equal(store.upstreamModels.size, 1, "Failed projection cannot partially replace the live catalog");
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("catalog invalidation removes the account cache and ignores stale discovery", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-invalidate-"));
  try {
    const file = path.join(state, "models.json");
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 2, models: [{ modelId: "old-account", name: "Old" }] }));
    const store = new CatalogStore(file, {} as any, async () => {}, () => []);
    const settings = { defaults: {}, models: {} };
    assert.equal(store.loadInitialOrCached(settings).length, 1);
    assert.equal(store.hasUpstreamCatalog, true);
    store.invalidate();
    assert.equal(store.hasUpstreamCatalog, false);
    assert.equal(store.currentModels.length, 0);
    assert.equal(store.upstreamModels.size, 0);
    assert.equal(fsSync.existsSync(file), false);

    const gate = Promise.withResolvers<AdvertisedModel[]>();
    store.discoverModels = () => gate.promise;
    const pending = store.refresh(settings);
    store.invalidate();
    gate.resolve([{ modelId: "old-account", name: "Old" }]);
    assert.deepEqual(await pending, []);
    assert.equal(fsSync.existsSync(file), false, "a stale discovery must not recreate the cache");
    assert.equal(store.hasUpstreamCatalog, false);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("catalog invalidation quarantines a readable cache when removal fails", async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-quarantine-"));
  try {
    const file = path.join(state, "models.json");
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 2, models: [{ modelId: "old-account", name: "Old" }] }));
    const store = new CatalogStore(file, {} as any, async () => {}, () => [...PARTNER_FALLBACK_MODELS]);
    const settings = { defaults: {}, models: {} };
    const fallbackIds = PARTNER_FALLBACK_MODELS.map(model => model.id);
    assert.deepEqual(store.loadInitialOrCached(settings).map(model => model.id), ["old-account"]);

    const originalRm = fsSync.rmSync;
    const originalRename = fsSync.renameSync;
    const rm = t.mock.method(fsSync, "rmSync", (target, options) => {
      if (target === file) throw Object.assign(new Error("synthetic busy cache"), { code: "EBUSY" });
      return originalRm(target, options);
    });
    const rename = t.mock.method(fsSync, "renameSync", (from, to) => {
      if (to === file) throw Object.assign(new Error("synthetic read-only cache"), { code: "EACCES" });
      return originalRename(from, to);
    });
    store.invalidate();
    assert.equal(fsSync.existsSync(file), true, "the stale cache must remain readable");
    assert.deepEqual(store.readCachedCatalog(), [], "quarantine must hide the stale cache");
    assert.deepEqual(store.loadInitialOrCached(settings).map(model => model.id), fallbackIds);
    assert.equal(store.hasUpstreamCatalog, false);
    assert.deepEqual(store.getDynamicModels(settings).map(model => model.id), fallbackIds);
    rm.mock.restore();
    rename.mock.restore();

    store.discoverModels = async () => [{ modelId: "new-account", name: "New" }];
    await store.refresh(settings);
    assert.deepEqual(store.loadInitialOrCached(settings).map(model => model.id), ["new-account"],
      "a successful discovery write must lift the quarantine");
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("catalog cache notices in-place settings changes and reuses missing-file fallbacks", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-fallback-"));
  try {
    let reads = 0;
    const store = new CatalogStore(path.join(state, "missing.json"), {} as any, async () => {}, () => {
      reads++;
      return [{ id: "custom", contextWindow: 32768, maxTokens: 8192 } as any];
    });
    const settings = { defaults: { contextWindow: 65536 }, models: {} };
    const first = store.getDynamicModels(settings);
    assert.equal(store.getDynamicModels(settings), first);
    assert.equal(reads, 1);
    settings.defaults.contextWindow = 131072;
    assert.equal(store.getDynamicModels(settings)[0].contextWindow, 131072);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("known partner limits stay catalog defaults that user settings can override", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-partner-limits-"));
  try {
    const store = new CatalogStore(path.join(state, "missing.json"), {} as any, async () => {},
      () => [...PARTNER_FALLBACK_MODELS]);
    const models = store.loadInitialOrCached({
      defaults: { contextWindow: 65_536, maxTokens: 8_192 },
      models: { "claude-opus-5-5": { maxTokens: 2_048 } },
    });
    const byId = new Map(models.map(model => [model.id, model]));
    assert.equal(byId.get("claude-sonnet-5-5")?.contextWindow, 65_536);
    assert.equal(byId.get("claude-sonnet-5-5")?.maxTokens, 8_192);
    assert.equal(byId.get("claude-opus-5-5")?.contextWindow, 65_536);
    assert.equal(byId.get("claude-opus-5-5")?.maxTokens, 2_048);
    // Pricing stays the current API-equivalent table, not a fork copy.
    assert.equal(byId.get("claude-sonnet-5-5")?.cost.input, 2);
    assert.equal(byId.get("claude-opus-5-5")?.cost.input, 4);
    assert.equal(byId.get("gpt-oss-120b")?.cost.input, 0.15);
    assert.equal(store.hasUpstreamCatalog, false);
    assert.equal(store.upstreamModels.size, 0);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("offline fallbacks stay unverified until a real refresh supplies discovered efforts", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-unverified-"));
  try {
    const store = new CatalogStore(path.join(state, "models-cache.json"), {} as any, async () => {}, () => [
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
        baseUrl: "", reasoning: true, input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 65_536,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high" },
        thinking: { mode: "effort", efforts: ["low", "medium", "high"], defaultLevel: "high" } },
    ]);
    const settings = { defaults: {}, models: {} };
    assert.equal(store.loadInitialOrCached(settings).length, 1);
    assert.equal(store.hasUpstreamCatalog, false);
    assert.equal(store.upstreamModels.size, 0);
    assert.equal(store.getDynamicModels(settings).length, 1);
    assert.equal(store.upstreamModels.size, 0);
    assert.equal(store.reconfigure({ defaults: { contextWindow: 131_072 }, models: {} }).length, 1);
    assert.equal(store.hasUpstreamCatalog, false);
    assert.equal(store.upstreamModels.size, 0);

    store.discoverModels = async () => { throw new Error("synthetic discovery failure"); };
    await assert.rejects(store.refresh(settings), /synthetic discovery failure/);
    assert.equal(store.hasUpstreamCatalog, false, "a failed refresh must not mark the fallback as upstream-verified");
    assert.equal(store.upstreamModels.size, 0);
    assert.equal(store.currentModels.length, 1);

    store.discoverModels = async () => [{
      modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", selector: true,
      thoughtLevels: ["low", "medium", "high", "xhigh"], defaultThoughtLevel: "xhigh",
    }];
    const refreshed = await store.refresh(settings);
    assert.equal(store.hasUpstreamCatalog, true);
    assert.equal(store.upstreamModels.has("gemini-4-hydrogen"), true);
    assert.deepEqual(refreshed[0]?.thinking?.efforts, ["low", "medium", "high", "xhigh"]);
    assert.equal(refreshed[0]?.thinking?.defaultLevel, "xhigh");
    assert.deepEqual(parseThoughtRoute(selectRuntimeModel(refreshed[0]!, "xhigh").thinkingLevelMap!.high!),
      { modelId: "gemini-4-hydrogen", effort: "xhigh" });
    const cached = JSON.parse(await fs.readFile(path.join(state, "models-cache.json"), "utf8"));
    assert.deepEqual(cached.models[0].thoughtLevels, ["low", "medium", "high", "xhigh"]);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("first inference on a fresh profile discovers the catalog and republishes xhigh efforts", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stream-discovery-"));
  const geminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stream-discovery-home-"));
  const previousBin = process.env.AGY_ACP_BIN, previousKey = process.env.GEMINI_API_KEY;
  const previousHome = process.env.GEMINI_HOME;
  const registrations: any[] = [];
  const hooks = new Map<string, Function>();
  let provider: any;
  let discoveries = 0;
  const sessionState = {
    configOptions: [
      { id: "model", category: "model", type: "select", currentValue: "gemini-4-hydrogen",
        options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
      { id: "thinking_level", category: "thought_level", type: "select", currentValue: "xhigh",
        options: ["low", "medium", "high", "xhigh"].map(value => ({ value, name: value })) },
    ],
  };
  try {
    // An explicit (non-existent) bin keeps launch-plan resolution on the env
    // branch; every connection is the injected fake, so no ACP process starts.
    process.env.AGY_ACP_BIN = path.join(state, "fake-agy");
    process.env.GEMINI_HOME = geminiHome;
    process.env.GEMINI_API_KEY = "test-key";
    await registerOmpAdapter({
      on: (name: string, fn: Function) => hooks.set(name, fn),
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name: string, value: any) => { provider = value; registrations.push(value); },
    }, state, () => ({
      activePrompts: 0,
      process: { exited: Promise.resolve(), alive: true },
      async initialize() { return {}; },
      async newSession() { discoveries++; return { sessionId: `disc-${discoveries}`, ...sessionState }; },
      async setModel() {},
      getSessionState() { return sessionState; },
      async discardSession() {},
      async close() {},
      async setMode() {},
      async setOmpContextWindow() {},
      async setOmpSystemInstructions() {},
      async setOmpSessionKind() {},
      configureUsage() {},
      prompt() { throw new Error("stop after discovery"); },
    }) as any);
    const initial = provider.models.find((model: any) => model.id === "gemini-4-hydrogen");
    assert.ok(initial, "the offline fallback must expose Hydrogen before discovery");
    assert.equal(initial.thinking?.defaultLevel, "high");

    const events: any[] = [];
    for await (const event of provider.streamSimple(initial,
      { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, {})) events.push(event);
    assert.ok(discoveries >= 1, "a missing cache must trigger ACP discovery before inference");
    const cached = JSON.parse(await fs.readFile(path.join(state, "models-cache.json"), "utf8"));
    assert.equal(cached.models[0].modelId, "gemini-4-hydrogen");
    assert.deepEqual(cached.models[0].thoughtLevels, ["low", "medium", "high", "xhigh"]);

    assert.ok(registrations.length >= 2, "the host must receive the discovery result, not just the lookup map");
    const updated = registrations.at(-1)?.models.find((model: any) => model.id === "gemini-4-hydrogen");
    assert.ok(updated, "the refreshed provider must still expose the selected model");
    assert.deepEqual(updated.thinking?.efforts, ["low", "medium", "high", "xhigh"]);
    assert.equal(updated.thinking?.defaultLevel, "xhigh");
    assert.equal(updated.contextWindow, 1_048_576);
    assert.equal(updated.maxTokens, 262_144);
    assert.deepEqual(parseThoughtRoute(selectRuntimeModel(updated, "xhigh").thinkingLevelMap!.high!),
      { modelId: "gemini-4-hydrogen", effort: "xhigh" });

    const before = discoveries;
    for await (const _ of provider.streamSimple({ ...initial, id: "retired-model" },
      { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] }, {})) { /* drain */ }
    assert.equal(discoveries, before, "a successful refresh must not be repeated for an unknown model");
  } finally {
    await hooks.get("session_shutdown")?.({}, {});
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previousBin;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previousKey;
    if (previousHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = previousHome;
    await fs.rm(state, { recursive: true, force: true });
    await fs.rm(geminiHome, { recursive: true, force: true });
  }
});

test("account session counts reuse unchanged files but follow rewrites and stat failures", async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-account-count-"));
  const file = path.join(state, "sessions.json");
  const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  const notices: string[] = [];
  let command: { handler: (args: string, ctx: OmpCommandContext) => Promise<void> } | undefined;
  const ctx = { ui: { notify: (message: string) => notices.push(message) } } as OmpCommandContext;
  const writeRecords = async (count: number) => {
    await fs.writeFile(file, JSON.stringify(Array.from({ length: count }, (_, index) => ({ piSessionId: `session-${index}` }))));
  };
  try {
    await writeRecords(1);
    await registerOmpAdapter({
      on: (name, fn) => hooks.set(name, fn),
      registerTool() {},
      registerProvider() {},
      registerCommand: (_name, value) => { command = value; },
    }, state);
    const read = t.mock.method(fsSync, "readFileSync");
    const sessionReads = () => read.mock.calls.filter(call => call.arguments[0] === file).length;
    await command!.handler("account", ctx);
    assert.match(notices.at(-1)!, /Saved ACP sessions: 1/);
    assert.equal(sessionReads(), 1);
    await command!.handler("account", ctx);
    assert.equal(sessionReads(), 1, "an unchanged fingerprint must reuse the parsed count");
    await writeRecords(2);
    await command!.handler("account", ctx);
    assert.match(notices.at(-1)!, /Saved ACP sessions: 2/);
    assert.equal(sessionReads(), 2, "an external rewrite must invalidate the fingerprint");

    const originalStat = fsSync.statSync;
    t.mock.method(fsSync, "statSync", (target, options) => {
      if (target === file) throw Object.assign(new Error("synthetic transient stat failure"), { code: "EMFILE" });
      return originalStat(target, options);
    });
    await writeRecords(3);
    await command!.handler("account", ctx);
    assert.match(notices.at(-1)!, /Saved ACP sessions: 3/);
    assert.equal(sessionReads(), 3, "a stat failure must fall through to a fresh read");
    await command!.handler("account", ctx);
    assert.equal(sessionReads(), 4, "a transient stat failure must not become a cached zero or stale count");
  } finally {
    await hooks.get("session_shutdown")?.({}, ctx);
    await fs.rm(state, { recursive: true, force: true });
  }
});

test("failed catalog persistence leaves the live catalog intact", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-catalog-commit-"));
  try {
    const file = path.join(state, "models.json");
    const store = new CatalogStore(file, {} as any, async () => {}, () => []);
    const original = store.projectWithSettings([{ id: "old", contextWindow: 32768, maxTokens: 8192 } as any],
      { defaults: {}, models: {} });
    store.discoverModels = async () => [{ modelId: "new", name: "New" }];
    await fs.mkdir(file);
    await assert.rejects(store.refresh({ defaults: {}, models: {} }));
    assert.equal(store.currentModels, original);
    assert.deepEqual([...store.upstreamModels.keys()], ["old"]);
    assert.deepEqual((await fs.readdir(state)).filter(name => name.endsWith(".tmp")), []);
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("global shutdown waits for a detached runtime teardown", async () => {
  const gate = Promise.withResolvers<void>();
  const pool = new SessionRuntimePool(() => ({}), () => gate.promise);
  pool.get("closing");
  const closing = pool.close("closing");
  let stopped = false;
  const stopping = pool.closeAll().then(() => { stopped = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(stopped, false);
  gate.resolve(); await Promise.all([closing, stopping]);
  assert.equal(stopped, true);
});

test("diagnostics defaults off, persists only enablement and clears timing and rebuilds", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-diagnostics-"));
  try {
    const file = path.join(state, "diagnostics.json"), d = new Diagnostics(file);
    const rebuild = { routeKind: "main", reason: "cwd-changed", previousCount: 4, incomingCount: 5 } as const;
    assert.deepEqual(d.status().rebuilds, { count: 0, capacity: 32, byReason: {}, recent: [] });
    d.record("ignored", 1);
    d.recordRebuild(rebuild);
    assert.equal(d.status().samples, 0);
    assert.equal(d.status().rebuilds.count, 0);

    d.configure(true);
    for (let i = 0; i < 200; i++) d.record("history.compare", i);
    d.recordRebuild(rebuild);
    assert.equal(d.status().samples, 128);
    assert.equal(d.status().rebuilds.count, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { enabled: true });
    const restarted = new Diagnostics(file).status();
    assert.equal(restarted.enabled, true);
    assert.equal(restarted.rebuilds.count, 0);

    d.reset();
    assert.equal(d.status().samples, 0);
    assert.deepEqual(d.status().rebuilds, { count: 0, capacity: 32, byReason: {}, recent: [] });
    d.record("history.compare", 1);
    d.recordRebuild(rebuild);
    assert.equal(d.status().rebuilds.count, 1);

    d.configure(false);
    assert.equal(d.status().samples, 0);
    assert.deepEqual(d.status().rebuilds, { count: 0, capacity: 32, byReason: {}, recent: [] });
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { enabled: false });
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("diagnostics groups every stage and preserves its existing upper-median reporting", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-diagnostics-stages-"));
  try {
    const d = new Diagnostics(path.join(state, "diagnostics.json"));
    d.configure(true);
    for (const [stage, ms] of [["alpha", 3], ["beta", 9], ["alpha", 1], ["beta", 11], ["alpha", 2]] as const) d.record(stage, ms);
    assert.deepEqual(d.status().stages, {
      alpha: { count: 3, medianMs: 2, maxMs: 3 },
      beta: { count: 2, medianMs: 11, maxMs: 11 },
    });
  } finally { await fs.rm(state, { recursive: true, force: true }); }
});

test("diagnostics retains the latest 32 rebuilds in order and counts reasons only for retained events", () => {
  const d = new Diagnostics("", true);
  d.recordRebuild({ routeKind: "main", reason: "cwd-changed", previousCount: 1, incomingCount: 2 });
  d.recordRebuild({ routeKind: "main", reason: "cwd-changed", previousCount: 2, incomingCount: 3 });
  for (let i = 3; i <= 34; i++) {
    const route = i % 2 ? { routeKind: "shadow", reason: "rewind" } as const : { routeKind: "main", reason: "model-changed" } as const;
    d.recordRebuild({ ...route, previousCount: i, incomingCount: i + 1 });
  }
  const { capacity, count, byReason, recent } = d.status().rebuilds;
  assert.equal(capacity, 32);
  assert.equal(count, 32);
  assert.deepEqual(byReason, { "main:model-changed": 16, "shadow:rewind": 16 });
  assert.deepEqual(recent.map(event => event.previousCount), Array.from({ length: 32 }, (_, i) => i + 3));
});

test("diagnostics excludes private fields and only retains bounded own tool names", () => {
  const d = new Diagnostics("", true);
  const event = {
    routeKind: "main",
    reason: "prefix-mismatch",
    previousCount: 4,
    incomingCount: 5,
    restored: false,
    checkpointAvailable: true,
    forkFallback: "unsupported",
    cwd: "private-cwd",
    sessionId: "private-session",
    firstMismatch: {
      index: 2,
      expectedRole: "toolResult",
      actualRole: "toolResult",
      hasRewriteMarker: true,
      reason: "digest-mismatch",
      toolName: "a".repeat(128) + "truncated-tail",
      content: "private-output",
      toolCallId: "private-call",
      toolInput: { arg: "private-input" },
    },
  } as const;
  d.recordRebuild(event);
  assert.deepEqual(d.status().rebuilds.recent, [{
    routeKind: "main",
    reason: "prefix-mismatch",
    previousCount: 4,
    incomingCount: 5,
    restored: false,
    checkpointAvailable: true,
    forkFallback: "unsupported",
    firstMismatch: {
      index: 2,
      expectedRole: "toolResult",
      actualRole: "toolResult",
      hasRewriteMarker: true,
      reason: "digest-mismatch",
      toolName: "a".repeat(128),
    },
  }]);

  const { toolName: _toolName, ...mismatch } = event.firstMismatch;
  const inheritedName: unknown = Object.assign(Object.create({ toolName: "private-inherited" }), mismatch);
  for (const firstMismatch of [inheritedName, { ...mismatch, toolName: "" }, { ...mismatch, toolName: { content: "private-nested" } }]) {
    d.recordRebuild({ ...event, firstMismatch } as RebuildDiagnosticEvent);
  }
  const recent = d.status().rebuilds.recent;
  assert.equal(recent.length, 4);
  for (const rebuild of recent.slice(1)) {
    assert.ok(rebuild.firstMismatch);
    assert.equal(Object.hasOwn(rebuild.firstMismatch, "toolName"), false);
  }
});

test("diagnostics rejects private data disguised as rebuild metadata", () => {
  const d = new Diagnostics("", true);
  const event = {
    routeKind: "main",
    reason: "prefix-mismatch",
    previousCount: 4,
    incomingCount: 5,
    checkpointAvailable: true,
  } as const;
  d.recordRebuild({ ...event, reason: "private-reason" } as unknown as RebuildDiagnosticEvent);
  d.recordRebuild({ ...event, incomingCount: { content: "private-output" } } as unknown as RebuildDiagnosticEvent);
  d.recordRebuild({
    ...event,
    restored: { cwd: "private-cwd" },
    firstMismatch: {
      index: 2,
      expectedRole: { content: "private-message" },
      actualRole: "private-role",
      hasRewriteMarker: true,
      reason: "digest-mismatch",
    },
  } as unknown as RebuildDiagnosticEvent);
  assert.deepEqual(d.status().rebuilds.recent, [{
    ...event,
    firstMismatch: {
      index: 2,
      expectedRole: undefined,
      actualRole: undefined,
      hasRewriteMarker: true,
      reason: "digest-mismatch",
    },
  }]);
});

test("diagnostics projects only whitelisted main fork fallbacks and never cold starts", () => {
  const d = new Diagnostics("", true);
  const main = { routeKind: "main", reason: "history-shortened", previousCount: 5, incomingCount: 4 } as const;
  const shadow = { routeKind: "shadow", reason: "rewind", previousCount: 5, incomingCount: 4 } as const;

  d.recordRebuild({ ...main, forkFallback: "no-checkpoint" });
  for (const forkFallback of ["/private/project", "constructor", { sessionId: "private-session" }]) {
    d.recordRebuild({ ...main, forkFallback } as RebuildDiagnosticEvent);
  }
  d.recordRebuild({ ...shadow, forkFallback: "no-checkpoint" });
  d.recordRebuild({ ...main, reason: "no-saved-session" } as unknown as RebuildDiagnosticEvent);

  assert.deepEqual(d.status().rebuilds.recent, [
    { ...main, forkFallback: "no-checkpoint" }, main, main, main, shadow,
  ]);
});

test("diagnostics rebuild snapshots are isolated from mutation of inputs and prior results", () => {
  const d = new Diagnostics("", true);
  const event = {
    routeKind: "main" as const,
    reason: "prefix-mismatch" as const,
    previousCount: 4,
    incomingCount: 5,
    checkpointAvailable: true,
    firstMismatch: {
      index: 2,
      expectedRole: "toolResult",
      actualRole: "toolResult",
      hasRewriteMarker: false,
      reason: "missing-rewrite-marker" as const,
      toolName: "grep",
    },
  };
  d.recordRebuild(event);
  event.previousCount = 6;
  event.firstMismatch.toolName = "changed-input";

  const snapshot = d.status().rebuilds;
  assert.equal(snapshot.recent[0].previousCount, 4);
  assert.equal(snapshot.recent[0].firstMismatch?.toolName, "grep");
  Reflect.set(snapshot.recent[0], "previousCount", 8);
  Reflect.set(snapshot.recent[0].firstMismatch!, "toolName", "changed-snapshot");
  Reflect.deleteProperty(snapshot.recent, "0");
  Reflect.set(snapshot.byReason, "main:prefix-mismatch", 8);

  const fresh = d.status().rebuilds;
  assert.deepEqual(fresh.byReason, { "main:prefix-mismatch": 1 });
  assert.equal(fresh.recent[0].previousCount, 4);
  assert.equal(fresh.recent[0].firstMismatch?.toolName, "grep");
});

test("diagnostics instrumentation records a rebuild synchronously and preserves the original hook", () => {
  const event = { routeKind: "shadow", reason: "rewind", previousCount: 8, incomingCount: 3 } as const;
  for (const enabled of [true, false]) {
    const d = new Diagnostics("", enabled);
    const runtime = {
      reported: [] as string[],
      recordRebuild(event: RebuildDiagnosticEvent) { this.reported.push(event.reason); },
    };
    instrumentRuntime(runtime, d);
    runtime.recordRebuild(event);
    assert.deepEqual(runtime.reported, ["rewind"]);
    assert.deepEqual(d.status().rebuilds.recent, enabled ? [event] : []);
  }
});

test("idle timeout rejects values that Node would turn into a one-millisecond timer", async () => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "omp-timeout-range-"));
  const previous = process.env.OMP_ACP_IDLE_TIMEOUT_MS;
  try {
    process.env.OMP_ACP_IDLE_TIMEOUT_MS = "2147483648";
    await assert.rejects(registerOmpAdapter({ on() {}, registerTool() {}, registerProvider() {}, registerCommand() {} }, state),
      /OMP_ACP_IDLE_TIMEOUT_MS/);
  } finally {
    if (previous === undefined) delete process.env.OMP_ACP_IDLE_TIMEOUT_MS;
    else process.env.OMP_ACP_IDLE_TIMEOUT_MS = previous;
    await fs.rm(state, { recursive: true, force: true });
  }
});
