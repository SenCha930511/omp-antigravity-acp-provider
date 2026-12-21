import { createHash } from "node:crypto";
import type { PromptResponse } from "@agentclientprotocol/sdk/unstable";
import type { Context, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { SavedBranchCheckpoint, SavedBranchHistory, SavedForkBase, SavedSessionRecord } from "../session-store.ts";
import { isCanonicalForkMessageId } from "../tool-routing.ts";
import { createHistoryFingerprintMemo } from "./binding.ts";
import { matchesImageHistoryCheckpoint, type ImageHistoryCheckpoint } from "./image-history.ts";
import {
	isHistorySystemMessage, isPrunedToolResultMatch, matchPrunedHistoryCheckpoint, type PrefixMismatchInfo, type PrunedHistoryCheckpoint,
} from "./pruned-history.ts";
import type { OmpModelPromptEvidence } from "./runtime.ts";
import { isJsonObject } from "./stream/json.ts";
import type { OmpAssistantMessage } from "./stream/pi-events.ts";

type Message = Context["messages"][number];
type FingerprintMemo = (value: unknown, compute: () => string) => string;

export const ompMessageFingerprintMemo = createHistoryFingerprintMemo();

export function messagesFingerprint(messages: Context["messages"], systemMemo?: FingerprintMemo): string {
	const fingerprints = messages.map(message => messageFingerprint(message, systemMemo));
	return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

export function messageFingerprint(message: Message, systemMemo?: FingerprintMemo): string {
	let value: unknown;
	if (message.role === "user") {
		value = { role: message.role, content: message.content };
	} else if (message.role === "assistant") {
		value = {
			role: message.role,
			provider: message.provider,
			model: message.model,
			content: message.content,
		};
	} else if (message.role === "system") {
		value = {
			role: message.role,
			content: message.content,
			sections: message.sections,
			toolsAdded: message.toolsAdded,
			toolsRemoved: message.toolsRemoved,
		};
	} else {
		value = {
			role: message.role,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: message.content,
			isError: message.isError,
		};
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

export function normalizeBoundaryContentBlock(block: unknown): Array<TextContent | ToolCall> {
	if (typeof block !== "object" || block === null) return [];
	const type = Reflect.get(block, "type");
	if (type === "text") {
		const text = Reflect.get(block, "text");
		return typeof text === "string" && text.length > 0 ? [{ type: "text", text }] : [];
	}
	if (type === "toolCall") {
		const id = Reflect.get(block, "id"), name = Reflect.get(block, "name"), args = Reflect.get(block, "arguments");
		if (typeof id !== "string" || typeof name !== "string" || !isJsonObject(args)) return [];
		return [{ type: "toolCall", id, name, arguments: args }];
	}
	return [];
}

export function normalizeAssistantForBoundary(message: Message): Message {
	if (message.role !== "assistant") return message;
	const raw: unknown = message.content;
	const blocks = typeof raw === "string" ? [{ type: "text", text: raw }] : Array.isArray(raw) ? raw : [];
	const filtered = blocks.flatMap(normalizeBoundaryContentBlock);
	return {
		...message, provider: "antigravity-acp-provider", model: "",
		content: filtered.length ? filtered : [{ type: "text", text: "" }],
	};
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

// A host may drop Thinking or change provider/model metadata. If it still
// supplies a thought, only the full fingerprint can verify that thought.
function answerComparison(content: unknown): "exact-only" | "normalizable" | undefined {
	if (typeof content === "string") return /\S/u.test(content) ? "normalizable" : undefined;
	if (!Array.isArray(content)) return undefined;
	let substantive = false;
	let thinking = false;
	for (const block of content) {
		if (block?.type === "thinking") thinking = true;
		else if (block?.type === "text" && typeof block.text === "string") substantive ||= /\S/u.test(block.text);
		else if (block?.type === "toolCall" && normalizeBoundaryContentBlock(block).length) substantive = true;
		else return undefined;
	}
	if (!substantive) return undefined;
	return thinking ? "exact-only" : "normalizable";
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
	const proof = pruned?.hasToolResults
		? matchPrunedHistoryCheckpoint(pruned, prefix, fingerprint, { allowSystemDelta: true }) : undefined;
	if (proof?.kind === "matched") return { matched: true };
	const firstMismatch = proof?.kind === "mismatch" ? proof.firstMismatch : undefined;
	if (!images || firstMismatch?.reason === "exotic") return { matched: false, firstMismatch };
	const count = imageCount();
	const matched = Number.isSafeInteger(count) && matchesImageHistoryCheckpoint(images, prefix, fingerprint, {
		requireMarker: count > OMP_PROVIDER_IMAGE_BUDGET,
		acceptUnchanged: true,
		allowRebased(index, message) {
			const record = pruned?.records.length === prefix.length && pruned.records[index];
			return !!record && (record.role === "system" && isHistorySystemMessage(message) || isPrunedToolResultMatch(record, message));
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
		const comparison = answerComparison(answer.content);
		if (!comparison) continue;
		const answerDigest = fingerprint(answer);
		const marker = readBoundaryId(answer);
		const historyDigest = full.copy().digest("hex");
		let conversationDigest: string | undefined;
		let normalized: string | undefined;
		let prefix: Context["messages"] | undefined;
		const positions: VerifiedPosition[] = [];
		let rewrite: { boundary: HistoryBoundary; matched: boolean } | undefined;
		for (const candidate of layer) {
			const { checkpoint, boundary } = candidate;
			if (conflicts.has(checkpoint.acpSessionId)) continue;
			if (boundary.expectedAssistantFingerprint !== answerDigest) {
				if (comparison === "exact-only") continue;
				normalized ??= messageFingerprint(normalizeAssistantForBoundary(answer));
				if (boundary.expectedAssistantNormalized !== normalized) continue;
			}
			const compatible = boundary.instructionsFingerprint === instructionsFingerprint || checkpoint.ompCheckpointVersion === 2;
			let matchedBy: HistoryMatch["matchedBy"];
			if (boundary.historyFingerprint === historyDigest) matchedBy = "exact";
			else if (!compatible) continue;
			else if (conversation && boundary.conversationFingerprint === (conversationDigest ??= conversation.copy().digest("hex"))) {
				matchedBy = "system-delta";
			} else {
				if (!boundary.pruned?.hasToolResults && !boundary.images) continue;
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
	canResume: boolean, canFork: boolean,
): RecoveryPlan {
	let resume: HistoryMatch | undefined;
	let fork: ForkMatch | undefined;
	for (const match of matches) {
		if (match.unseenStart > retainedEnd) continue;
		const loaded = match.acpSessionId === loadedSessionId;
		if (match.kind === "head") {
			if (match.unseenStart !== retainedEnd) continue;
			if (loaded) return { kind: "continue", match };
			if (canResume) resume ??= match;
		} else if (canFork && isForkMatch(match) &&
			(!fork || match.unseenStart > fork.unseenStart || match.unseenStart === fork.unseenStart && loaded)) {
			fork = match;
		}
	}
	if (resume) return { kind: "resume", match: resume };
	if (fork) return { kind: "fork", match: fork };
	return { kind: "cold" };
}
