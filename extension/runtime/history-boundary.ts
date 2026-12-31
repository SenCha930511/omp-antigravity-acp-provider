import { createHash } from "node:crypto";
import { types } from "node:util";
import type { PromptResponse } from "@agentclientprotocol/sdk/unstable";
import type { Context, JsonObject } from "@earendil-works/pi-ai";
import type { SavedBranchCheckpoint, SavedBranchHistory, SavedForkBase, SavedSessionRecord } from "../session-store.ts";
import { isCanonicalForkMessageId } from "../tool-routing.ts";
import { AntigravityAcpError } from "./acp/errors.ts";
import { createHistoryFingerprintMemo } from "./binding.ts";
import { matchesImageHistoryCheckpoint, type ImageHistoryCheckpoint } from "./image-history.ts";
import {
	isAssistantRewriteMatch, isHistorySystemMessage, isToolResultRewriteMatch, matchPrunedHistoryCheckpoint,
	MAX_ASSISTANT_THINKING_BLOCKS, MAX_ASSISTANT_TOOL_CALLS, type AssistantRewriteCandidate, type PrefixMismatchInfo,
	type PrunedHistoryCheckpoint, type PrunedHistoryMessage,
} from "./pruned-history.ts";
import type { OmpModelPromptEvidence } from "./runtime.ts";
import { isJsonObject } from "./stream/json.ts";
import type { OmpAssistantMessage } from "./stream/pi-events.ts";

type Message = Context["messages"][number];
type FingerprintMemo = (value: unknown, compute: () => string) => string;

export const ompMessageFingerprintMemo = createHistoryFingerprintMemo();

type HistoryBlock =
	| { type: "text"; text: string; textSignature?: string }
	| { type: "thinking"; thinking: string; thinkingSignature?: string; itemId?: string;
		summary?: boolean; narration?: boolean; redacted?: boolean }
	| { type: "toolCall"; id: string; name: string; arguments: JsonObject; thoughtSignature?: string;
		namespace?: string; customWireName?: string; rawBlock?: string; argumentsError?: string; providerMetadata?: JsonObject }
	| { type: "image"; data: string; mimeType: string; detail?: string }
	| { type: "audio"; data: string; mimeType: string; durationSec?: number; providerFile?: JsonObject; url?: string }
	| { type: "video"; data?: string; mimeType: string; sourcePath?: string; videoId?: string;
		preview?: { type: "image"; data: string; mimeType: string }; metadata?: JsonObject;
		durationSec?: number; width?: number; height?: number;
		fps?: number; hasAudio?: boolean; startOffsetSec?: number; endOffsetSec?: number; providerFile?: JsonObject; url?: string };

const string = (v: unknown) => typeof v === "string";
const optionalString = (v: unknown) => v === undefined || string(v);
const optionalBoolean = (v: unknown) => v === undefined || typeof v === "boolean";
const optionalNumber = (v: unknown) => v === undefined || (typeof v === "number" && Number.isFinite(v));
const optionalJsonObject = (v: unknown) => v === undefined || isJsonObject(v);
const optionalPreviewImage = (v: unknown) => {
	if (v === undefined) return true;
	if (!v || typeof v !== "object" || types.isProxy(v)) return false;
	const proto = Object.getPrototypeOf(v);
	if (proto !== Object.prototype && proto !== null) return false;
	const t = Object.getOwnPropertyDescriptor(v, "type");
	const d = Object.getOwnPropertyDescriptor(v, "data");
	const m = Object.getOwnPropertyDescriptor(v, "mimeType");
	return Boolean(t?.enumerable && d?.enumerable && m?.enumerable && "value" in t && "value" in d && "value" in m
		&& t.value === "image" && string(d.value) && string(m.value));
};
const optionalMetadataObject = (v: unknown) => {
	if (v === undefined) return true;
	if (!v || typeof v !== "object" || types.isProxy(v) || Array.isArray(v)) return false;
	const proto = Object.getPrototypeOf(v);
	if (proto !== Object.prototype && proto !== null) return false;
	const defined: Record<string, unknown> = {};
	for (const key of Reflect.ownKeys(v)) {
		if (typeof key !== "string") return false;
		const desc = Object.getOwnPropertyDescriptor(v, key);
		if (!desc?.enumerable || !("value" in desc)) return false;
		if (desc.value !== undefined) defined[key] = desc.value;
	}
	return isJsonObject(defined);
};

