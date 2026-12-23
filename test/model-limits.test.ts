import { test } from "node:test";
import assert from "node:assert/strict";
import { FALLBACK_MODELS, KNOWN_MODEL_LIMITS, modelLimits, projectModels } from "../extension/runtime/models.ts";
import { projectCatalog } from "../extension/model-catalog.ts";

function limitsOf(id: string, name = id) {
  const [model] = projectModels([{ modelId: id, name }]);
  assert.ok(model, `expected a projected model for ${id}`);
  return { contextWindow: model.contextWindow, maxTokens: model.maxTokens };
}

test("known non-gemini partner models resolve their catalog limits", () => {
  assert.deepEqual(limitsOf("gpt-oss-120b-medium"), { contextWindow: 131_072, maxTokens: 32_768 });
  assert.deepEqual(limitsOf("claude-opus-4-6-thinking"), { contextWindow: 250_000, maxTokens: 64_000 });
  assert.deepEqual(limitsOf("claude-sonnet-4-6"), { contextWindow: 250_000, maxTokens: 64_000 });
});

test("effort-suffixed ids resolve to their base model limits", () => {
  assert.deepEqual(limitsOf("gemini-4-argon-high"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(limitsOf("gemini-3.1-flash-image-high"), { contextWindow: 131_072, maxTokens: 32_768 });
});

test("grouped effort variants collapse to the canonical base id and its limits", () => {
  const models = projectModels(["low", "medium", "high"].map((effort) => ({
    modelId: `gemini-4-carbon-${effort}`,
    name: `Gemini 4 Carbon (${effort})`,
  })));
  assert.equal(models.length, 1);
  assert.equal(models[0]!.id, "gemini-4-carbon");
  assert.deepEqual(
    { contextWindow: models[0]!.contextWindow, maxTokens: models[0]!.maxTokens },
    { contextWindow: 1_048_576, maxTokens: 262_144 },
  );
});

test("unknown ids keep the conservative floor", () => {
  assert.deepEqual(limitsOf("future-model-x"), { contextWindow: 32_768, maxTokens: 8_192 });
  assert.deepEqual(limitsOf("gemini-3-future"), { contextWindow: 32_768, maxTokens: 8_192 });
  assert.deepEqual(modelLimits("claude-example"), { contextWindow: 32_768, maxTokens: 8_192 });
});

test("catalog and runtime agree on unknown Gemini and non-Gemini limits", () => {
  for (const id of ["gemini-3-future", "gemini-4-future", "future-model-x", "claude-example"]) {
    const [catalog] = projectCatalog([{ modelId: id, name: id, selector: true }]);
    assert.ok(catalog, id);
    assert.deepEqual(
      { contextWindow: catalog.contextWindow, maxTokens: catalog.maxTokens },
      limitsOf(id),
      id,
    );
    assert.deepEqual(limitsOf(id), { contextWindow: 32_768, maxTokens: 8_192 }, id);
  }
});

test("fallback Gemini models keep their intended 1M limits", () => {
  for (const id of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.1-pro"]) {
    const model = FALLBACK_MODELS.find(candidate => candidate.id === id);
    assert.ok(model, id);
    assert.deepEqual(
      { contextWindow: model.contextWindow, maxTokens: model.maxTokens },
      { contextWindow: 1_048_576, maxTokens: 65_536 },
      id,
    );
  }
  assert.deepEqual(modelLimits("gemini-pro-agent"), { contextWindow: 1_048_576, maxTokens: 65_536 });
});

test("fallback models pick up limits where the catalog knows them", () => {
  const flash = FALLBACK_MODELS.find((model) => model.id === "gemini-3.8-flash");
  assert.ok(flash);
  assert.deepEqual(
    { contextWindow: flash.contextWindow, maxTokens: flash.maxTokens },
    KNOWN_MODEL_LIMITS["gemini-3.8-flash"]!,
  );
});

test("alias and extended-effort ids resolve the same limits as the catalog", () => {
  assert.deepEqual(modelLimits("models/gpt-oss-120b"), { contextWindow: 131_072, maxTokens: 32_768 });
  assert.deepEqual(modelLimits("models/claude-opus-4-6"), { contextWindow: 250_000, maxTokens: 64_000 });
  assert.deepEqual(modelLimits("claude-opus-4-6-max"), { contextWindow: 250_000, maxTokens: 64_000 });
  assert.deepEqual(modelLimits("gemini-4-carbon-max"), { contextWindow: 1_048_576, maxTokens: 262_144 });
  assert.deepEqual(modelLimits("gemini-pro-orchestrator-neon"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-pro-orchestrator-g1-pro"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-4-neon"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-4-neon-high"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-helium"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-helium-xhigh"), { contextWindow: 1_048_576, maxTokens: 65_536 });
  assert.deepEqual(modelLimits("gemini-3.1-flash-image-high"), { contextWindow: 131_072, maxTokens: 32_768 });
});

test("runtime fallback models declare the 300-second prompt cache lifetime", () => {
  assert.ok(FALLBACK_MODELS.length > 0);
  for (const model of FALLBACK_MODELS) {
    assert.deepEqual(model.promptCache, { short: 300 }, model.id);
  }
});

test("projected models declare the 300-second prompt cache lifetime", () => {
  const models = projectModels([
    { modelId: "gemini-4-argon-low", name: "Gemini 4 Argon (low)" },
    { modelId: "gemini-4-argon-high", name: "Gemini 4 Argon (high)" },
    { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  ]);
  assert.ok(models.length > 0);
  for (const model of models) {
    assert.deepEqual(model.promptCache, { short: 300 }, model.id);
  }
});
