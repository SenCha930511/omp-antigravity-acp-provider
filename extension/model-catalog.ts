// Public OMP models are derived only from server-advertised IDs and choices.
import { EFFORTS, splitLegacyEffort } from "./efforts.ts";
import type { ModelPromptCache } from "@earendil-works/pi-ai";
import { KNOWN_MODEL_LIMITS, PROMPT_CACHE_TTL_SECONDS, UNKNOWN_MODEL_LIMITS, isKnownGemini1MModel } from "./runtime/models.ts";
import { modelInput } from "./runtime/media.ts";
export { EFFORTS, splitLegacyEffort, isKnownGemini1MModel };
export interface AdvertisedModel {
  modelId: string;
  name: string;
  selector?: boolean;
  thoughtLevels?: string[];
  defaultThoughtLevel?: string;
  contextWindow?: number;
  maxTokens?: number;
}
export interface PublicCatalogModel {
  id: string;
  name: string;
  api: "antigravity-acp-provider";
  provider: "antigravity-acp-provider";
  baseUrl?: string;
  reasoning: boolean;
  input: string[];
  compat?: { supportsVideoRead?: boolean };
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  thinkingLevelMap?: Partial<Record<string, string | null>>;
  thinking?: { mode: "effort"; efforts: string[]; defaultLevel?: string };
  promptCache?: ModelPromptCache;
}
const ROUTE_PREFIX = "__omp_acp_thought__:";
// The legacy "<base>-<effort>" suffix lives in efforts.ts so pricing agrees.
export function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validLimit(value: unknown, min: number, max: number): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
}

export function readModels(value: unknown): AdvertisedModel[] {
  if (!Array.isArray(value) || value.length > 2048) return [];
  return value.filter((model): model is AdvertisedModel => Boolean(model) && typeof model === "object" && validId(model.modelId) &&
    typeof model.name === "string" && model.name.length <= 512 &&
    (model.selector === undefined || typeof model.selector === "boolean") &&
    (model.thoughtLevels === undefined || (Array.isArray(model.thoughtLevels) &&
      model.thoughtLevels.length <= 64 && model.thoughtLevels.every(validId))) &&
    (model.defaultThoughtLevel === undefined || validId(model.defaultThoughtLevel)) &&
    validLimit(model.contextWindow, 4096, 16_777_216) &&
    validLimit(model.maxTokens, 1, 1_048_576));
}

export function thoughtRoute(modelId: string, effort: string): string {
  return ROUTE_PREFIX + Buffer.from(JSON.stringify({ modelId, effort })).toString("base64url");
}

export function parseThoughtRoute(value: string): { modelId: string; effort: string } | undefined {
  if (!value.startsWith(ROUTE_PREFIX)) return undefined;
  try {
    const route = JSON.parse(Buffer.from(value.slice(ROUTE_PREFIX.length), "base64url").toString());
    if (validId(route.modelId) && validId(route.effort)) return route;
  } catch { /* Fall through to the explicit protocol error. */ }
  throw new Error("Invalid local ACP thought selector route");
}