// Only direct blocks use this vocabulary. Tool payloads are opaque JSON, not
// another layer of content (even if they contain objects that look like blocks).
const fields = {
	text: { text: string, textSignature: optionalString },
	thinking: { thinking: string, thinkingSignature: optionalString, itemId: optionalString,
		summary: optionalBoolean, narration: optionalBoolean, redacted: optionalBoolean },
	toolCall: { id: string, name: string, arguments: isJsonObject, thoughtSignature: optionalString,
		namespace: optionalString, customWireName: optionalString, rawBlock: optionalString, argumentsError: optionalString,
		providerMetadata: optionalJsonObject },
	image: { data: string, mimeType: string, detail: optionalString },
	audio: { data: string, mimeType: string, durationSec: optionalNumber, providerFile: optionalJsonObject, url: optionalString },
	video: { data: optionalString, mimeType: string, sourcePath: optionalString, videoId: optionalString,
		preview: optionalPreviewImage, metadata: optionalMetadataObject,
		durationSec: optionalNumber, width: optionalNumber, height: optionalNumber,
		fps: optionalNumber, hasAudio: optionalBoolean, startOffsetSec: optionalNumber, endOffsetSec: optionalNumber,
		providerFile: optionalJsonObject, url: optionalString },
} satisfies { [B in HistoryBlock as B["type"]]: Record<Exclude<keyof B, "type">, (value: unknown) => boolean> };

// Per-request mirrors (`url`, `providerFile`) never reach agy, so drop them
// during projection to keep warm-session fingerprints stable across turns.
const VOLATILE_MEDIA_KEYS = new Set(["url", "providerFile"]);

type Inspection = "validate" | "project";

function historyBlock(block: unknown, mode: Inspection): HistoryBlock | undefined {
	if (!block || typeof block !== "object" || types.isProxy(block)) return;
	const prototype = Object.getPrototypeOf(block);
	if (prototype !== Object.prototype && prototype !== null) return;
	const tag = Object.getOwnPropertyDescriptor(block, "type");
	const type = tag?.value;
	if (!tag?.enumerable || typeof type !== "string" || !Object.hasOwn(fields, type)) return;
	const shape: Record<string, (value: unknown) => boolean> = fields[type as HistoryBlock["type"]];
	const isMedia = type === "audio" || type === "video";
	let count = 1;
	let hasVolatile = false;
	for (const key in shape) {
		const field = Object.getOwnPropertyDescriptor(block, key);
		if (field && (!field.enumerable || !("value" in field))) return;
		if (!shape[key]!(field?.value)) return;
		if (field?.value !== undefined) {
			count++;
			if (isMedia && VOLATILE_MEDIA_KEYS.has(key)) hasVolatile = true;
		}
	}
	// Video blocks must carry either inline bytes or a source path reference.
	if (type === "video") {
		const data = Object.getOwnPropertyDescriptor(block, "data")?.value;
		const sourcePath = Object.getOwnPropertyDescriptor(block, "sourcePath")?.value;
		if (!string(data) && !string(sourcePath)) return;
	}
	if (mode === "validate" || (!hasVolatile && Reflect.ownKeys(block).length === count)) return block as HistoryBlock;
	const selected: Record<string, unknown> = { type };
	for (const key in shape) {
		if (isMedia && VOLATILE_MEDIA_KEYS.has(key)) continue;
		const value = Object.getOwnPropertyDescriptor(block, key)?.value;
		if (value === undefined) continue;
		if (type === "video" && key === "preview" && value && typeof value === "object") {
			selected[key] = {
				type: "image",
				data: Object.getOwnPropertyDescriptor(value, "data")?.value,
				mimeType: Object.getOwnPropertyDescriptor(value, "mimeType")?.value,
			};
		} else if (type === "video" && key === "metadata" && value && typeof value === "object") {
			const cleaned: Record<string, unknown> = {};
			for (const mk of Reflect.ownKeys(value)) {
				if (typeof mk !== "string") continue;
				const mv = Object.getOwnPropertyDescriptor(value, mk)?.value;
				if (mv !== undefined) cleaned[mk] = mv;
			}
			selected[key] = cleaned;
		} else {
			selected[key] = value;
		}
	}
	return selected as HistoryBlock;
}

