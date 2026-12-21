import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { estimateTransferTokens, loadContextSettings, resolveContextOptions, saveContextSettings, updateContextSettings } from "../extension/context-settings.ts";
import { CatalogStore } from "../extension/catalog-store.ts";
import { createAntigravityCommandHandler, type CommandControllerDeps } from "../extension/commands.ts";
import type { OmpCommandContext } from "../extension/auth-sync.ts";
import { PARTNER_FALLBACK_MODELS } from "../extension/model-catalog.ts";
import { buildPromptParts } from "../extension/runtime/prompt.ts";
import { SessionCleanup } from "../extension/session-cleanup.ts";

test("NCHC-sized client window leaves enough token budget for OMP to compact at 85%", () => {
  const model = { id: "gemini-3.8-flash", contextWindow: 1_000_000, maxTokens: 65536 };
  const settings = { defaults: { contextWindow: 524288, maxTokens: 32000, usageMode: "off" as const }, models: {} };
  const options = resolveContextOptions(model, settings);
  assert.equal(options.contextWindow, 524288); assert.equal(options.maxTokens, 32000);
  assert.equal(Math.floor(options.contextWindow * .85), 445644);
  assert.ok(options.inputTokenBudget > 445644);
  assert.equal(options.maxTransferBytes, 16777216);
});
test("per-model options and usage preference persist independently without mutating defaults", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-context-settings-"));
  try {
    const file = path.join(root, "context.json");
    let settings = loadContextSettings(file);
    settings = updateContextSettings(settings, "default", "maxTransferBytes", 33554432);
    settings = updateContextSettings(settings, "default", "usageMode", "off");
    settings = updateContextSettings(settings, "gemini-3.8-flash", "contextWindow", 524288);
    saveContextSettings(file, settings);
    assert.deepEqual(loadContextSettings(file), settings);
    assert.equal(settings.defaults.contextWindow, undefined);
    assert.equal(resolveContextOptions({ id: "other", contextWindow: 1_000_000, maxTokens: 65536 }, settings).contextWindow, 1_000_000);
    assert.throws(() => updateContextSettings(settings, "default", "maxTransferBytes", "bad"), /Invalid/);
    assert.throws(() => updateContextSettings(settings, "__proto__", "contextWindow", 8192), /Invalid/);
    assert.throws(() => updateContextSettings(settings, "", "contextWindow", 8192), /Invalid/);
    assert.throws(() => updateContextSettings(settings, "gemini", "__proto__", 8192), /Invalid/);
    assert.equal({}.contextWindow, undefined, "validation must not mutate Object.prototype");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("invalid token combinations are rejected rather than silently changing the advertised window", () => {
  assert.throws(() => resolveContextOptions({ id: "x", contextWindow: 32768, maxTokens: 8192 }, { defaults: { inputTokenBudget: 100000 }, models: {} }), /must fit/);
  assert.ok(estimateTransferTokens("中文".repeat(100)) > estimateTransferTokens("aa".repeat(100)));
});

test("setting validation rejects inherited keys and model names never mutate inherited functions", () => {
  for (const key of ["constructor", "toString", "hasOwnProperty"]) {
    assert.throws(() => updateContextSettings({ defaults: {}, models: {} }, "default", key, 12345), /Invalid/);
  }
  const method = Object.prototype.toString;
  const before = Object.getOwnPropertyDescriptor(method, "contextWindow");
  try {
    const next = updateContextSettings({ defaults: {}, models: {} }, "toString", "contextWindow", 65536);
    assert.ok(Object.hasOwn(next.models, "toString"));
    assert.deepEqual(next.models.toString, { contextWindow: 65536 });
    assert.deepEqual(Object.getOwnPropertyDescriptor(method, "contextWindow"), before);
  } finally {
    if (before) Object.defineProperty(method, "contextWindow", before);
    else Reflect.deleteProperty(method, "contextWindow");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-context-settings-"));
  try {
    const file = path.join(root, "context.json");
    const polluted = JSON.parse('{"defaults":{},"models":{"__proto__":{"contextWindow":8192}}}') as { defaults: {}; models: Record<string, { contextWindow: number }> };
    assert.throws(() => saveContextSettings(file, polluted), /Invalid model ID/);
    assert.throws(() => saveContextSettings(file, { defaults: {}, models: { "": { contextWindow: 8192 } } }), /Invalid model ID/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cold seed settings accept both bounds and apply the saved model override before the shared default", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cold-seed-settings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "context.json");
  const model = { id: "gemini-3.8-flash", contextWindow: 1_000_000, maxTokens: 65_536 };
  let settings = loadContextSettings(file);
  assert.equal(resolveContextOptions(model, settings).maxColdSeedSteps, 6);
  settings = updateContextSettings(settings, "default", "maxColdSeedSteps", 64);
  settings = updateContextSettings(settings, model.id, "maxColdSeedSteps", 0);
  saveContextSettings(file, settings);
  settings = loadContextSettings(file);
  assert.equal(resolveContextOptions(model, settings).maxColdSeedSteps, 0);
  assert.equal(resolveContextOptions({ ...model, id: "other" }, settings).maxColdSeedSteps, 64);
  for (const invalid of [-1, 65, 2.5, "1"]) {
    assert.throws(() => updateContextSettings(settings, model.id, "maxColdSeedSteps", invalid), /maxColdSeedSteps.*0\.\.64/);
  }
  assert.throws(() => resolveContextOptions(model, { defaults: { maxColdSeedSteps: 65 }, models: {} }),
    /maxColdSeedSteps.*0\.\.64/);
});

test("catalog defaults, model overrides, environment and CLI agree on the cold seed limit", async t => {
  const key = "OMP_ACP_MAX_COLD_SEED_STEPS";
  const previous = process.env[key];
  delete process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-catalog-cold-seed-"));
  const cleanup = new SessionCleanup(root, path.join(root, "acp"));
  t.after(async () => {
    await cleanup.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const models = PARTNER_FALLBACK_MODELS.slice(0, 2).map(model => ({ ...model, contextWindow: 1_000_000 }));
  const catalog = new CatalogStore(path.join(root, "models.json"), cleanup,
    async () => { throw new Error("offline context settings must not start ACP"); }, () => models);
  const settings = { defaults: { maxColdSeedSteps: 0 }, models: { [models[0]!.id]: { maxColdSeedSteps: 1 } } };
  const [overrideModel, sharedModel] = catalog.projectWithSettings(models, settings);
  const history = { messages: [
    { role: "user", content: "x".repeat(150_000) },
    { role: "user", content: "y".repeat(150_000) },
    { role: "user", content: "latest" },
  ] };
  const plan = (policy: typeof overrideModel.ompContextPolicy) =>
    buildPromptParts(history, true, undefined, { policy });
  assert.equal(plan(overrideModel!.ompContextPolicy).seedSteps?.length, 1);
  assert.throws(() => plan(sharedModel!.ompContextPolicy), { requiredSteps: 1, maxColdSeedSteps: 0 });

  let report = "";
  const deps = {
    auth: { watchOmpCredentials() {} } as CommandControllerDeps["auth"],
    catalog,
    getContextSettings: () => settings,
  };
  const command = createAntigravityCommandHandler(deps as CommandControllerDeps);
  const ctx = { ui: { notify: (text: string) => { report = text; } } } as OmpCommandContext;
  await command("context", ctx);
  assert.match(report, /Cold rebuild seed limit:\s+1 step\b/);
  assert.match(report, /Cold rebuild seed limit:\s+0 steps\b/);

  process.env[key] = "0";
  assert.throws(() => plan(overrideModel!.ompContextPolicy), { requiredSteps: 1, maxColdSeedSteps: 0 });
  assert.throws(() => buildPromptParts(history, true, undefined,
    { contextWindow: 1_000_000, policy: { maxColdSeedSteps: 1 } }), { requiredSteps: 1, maxColdSeedSteps: 0 });
  await command("context", ctx);
  assert.match(report, /Cold rebuild seed limit:\s+0 steps \(env OMP_ACP_MAX_COLD_SEED_STEPS; configured: 1 step\)/);

  process.env[key] = "1";
  assert.equal(plan(sharedModel!.ompContextPolicy).seedSteps?.length, 1);
  for (const invalid of ["-1", "65", "abc", "", "1.5"]) {
    process.env[key] = invalid;
    assert.throws(() => plan(overrideModel!.ompContextPolicy), /OMP_ACP_MAX_COLD_SEED_STEPS must be an integer between 0 and 64/);
  }
  await assert.rejects(command("context", ctx), /OMP_ACP_MAX_COLD_SEED_STEPS must be an integer between 0 and 64/);
});