// Client-side metadata for the partner models Antigravity advertises besides
// Gemini. Partner limits come from the same CloudCode-observed table the
// runtime uses (KNOWN_MODEL_LIMITS, adapted from a community Antigravity bridge plugin;
// see THIRD_PARTY_NOTICES.md), so the catalog and the runtime can never
// disagree. An unknown ID keeps the generic floor, and CatalogStore still
// lets user context settings override these values.
export function knownModelMetadata(id: string): { contextWindow: number; maxTokens: number } | undefined {
  // Pricing normalizes the optional "models/" alias prefix too; keep the
  // known partner limits consistent with the ID the server may advertise.
  const exact = id.replace(/^models\//i, "").toLowerCase();
  const base = (splitLegacyEffort(id)?.base ?? id).replace(/^models\//i, "").toLowerCase();
  const known = KNOWN_MODEL_LIMITS[id.toLowerCase()] ?? KNOWN_MODEL_LIMITS[exact] ?? KNOWN_MODEL_LIMITS[base];
  if (known) return known;
  if (isKnownGemini1MModel(id)) return { contextWindow: 1_048_576, maxTokens: 65_536 };
  return undefined;
}

// Adapter-owned offline fallback so the partner models appear in /model before
// the first successful ACP discovery. IDs mirror the advertised catalog.
export const PARTNER_FALLBACK_MODELS: readonly PublicCatalogModel[] = [
  publicModel("claude-sonnet-5-5", "Claude Sonnet 5.5", {
    low: "claude-sonnet-5-5-low",
    medium: "claude-sonnet-5-5-medium",
    high: "claude-sonnet-5-5-high",
  }),
  publicModel("claude-opus-5-5", "Claude Opus 5.5", {
    low: "claude-opus-5-5-low",
    medium: "claude-opus-5-5-medium",
    high: "claude-opus-5-5-high",
  }),
  publicModel("gpt-oss-120b", "GPT-OSS-120b"),
];

function publicModel(
  id: string,
  name: string,
  map: Record<string, string> = {},
  current?: string,
  advertised?: { contextWindow?: number; maxTokens?: number },
  capabilities?: AdvertisedPromptCapabilities,
): PublicCatalogModel {
  const efforts = EFFORTS.filter(effort => map[effort]);
  const known = knownModelMetadata(id);
  const defaultLevel = current && (efforts as readonly string[]).includes(current) ? current
    : efforts.includes("high") ? "high" : efforts.includes("medium") ? "medium" : efforts[0];
  const input = modelInput(id, capabilities);
  return {
    id, name, api: "antigravity-acp-provider", provider: "antigravity-acp-provider", baseUrl: "",
    reasoning: efforts.length > 0, input,
    // OMP 19.8.x gates native read() video blocks on compat.supportsVideoRead
    // for non-built-in API IDs, so advertise it only when video is supported.
    ...(input.includes("video") ? { compat: { supportsVideoRead: true } } : {}),
    // Prefer ACP-reported context/output limits when discovered; fall back to
    // the known CloudCode-observed table and then the conservative floor.
    contextWindow: advertised?.contextWindow ?? known?.contextWindow ?? UNKNOWN_MODEL_LIMITS.contextWindow,
    maxTokens: advertised?.maxTokens ?? known?.maxTokens ?? UNKNOWN_MODEL_LIMITS.maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCache: { short: PROMPT_CACHE_TTL_SECONDS },
    ...(efforts.length ? {
      thinkingLevelMap: Object.fromEntries(EFFORTS.map(effort => [effort, map[effort] ?? null])),
      thinking: { mode: "effort", efforts, defaultLevel },
    } : {}),
  };
}

// What agy's initialize advertised for prompts; an offline or pre-media cache
// has none, so its models stay text + image until the next discovery.
export interface AdvertisedPromptCapabilities {
  audio?: boolean;
  embeddedContext?: boolean;
}

export function readPromptCapabilities(value: unknown): AdvertisedPromptCapabilities | undefined {
  if (!value || typeof value !== "object") return undefined;
  const audio = Reflect.get(value, "audio");
  const embeddedContext = Reflect.get(value, "embeddedContext");
  return { audio: audio === true, embeddedContext: embeddedContext === true };
}

export function projectCatalog(value: unknown, capabilities?: AdvertisedPromptCapabilities): PublicCatalogModel[] {
  const records = readModels(value);
  const groups = new Map<string, { name: string; map: Record<string, string>; count: number; contextWindow?: number; maxTokens?: number }>();
  for (const record of records) {
    if (record.selector) continue;
    const legacy = splitLegacyEffort(record.modelId);
    if (!legacy) continue;
    const group = groups.get(legacy.base) ?? { name: record.name.replace(/\s*\((?:off|minimal|low|medium|high|xhigh|max)\)\s*$/i, ""), map: {}, count: 0 };
    group.map[legacy.effort] = record.modelId;
    group.count = Object.keys(group.map).length;
    if (group.contextWindow === undefined && record.contextWindow !== undefined) group.contextWindow = record.contextWindow;
    if (group.maxTokens === undefined && record.maxTokens !== undefined) group.maxTokens = record.maxTokens;
    groups.set(legacy.base, group);
  }
  const emitted = new Set<string>();
  const models: PublicCatalogModel[] = [];
  for (const record of records) {
    if (record.selector) {
      if (emitted.has(record.modelId)) continue;
      const map = Object.fromEntries((record.thoughtLevels ?? [])
        .filter(level => (EFFORTS as readonly string[]).includes(level))
        .map(level => [level, thoughtRoute(record.modelId, level)]));
      models.push(publicModel(record.modelId, record.name || record.modelId, map, record.defaultThoughtLevel, {
        ...(record.contextWindow !== undefined ? { contextWindow: record.contextWindow } : {}),
        ...(record.maxTokens !== undefined ? { maxTokens: record.maxTokens } : {}),
      }, capabilities));
      emitted.add(record.modelId);
      continue;
    }
    const legacy = splitLegacyEffort(record.modelId);
    const group = legacy ? groups.get(legacy.base) : groups.get(record.modelId);
    const id = group && group.count > 1 && legacy ? legacy.base : record.modelId;
    if (emitted.has(id)) continue;
    const contextWindow = group?.contextWindow ?? record.contextWindow;
    const maxTokens = group?.maxTokens ?? record.maxTokens;
    models.push(publicModel(id, group?.name || record.name || id, group?.map, undefined, {
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    }, capabilities));
    emitted.add(id);
  }
  return models;
}

export function selectRuntimeModel<T extends PublicCatalogModel>(model: T, requested?: string): T {
  const map = model.thinkingLevelMap;
  if (!model.reasoning || !map) return model;
  const available = EFFORTS.filter(effort => typeof map[effort] === "string");
  const preference = requested && (EFFORTS as readonly string[]).includes(requested)
    ? requested : model.thinking?.defaultLevel ?? "medium";
  const targetIndex = (EFFORTS as readonly string[]).indexOf(preference);
  const selected = [...available].sort((a, b) =>
    Math.abs(EFFORTS.indexOf(a) - targetIndex) - Math.abs(EFFORTS.indexOf(b) - targetIndex))[0];
  const route = map[preference] ?? (selected ? map[selected] : undefined);
  if (!route) throw new Error(`No advertised ACP thinking choice for ${model.id}`);
  // Upstream 0.1.15 resolves through three effort buckets. Pin all buckets to
  // the exact selected route so off/minimal/xhigh/max are not clamped to high.
  return { ...model, thinkingLevelMap: { low: route, medium: route, high: route } };
}