// A numeric result is the offending block index. Keep it for admission errors,
// never as a digest or a comparable sentinel.
function inspectBlocks(content: unknown, mode: Inspection): readonly HistoryBlock[] | number {
	if (types.isProxy(content) || !Array.isArray(content) || Object.getPrototypeOf(content) !== Array.prototype) return 0;
	// Plain arrays have only index properties before length. Check holes at
	// their actual position below, without invoking custom methods or getters.
	if (Reflect.ownKeys(content).at(-1) !== "length") return 0;
	let projected: HistoryBlock[] | undefined;
	for (let i = 0; i < content.length; i++) {
		const slot = Object.getOwnPropertyDescriptor(content, i);
		const block = slot?.enumerable && historyBlock(slot.value, mode);
		if (!block) return i;
		if (block !== slot.value) projected ??= content.slice(0, i);
		projected?.push(block);
	}
	return projected ?? content;
}

export function normalizeHistoryContent(content: unknown): readonly HistoryBlock[] | undefined {
	if (typeof content === "string") return [{ type: "text", text: content }];
	const result = inspectBlocks(content, "project");
	return typeof result === "number" ? undefined : result;
}

export function historyInputError(messages: Context["messages"]): AntigravityAcpError | undefined {
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "system") continue;
		const content = Object.getOwnPropertyDescriptor(message, "content")?.value;
		if (typeof content === "string") continue;
		const result = inspectBlocks(content, "validate");
		if (typeof result === "number") {
			return new AntigravityAcpError("invalid_input", `Unsupported or invalid history at message ${i + 1}, block ${result + 1}`);
		}
	}
}

