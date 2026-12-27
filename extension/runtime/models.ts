import type { AcpModelInfo } from "./acp/session-state.ts";
import type { ContextOptions } from "../context-settings.ts";
import { splitLegacyEffort } from "../efforts.ts";
import type {
	Model,
	ThinkingLevel,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";

export const PROVIDER_ID = "antigravity-acp-provider";
export const API_ID = "antigravity-acp-provider";
export const PROMPT_CACHE_TTL_SECONDS = 300;

export interface AntigravityModel extends Omit<Model<typeof API_ID>, "baseUrl" | "input" | "compat"> {
	baseUrl?: string;
	input: readonly string[];
	ompContextPolicy?: ContextOptions;
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

/** Conservative floor for IDs absent from KNOWN_MODEL_LIMITS. Unknown models
 * must not claim a large window: OMP compacts against contextWindow, so an
 * over-reported unknown model delays compaction until the server rejects it. */
export const UNKNOWN_MODEL_LIMITS: Readonly<{ contextWindow: number; maxTokens: number }> = Object.freeze({
	contextWindow: 32_768,
	maxTokens: 8_192,
});

/** Per-model context/output limits for the catalog Antigravity advertises
 * (data adapted from a community Antigravity bridge plugin, MIT). OMP compacts against
 * contextWindow, so over-reporting a small-context model delays compaction
 * until the server rejects the request. Unknown IDs keep the generic floor. */
export const KNOWN_MODEL_LIMITS: Readonly<Record<string, { contextWindow: number; maxTokens: number }>> = Object.freeze({
	"gemini-4-carbon": { contextWindow: 1_048_576, maxTokens: 262_144 },
	"gemini-4-argon": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-4-hydrogen": { contextWindow: 1_048_576, maxTokens: 262_144 },
	"gemini-4-neon": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-helium": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-pro-orchestrator": { contextWindow: 1_048_576, maxTokens: 262_144 },
	"gemini-pro-orchestrator-g1-pro": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-pro-orchestrator-argon": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-pro-orchestrator-neon": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-flash-worker-agy": { contextWindow: 1_048_576, maxTokens: 262_144 },
	"gemini-3.8-flash": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-3.8-flash-tiered": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-3.7-flash": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-3.6-flash": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-3-flash": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-3.1-pro": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-pro-agent": { contextWindow: 1_048_576, maxTokens: 65_536 },
	"gemini-3.1-flash-image": { contextWindow: 131_072, maxTokens: 32_768 },
	"gemini-3.5-flash-lite": { contextWindow: 1_048_576, maxTokens: 65_535 },
	"gemini-3.1-flash-lite": { contextWindow: 1_048_576, maxTokens: 65_535 },
	"gemini-2.5-flash": { contextWindow: 1_048_576, maxTokens: 65_535 },
	"gemini-2.5-flash-thinking": { contextWindow: 1_048_576, maxTokens: 65_535 },
	"gemini-2.5-flash-lite": { contextWindow: 1_048_576, maxTokens: 65_535 },
	"gemini-2.5-pro": { contextWindow: 1_048_576, maxTokens: 65_535 },
	"claude-opus-5-5": { contextWindow: 1_000_000, maxTokens: 128_000 },
	"claude-sonnet-5-5": { contextWindow: 1_000_000, maxTokens: 128_000 },
	"claude-opus-4-6": { contextWindow: 250_000, maxTokens: 64_000 },
	"claude-opus-4-6-thinking": { contextWindow: 250_000, maxTokens: 64_000 },
	"claude-sonnet-4-6": { contextWindow: 250_000, maxTokens: 64_000 },
	"gpt-oss-120b": { contextWindow: 131_072, maxTokens: 32_768 },
	"gpt-oss-120b-medium": { contextWindow: 131_072, maxTokens: 32_768 },
});

const GEMINI_PRO_AGENT_PATTERN = /^gemini-pro-agent(?:$|[-/])/;

export function isKnownGemini1MModel(id: string): boolean {
	const exact = id.replace(/^models\//iu, "").toLowerCase();
	const base = (splitLegacyEffort(id)?.base ?? id).replace(/^models\//iu, "").toLowerCase();
	if (!base.startsWith("gemini-")) return false;
	const known = KNOWN_MODEL_LIMITS[exact] ?? KNOWN_MODEL_LIMITS[base];
	if (known) return known.contextWindow >= 1_000_000;
	return GEMINI_PRO_AGENT_PATTERN.test(base);
}

/** Resolve limits for a possibly effort-suffixed model ID. gpt-oss-120b-medium
 * is itself a catalog ID, so the exact ID wins before stripping the suffix.
 * The same normalization the catalog uses (all effort suffixes, the models/
 * alias) keeps both consumers answering identically for one ID. */
export function modelLimits(id: string): { contextWindow: number; maxTokens: number } {
	const exact = id.replace(/^models\//iu, "").toLowerCase();
	const base = (splitLegacyEffort(id)?.base ?? id).replace(/^models\//iu, "").toLowerCase();
	const known = KNOWN_MODEL_LIMITS[id.toLowerCase()] ?? KNOWN_MODEL_LIMITS[exact] ?? KNOWN_MODEL_LIMITS[base];
	if (known) return known;
	if (GEMINI_PRO_AGENT_PATTERN.test(base)) return { contextWindow: 1_048_576, maxTokens: 65_536 };
	return UNKNOWN_MODEL_LIMITS;
}
type Effort = "low" | "medium" | "high";
type Variants = Partial<Record<Effort, string>>;

export const FALLBACK_MODELS: readonly (Model<typeof API_ID> & { provider: typeof PROVIDER_ID })[] = [
	reasoningModel("gemini-3.8-flash", "Gemini 3.8 Flash", {
		low: "gemini-3.8-flash-low",
		medium: "gemini-3.8-flash-medium",
		high: "gemini-3.8-flash-high",
	}),
	reasoningModel("gemini-3.7-flash", "Gemini 3.7 Flash", {
		low: "gemini-3.7-flash-low",
		medium: "gemini-3.7-flash-medium",
		high: "gemini-3.7-flash-high",
	}),
	reasoningModel("gemini-3.6-flash", "Gemini 3.6 Flash", {
		low: "gemini-3.6-flash-low",
		medium: "gemini-3.6-flash-medium",
		high: "gemini-3.6-flash-high",
	}),
	reasoningModel("gemini-3.1-pro", "Gemini 3.1 Pro", {
		low: "gemini-3.1-pro-low",
		high: "gemini-pro-agent",
	}),
];

/** Collapse Antigravity's effort-qualified ACP IDs into one Pi model. The
 * exact server IDs live in thinkingLevelMap, allowing Shift+Tab to select the
 * corresponding low/medium/high variant without cluttering /model. */
export function projectModels(models: readonly AcpModelInfo[]): (Model<typeof API_ID> & { provider: typeof PROVIDER_ID })[] {
	const safe = models.filter((candidate) => validModelId(candidate.modelId.trim()));
	const groups = new Map<
		string,
		{ name: string; variants: Variants; members: AcpModelInfo[] }
	>();

	for (const candidate of safe) {
		const id = candidate.modelId.trim();
		const parsed = effortFromName(candidate.name) ?? effortFromId(id);
		if (!id.startsWith("gemini-") || !parsed) continue;
		const key = parsed.baseName.toLowerCase();
		const group = groups.get(key) ?? { name: parsed.baseName, variants: {}, members: [] };
		group.variants[parsed.effort] = id;
		group.members.push(candidate);
		groups.set(key, group);
	}

	const emittedGroups = new Set<string>();
	const emittedIds = new Set<string>();
	const canonicalGroupKeys = new Map<string, string>();
	for (const [key, group] of groups) {
		if (Object.keys(group.variants).length >= 2) canonicalGroupKeys.set(canonicalId(group.name, group.variants), key);
	}
	const projected: (Model<typeof API_ID> & { provider: typeof PROVIDER_ID })[] = [];
	for (const candidate of safe) {
		const id = candidate.modelId.trim();
		if (emittedIds.has(id)) continue;
		const parsed = effortFromName(candidate.name) ?? effortFromId(id);
		const parsedKey = parsed?.baseName.toLowerCase();
		const parsedGroup = parsedKey ? groups.get(parsedKey) : undefined;
		const groupKey = parsedGroup && Object.keys(parsedGroup.variants).length >= 2
			? parsedKey
			: canonicalGroupKeys.get(id);
		const group = groupKey ? groups.get(groupKey) : undefined;
		if (groupKey && group) {
			if (emittedGroups.has(groupKey)) continue;
			emittedGroups.add(groupKey);
			const canonical = canonicalId(group.name, group.variants);
			if (emittedIds.has(canonical)) continue;
			emittedIds.add(canonical);
			for (const member of group.members) emittedIds.add(member.modelId.trim());
			projected.push(
				reasoningModel(canonical, group.name, group.variants),
			);
			continue;
		}
		emittedIds.add(id);
		// A single advertised effort is still a reasoning model (for example
		// Argon Medium during a rollout). Preserve its exact public/ACP ID and
		// expose only that tier, rather than claiming thinking is unsupported or
		// guessing additional variants which may not exist for this account.
		projected.push(id.startsWith("gemini-") && parsed
			? reasoningModel(id, candidate.name.trim() || id, { [parsed.effort]: id })
			: fixedModel(id, candidate.name.trim() || id));
	}
	return projected;
}

/** Resolve Pi's current reasoning level to the exact model ID advertised by
 * Antigravity. Unsupported programmatic levels clamp to the nearest tier. */
export function resolveAcpModelId(
	model: Pick<Model<typeof API_ID>, "id" | "reasoning" | "thinkingLevelMap">,
	reasoning: ThinkingLevel | string | undefined,
): string {
	const map = model.thinkingLevelMap;
	if (!model.reasoning || !map) return model.id;
	const preferred: Effort =
		reasoning === "minimal" || reasoning === "low"
			? "low"
			: reasoning === "high" || reasoning === "xhigh" || reasoning === "max"
				? "high"
				: "medium";
	const order: Effort[] =
		preferred === "low"
			? ["low", "medium", "high"]
			: preferred === "high"
				? ["high", "medium", "low"]
				: ["medium", "high", "low"];
	for (const effort of order) {
		const value = map[effort];
		if (typeof value === "string" && value) return value;
	}
	return model.id;
}

function reasoningModel(
	id: string,
	name: string,
	variants: Variants,
): Model<typeof API_ID> & { provider: typeof PROVIDER_ID } {
	const thinkingLevelMap: ThinkingLevelMap = {
		off: null,
		minimal: null,
		low: variants.low ?? null,
		medium: variants.medium ?? null,
		high: variants.high ?? null,
		xhigh: null,
		max: null,
	};
	return baseModel(id, name, true, thinkingLevelMap);
}

function fixedModel(id: string, name: string): Model<typeof API_ID> & { provider: typeof PROVIDER_ID } {
	return baseModel(id, name, false);
}

function baseModel(
	id: string,
	name: string,
	reasoning: boolean,
	thinkingLevelMap?: ThinkingLevelMap,
): Model<typeof API_ID> & { provider: typeof PROVIDER_ID } {
	return {
		id,
		name,
		api: API_ID,
		provider: PROVIDER_ID,
		baseUrl: "",
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		input: ["text", "image"],
		cost: ZERO_COST,
		promptCache: { short: PROMPT_CACHE_TTL_SECONDS },
		...modelLimits(id),
	};
}

function effortFromName(name: string): { baseName: string; effort: Effort } | undefined {
	const match = name.trim().match(/^(.+?)\s*\((low|medium|high)\)$/iu);
	if (!match?.[1] || !match[2]) return undefined;
	return { baseName: match[1].trim(), effort: match[2].toLowerCase() as Effort };
}

function effortFromId(id: string): { baseName: string; effort: Effort } | undefined {
	const match = id.match(/^(.+)-(low|medium|high)$/u);
	if (!match?.[1] || !match[2]) return undefined;
	return {
		baseName: titleFromId(match[1]),
		effort: match[2] as Effort,
	};
}

function canonicalId(name: string, variants: Variants): string {
	const bases = Object.values(variants)
		.filter((value): value is string => typeof value === "string")
		.map((value) => value.replace(/-(?:low|medium|high)$/u, ""));
	if (bases.length > 0 && bases.every((value) => value === bases[0])) return bases[0]!;
	return name
		.toLowerCase()
		.replace(/[^a-z0-9.]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

function titleFromId(id: string): string {
	return id
		.split("-")
		.map((part) => (part === "gemini" ? "Gemini" : part.charAt(0).toUpperCase() + part.slice(1)))
		.join(" ");
}

function validModelId(id: string): boolean {
	return id.length > 0 && id.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(id);
}