export function messagesFingerprint(messages: Context["messages"], systemMemo?: FingerprintMemo): string {
	const fingerprints = messages.map(message => messageFingerprint(message, systemMemo));
	return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

export function messageFingerprint(message: Message, systemMemo?: FingerprintMemo): string {
	let value: unknown;
	if (message.role === "system") {
		value = {
			role: message.role,
			content: message.content,
			sections: message.sections,
			toolsAdded: message.toolsAdded,
			toolsRemoved: message.toolsRemoved,
		};
	} else {
		const content = normalizeHistoryContent(message.content);
		if (!content) throw new AntigravityAcpError("invalid_input", "Invalid history content");
		const { role } = message;
		if (role === "assistant") value = { role, provider: message.provider, model: message.model, content };
		else if (role === "toolResult") value = { role, toolCallId: message.toolCallId, toolName: message.toolName, content, isError: message.isError };
		else value = { role, content };
	}
	const compute = () => createHash("sha256").update(canonicalJson(value)).digest("hex");
	return message.role === "system" && systemMemo ? systemMemo(value, compute) : ompMessageFingerprintMemo(message, value, compute);
}

export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function taggedDigest(tag: string, value: unknown): string {
	return createHash("sha256").update(tag).update(canonicalJson(value)).digest("hex");
}

export function assistantRewriteProof(message: PrunedHistoryMessage): AssistantRewriteCandidate | undefined {
	if (message.role !== "assistant") return undefined;
	const blocks = normalizeHistoryContent(message.content);
	if (!blocks) return undefined;
	const visible: unknown[] = [];
	const thinking: { position: number; digest: string }[] = [];
	const calls: { digest: string; shell: string; collapsed?: boolean }[] = [];
	for (const [position, block] of blocks.entries()) {
		if (block.type === "thinking") {
			if (thinking.length >= MAX_ASSISTANT_THINKING_BLOCKS) return undefined;
			thinking.push({ position, digest: taggedDigest("assistant-rewrite-thinking\n", block) });
			continue;
		}
		if (block.type === "toolCall") {
			if (calls.length >= MAX_ASSISTANT_TOOL_CALLS) return undefined;
			const collapsed = Reflect.ownKeys(block.arguments).length === 0
				&& block.rawBlock === undefined && block.thoughtSignature === undefined;
			calls.push({
				digest: taggedDigest("assistant-rewrite-call-digest\n", block),
				shell: taggedDigest("assistant-rewrite-call-shell\n", {
					type: block.type, id: block.id, name: block.name, namespace: block.namespace,
					customWireName: block.customWireName, argumentsError: block.argumentsError,
					providerMetadata: block.providerMetadata,
				}),
				...(collapsed ? { collapsed: true } : {}),
			});
			visible.push({ type: "toolCall", id: block.id, name: block.name });
			continue;
		}
		visible.push(block);
	}
	return {
		shape: taggedDigest("assistant-rewrite-shape\n", {
			role: "assistant", provider: message.provider, model: message.model, content: visible,
		}),
		calls,
		thinking,
	};
}

function substantive(block: HistoryBlock): boolean {
	return block.type === "toolCall" || block.type === "text" && /\S/u.test(block.text);
}

function visibleDigest(blocks: readonly HistoryBlock[]): string {
	const visible = blocks.filter(b => b.type !== "thinking" &&
		!(b.type === "text" && b.text === "" && b.textSignature === undefined));
	return createHash("sha256").update("assistant-visible\n").update(canonicalJson(visible)).digest("hex");
}

export function visibleAssistantFingerprint(content: unknown): string | undefined {
	const blocks = normalizeHistoryContent(content);
	return blocks?.some(substantive) ? visibleDigest(blocks) : undefined;
}

// All candidates at a depth compare the same incoming answer. Only compute a
// visible digest if exact matching failed and the host supplied no thinking.
export function assistantMatcher(message: Message, fingerprint = messageFingerprint) {
	const blocks = message.role === "assistant" && normalizeHistoryContent(message.content);
	if (!blocks || !blocks.some(substantive)) return;
	const full = fingerprint(message);
	const exactOnly = blocks.some(block => block.type === "thinking");
	let visible: string | undefined;
	return (expected: string, compatible?: string) => full === expected ||
		(!exactOnly && compatible !== undefined && compatible === (visible ??= visibleDigest(blocks)));
}

// OMP's per-provider image budget floor (session/provider-image-budget.ts).
export const OMP_PROVIDER_IMAGE_BUDGET = 5;

export function contextImageCount(messages: Context["messages"]): number {
	try {
		let count = 0;
		for (const message of messages) {
			if (message.role === "assistant" || !Array.isArray(message.content)) continue;
			for (const block of message.content) {
				if (block !== null && typeof block === "object" && Reflect.get(block, "type") === "image") count++;
			}
		}
		return count;
	} catch {
		// Exotic shapes cannot prove a safe eviction.
		return Number.POSITIVE_INFINITY;
	}
}

export interface HistoryBoundary extends SavedForkBase {
	readonly instructionsFingerprint?: string;
	readonly boundaryId?: string;
	readonly pruned?: PrunedHistoryCheckpoint;
	readonly images?: ImageHistoryCheckpoint;
}

export interface TurnAnchor extends HistoryBoundary {
	readonly messageId: string;
}

export type BoundaryAssistant = OmpAssistantMessage & { readonly ompAcpBoundaryId?: string };

export function readBoundaryId(message: Message): string | undefined {
	if (message.role !== "assistant") return undefined;
	const id = Object.getOwnPropertyDescriptor(message, "ompAcpBoundaryId")?.value;
	return typeof id === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(id) ? id : undefined;
}

export function mintTurnAnchor(
	boundary: HistoryBoundary, evidence: OmpModelPromptEvidence, stopReason: PromptResponse["stopReason"], settled: boolean,
): TurnAnchor | undefined {
	if (!settled || stopReason !== "end_turn" || evidence.anchorInvalidated || evidence.sawMutedOrHiddenActivity ||
		evidence.finalOutput !== "identified" || !isCanonicalForkMessageId(evidence.messageId)) return undefined;
	return { ...boundary, messageId: evidence.messageId };
}

export interface HistoryMatch {
	readonly acpSessionId: string;
	readonly generation: number;
	readonly boundary: HistoryBoundary;
	readonly messageId?: string;
	readonly kind: "head" | "anchor";
	readonly unseenStart: number;
	readonly matchedBy: "exact" | "system-delta" | "rewrite";
}

type Identity = "confirmed" | "conflict" | "unknown";
interface Candidate {
	readonly checkpoint: SavedBranchCheckpoint;
	readonly history: SavedBranchHistory;
	readonly boundary: HistoryBoundary;
	readonly messageId?: string;
}

function candidatesAtDepth(record: SavedSessionRecord, retainedEnd: number): Map<number, Candidate[]> {
	const byDepth = new Map<number, Candidate[]>();
	const directory = record.ompDirectory;
	if (!directory) return byDepth;
	function collect(checkpoint: SavedBranchCheckpoint, history: SavedBranchHistory) {
		function add(boundary: HistoryBoundary, messageId?: string) {
			const n = boundary.messageCount;
			if (n <= 0 || n >= retainedEnd) return;
			const candidate = { checkpoint, history, boundary, messageId };
			const layer = byDepth.get(n);
			if (layer) layer.push(candidate); else byDepth.set(n, [candidate]);
		}
		for (const anchor of history.anchors) {
			if (isCanonicalForkMessageId(anchor.messageId)) add(anchor, anchor.messageId);
		}
		// An earlier head cannot be resumed, but can still prove that the same
		// visible answer at a forkable position has more than one origin.
		if (checkpoint.messageCount >= retainedEnd || checkpoint.ompCancelledCheckpoint || checkpoint.ompInFlight ||
			checkpoint.ompExpectedAssistantHasOutput === false || !checkpoint.expectedAssistantFingerprint ||
			!checkpoint.ompExpectedAssistantNormalized || !checkpoint.ompConversationFingerprint) return;
		add({
			messageCount: checkpoint.messageCount, acpModelId: checkpoint.acpModelId,
			historyFingerprint: checkpoint.historyFingerprint, conversationFingerprint: checkpoint.ompConversationFingerprint,
			expectedAssistantFingerprint: checkpoint.expectedAssistantFingerprint,
			expectedAssistantNormalized: checkpoint.ompExpectedAssistantNormalized,
			instructionsFingerprint: checkpoint.ompInstructionsFingerprint, boundaryId: history.boundaryId,
			pruned: history.pruned, images: history.images,
		});
	}
	collect(record, directory.active);
	for (const branch of directory.parked) collect(branch, branch.history);
	return byDepth;
}

// Decoded snapshots can have different wrappers around the same versioned
// slots. Never share a rewrite verdict if even one of those slots changed.
function sameProof(a?: { readonly records: readonly unknown[] }, b?: { readonly records: readonly unknown[] }): boolean {
	return a === b || !!a && !!b && a.records.length === b.records.length &&
		a.records.every((record, index) => record === b.records[index]);
}

export function matchHistoryRewrite(
	pruned: PrunedHistoryCheckpoint | undefined, images: ImageHistoryCheckpoint | undefined,
	prefix: Context["messages"], fingerprint: (message: Message) => string, imageCount: () => number,
): { matched: boolean; firstMismatch?: PrefixMismatchInfo } {
	const proof = pruned?.hasToolResults || pruned?.hasAssistantRewrites
		? matchPrunedHistoryCheckpoint(pruned, prefix, fingerprint, {
			allowSystemDelta: true, assistantProof: assistantRewriteProof,
		}) : undefined;
	if (proof?.kind === "matched") return { matched: true };
	const firstMismatch = proof?.kind === "mismatch" ? proof.firstMismatch : undefined;
	if (!images || firstMismatch?.reason === "exotic") return { matched: false, firstMismatch };
	const count = imageCount();
	const matched = Number.isSafeInteger(count) && matchesImageHistoryCheckpoint(images, prefix, fingerprint, {
		requireMarker: count > OMP_PROVIDER_IMAGE_BUDGET,
		acceptUnchanged: true,
		allowRebased(index, message) {
			const record = pruned?.records.length === prefix.length && pruned.records[index];
			return !!record && (record.role === "system" && isHistorySystemMessage(message)
				|| isToolResultRewriteMatch(record, message)
				|| isAssistantRewriteMatch(record, message, assistantRewriteProof));
		},
	});
	return matched ? { matched } : { matched, firstMismatch };
}

interface VerifiedPosition {
	readonly candidate: Candidate;
	readonly matchedBy: HistoryMatch["matchedBy"];
	readonly confirmed: boolean;
	readonly compatible: boolean;
}

function appendUnambiguous(
	positions: VerifiedPosition[], retainedEnd: number, matches: HistoryMatch[],
): void {
	const confirmed = positions.some(position => position.confirmed);
	const start = matches.length;
	let source: string | undefined;
	for (const { candidate, matchedBy, compatible, confirmed: explicit } of positions) {
		if (confirmed && !explicit) continue;
		const { boundary, checkpoint, history, messageId } = candidate;
		// Resolve identity *before* excluding unusable sources. A temporarily
		// unavailable twin must not make another answer appear unique.
		const key = boundary.boundaryId ?? `session:${checkpoint.acpSessionId}`;
		if (source !== undefined && source !== key) {
			matches.length = start;
			return;
		}
		source = key;
		const unseenStart = boundary.messageCount + 1;
		if (history.unavailable || !compatible || (!messageId && unseenStart !== retainedEnd)) continue;
		// Runtime verifies pending deliveries on the chosen branch before adoption.
		matches.push({
			kind: messageId ? "anchor" : "head", acpSessionId: checkpoint.acpSessionId,
			generation: history.generation, boundary, ...(messageId ? { messageId } : {}), unseenStart, matchedBy,
		});
	}
}

export function matchHistory(
	record: SavedSessionRecord, context: Context, retainedEnd: number, instructionsFingerprint: string,
	identity?: (boundary: HistoryBoundary) => Identity,
): readonly HistoryMatch[] {
	const { messages } = context;
	if (!Number.isSafeInteger(retainedEnd) || retainedEnd > messages.length || retainedEnd < 2) return [];
	const byDepth = candidatesAtDepth(record, retainedEnd);
	if (!byDepth.size) return [];
	const matches: HistoryMatch[] = [];
	const conflicts = new Set<string>();
	const full = createHash("sha256");
	let conversation: typeof full | undefined;
	let nonSystem = 0;
	let imageCount: number | undefined;
	const countImages = () => imageCount ??= contextImageCount(messages);
	const digests = new Map<Message, string>();
	function fingerprint(message: Message): string {
		let digest = digests.get(message);
		if (digest === undefined) digests.set(message, digest = messageFingerprint(message));
		return digest;
	}

	// Hash each message once. Before the first system slot the two prefix
	// hashes coincide, so no second digest is needed on the common path.
	const deepest = Math.max(...byDepth.keys());
	for (let n = 1; n <= deepest; n++) {
		const input = messages[n - 1]!;
		const digest = fingerprint(input);
		if (input.role === "system") conversation ??= full.copy();
		else {
			if (conversation) {
				if (nonSystem) conversation.update("\n");
				conversation.update(digest);
			}
			nonSystem++;
		}
		if (n > 1) full.update("\n");
		full.update(digest);
		const layer = byDepth.get(n);
		if (!layer) continue;
		const answer = messages[n]!;
		if (answer.role !== "assistant") continue;
		const matchesAnswer = assistantMatcher(answer, fingerprint);
		if (!matchesAnswer) continue;
		const marker = readBoundaryId(answer);
		const historyDigest = full.copy().digest("hex");
		let conversationDigest: string | undefined;
		let prefix: Context["messages"] | undefined;
		const positions: VerifiedPosition[] = [];
		let rewrite: { boundary: HistoryBoundary; matched: boolean } | undefined;
		for (const candidate of layer) {
			const { checkpoint, boundary } = candidate;
			if (conflicts.has(checkpoint.acpSessionId)) continue;
			if (!matchesAnswer(boundary.expectedAssistantFingerprint, boundary.expectedAssistantNormalized)) continue;
			const compatible = boundary.instructionsFingerprint === instructionsFingerprint || checkpoint.ompCheckpointVersion === 2;
			let matchedBy: HistoryMatch["matchedBy"];
			if (boundary.historyFingerprint === historyDigest) matchedBy = "exact";
			else if (!compatible) continue;
			else if (conversation && boundary.conversationFingerprint === (conversationDigest ??= conversation.copy().digest("hex"))) {
				matchedBy = "system-delta";
			} else {
				if (!boundary.pruned?.hasToolResults && !boundary.pruned?.hasAssistantRewrites && !boundary.images) continue;
				if (!rewrite || !sameProof(boundary.pruned, rewrite.boundary.pruned) || !sameProof(boundary.images, rewrite.boundary.images)) {
					prefix ??= messages.slice(0, n);
					const { matched } = matchHistoryRewrite(boundary.pruned, boundary.images, prefix, fingerprint, countImages);
					rewrite = { boundary, matched };
				}
				if (!rewrite.matched) continue;
				matchedBy = "rewrite";
			}

			const host = identity?.(boundary);
			if (host === "conflict" || marker && marker !== boundary.boundaryId) {
				// Markers are intentionally absent from the prefix hash. A deeper
				// position on this trajectory still contains the conflicting answer.
				conflicts.add(checkpoint.acpSessionId);
				continue;
			}
			positions.push({
				candidate, matchedBy, confirmed: !!marker || host === "confirmed",
				compatible: compatible || boundary.instructionsFingerprint === undefined,
			});
		}
		appendUnambiguous(positions, retainedEnd, matches);
	}
	return matches.reverse();
}

type ForkMatch = HistoryMatch & { readonly messageId: string };

export type RecoveryPlan =
	| { readonly kind: "continue" | "resume"; readonly match: HistoryMatch }
	| { readonly kind: "fork"; readonly match: ForkMatch }
	| { readonly kind: "cold" };

function isForkMatch(match: HistoryMatch): match is ForkMatch {
	return match.kind === "anchor" && isCanonicalForkMessageId(match.messageId);
}

export function planRecovery(
	matches: readonly HistoryMatch[], retainedEnd: number, loadedSessionId: string | undefined,
	canAttach: boolean,
): RecoveryPlan {
	let resume: HistoryMatch | undefined;
	let fork: ForkMatch | undefined;
	for (const match of matches) {
		if (match.unseenStart > retainedEnd) continue;
		const loaded = match.acpSessionId === loadedSessionId;
		if (!loaded && !canAttach) continue;
		if (match.kind === "head") {
			if (match.unseenStart !== retainedEnd) continue;
			if (loaded) return { kind: "continue", match };
			resume ??= match;
		} else if (isForkMatch(match) &&
			(!fork || match.unseenStart > fork.unseenStart || match.unseenStart === fork.unseenStart && loaded)) {
			fork = match;
		}
	}
	if (resume) return { kind: "resume", match: resume };
	if (fork) return { kind: "fork", match: fork };
	return { kind: "cold" };
}
