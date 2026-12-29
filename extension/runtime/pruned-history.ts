import { types } from "node:util";

export const MAX_PRUNED_HISTORY_RECORDS = 4096;
export const MAX_ASSISTANT_TOOL_CALLS = 256;
export const MAX_ASSISTANT_THINKING_BLOCKS = 64;

export interface PrunedHistoryMessage {
	readonly role: string;
	readonly toolCallId?: unknown;
	readonly toolName?: unknown;
	readonly isError?: unknown;
	readonly prunedAt?: unknown;
	readonly compactedAt?: unknown;
	readonly collapsedStub?: unknown;
	readonly shakeRewriteAt?: unknown;
	readonly provider?: unknown;
	readonly model?: unknown;
	readonly content?: unknown;
}

export interface PrunedToolIdentity {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly isError: boolean;
}

export interface AssistantRewriteCall {
	readonly digest: string;
	readonly shell: string;
}

export interface AssistantRewriteThinking {
	readonly position: number;
	readonly digest: string;
}

export interface AssistantRewriteProof {
	readonly shape: string;
	readonly calls: readonly AssistantRewriteCall[];
	readonly thinking: readonly AssistantRewriteThinking[];
}

export interface AssistantRewriteCandidate {
	readonly shape: string;
	readonly calls: readonly (AssistantRewriteCall & { readonly collapsed?: boolean })[];
	readonly thinking: readonly AssistantRewriteThinking[];
}

export type AssistantRewriteProofProvider = (message: PrunedHistoryMessage) => AssistantRewriteCandidate | undefined;

export interface PrunedHistoryRecord {
	readonly digest: string;
	readonly role: string;
	readonly tool?: PrunedToolIdentity;
	readonly assistant?: AssistantRewriteProof;
}

export interface PrunedHistoryCheckpoint {
	readonly records: readonly PrunedHistoryRecord[];
	readonly hasToolResults: boolean;
	readonly hasAssistantRewrites: boolean;
}

export type PrefixMismatchReason =
	| "length-mismatch"
	| "exotic"
	| "digest-mismatch"
	| "tool-identity-mismatch"
	| "missing-rewrite-marker";

export interface PrefixMismatchInfo {
	readonly index: number;
	readonly expectedRole: string | undefined;
	readonly actualRole: string | undefined;
	readonly toolName?: string;
	readonly hasRewriteMarker: boolean;
	readonly reason: PrefixMismatchReason;
}

export interface PrunedHistoryCaptureOptions {
	readonly assistantProof?: AssistantRewriteProofProvider;
}

export interface PrunedHistoryMatchOptions {
	/** Enable only after verifying that the stable instructions are unchanged. */
	readonly allowSystemDelta?: boolean;
	readonly assistantProof?: AssistantRewriteProofProvider;
}

export type PrunedHistoryMatchResult =
	| { readonly kind: "unchanged" }
	| { readonly kind: "matched"; readonly rewrittenIndices: readonly number[] }
	| { readonly kind: "mismatch"; readonly firstMismatch: PrefixMismatchInfo };

/** Capture only fingerprints and tool identity, never host payloads or references. */
export function capturePrunedHistoryCheckpoint<T extends PrunedHistoryMessage>(
	messages: readonly T[],
	fingerprint: (message: T, index: number) => string,
	options?: PrunedHistoryCaptureOptions,
): PrunedHistoryCheckpoint | undefined {
	if (!isPlainHistoryArray(messages) || messages.length === 0) return undefined;
	try {
		const records: PrunedHistoryRecord[] = [];
		let hasToolResults = false;
		let hasAssistantRewrites = false;
		for (let index = 0; index < messages.length; index++) {
			const message = messages[index]!;
			if (!isPlainHistoryMessage(message)) return undefined;
			const role = ownString(message, "role")!;
			const digest = fingerprint(message, index);
			if (role === "toolResult") {
				hasToolResults = true;
				const toolCallId = ownString(message, "toolCallId");
				const toolName = ownString(message, "toolName");
				if (toolCallId && toolName) {
					const tool = { toolCallId, toolName, isError: Boolean(ownValue(message, "isError")) };
					records.push({ digest, role, tool });
					continue;
				}
			} else if (role === "assistant") {
				const proof = options?.assistantProof?.(message);
				if (proof) {
					hasAssistantRewrites = true;
					records.push({
						digest, role,
						assistant: {
							shape: proof.shape,
							calls: proof.calls.map(({ digest, shell }) => ({ digest, shell })),
							thinking: proof.thinking.map(({ position, digest }) => ({ position, digest })),
						},
					});
					continue;
				}
			}
			records.push({ digest, role });
		}
		return { records, hasToolResults, hasAssistantRewrites };
	} catch {
		return undefined;
	}
}

/** The host's rewrite marker is sufficient only in its original tool-result slot. */
export function isToolResultRewriteMatch(record: PrunedHistoryRecord, message: unknown): boolean {
	return record.role === "toolResult" && record.tool !== undefined && isPlainHistoryMessage(message)
		&& ownString(message, "role") === "toolResult" && hasToolResultRewriteMarker(message) && sameToolIdentity(record.tool, message);
}

/** A changed assistant slot is accepted only when its visible shape and tool-call shells still match. */
export function isAssistantRewriteMatch(
	record: PrunedHistoryRecord,
	message: unknown,
	assistantProof?: AssistantRewriteProofProvider,
): boolean {
	if (record.role !== "assistant" || !record.assistant || !assistantProof) return false;
	if (!isPlainHistoryMessage(message) || ownString(message, "role") !== "assistant" || !hasShakeRewriteMarker(message)) return false;
	const candidate = assistantProof(message);
	return candidate !== undefined && sameAssistantProof(record.assistant, candidate);
}

/** Safe role check for the mixed image proof's optional system-delta exemption. */
export function isHistorySystemMessage(message: unknown): boolean {
	return isPlainHistoryMessage(message) && ownString(message, "role") === "system";
}

export function matchPrunedHistoryCheckpoint<T extends PrunedHistoryMessage>(
	checkpoint: PrunedHistoryCheckpoint | undefined,
	messages: readonly T[],
	fingerprint: (message: T, index: number) => string,
	options?: PrunedHistoryMatchOptions,
): PrunedHistoryMatchResult {
	if (!checkpoint || !isPlainHistoryArray(messages)) return mismatch("exotic", 0);
	const { records } = checkpoint;
	if (messages.length !== records.length) {
		const index = Math.min(messages.length, records.length);
		const extra = messages[index];
		return mismatch("length-mismatch", index, records[index], isPlainHistoryMessage(extra) ? extra : undefined);
	}
	let rewrittenIndices: number[] | undefined;
	for (let index = 0; index < messages.length; index++) {
		const record = records[index]!;
		const message = messages[index]!;
		if (!isPlainHistoryMessage(message)) return mismatch("exotic", index, record);
		try {
			if (fingerprint(message, index) === record.digest) continue;
		} catch {
			return mismatch("exotic", index, record, message);
		}
		const role = ownString(message, "role");
		if (options?.allowSystemDelta === true && record.role === "system" && role === "system") continue;
		if (record.role === "assistant" && role === "assistant") {
			if (!isAssistantRewriteMatch(record, message, options?.assistantProof)) return mismatch("digest-mismatch", index, record, message);
			(rewrittenIndices ??= []).push(index);
			continue;
		}
		if (record.role !== "toolResult" || role !== "toolResult") return mismatch("digest-mismatch", index, record, message);
		if (!hasToolResultRewriteMarker(message)) return mismatch("missing-rewrite-marker", index, record, message);
		if (!record.tool || !sameToolIdentity(record.tool, message)) return mismatch("tool-identity-mismatch", index, record, message);
		(rewrittenIndices ??= []).push(index);
	}
	return rewrittenIndices ? { kind: "matched", rewrittenIndices } : { kind: "unchanged" };
}

function mismatch(
	reason: PrefixMismatchReason,
	index: number,
	record?: PrunedHistoryRecord,
	message?: PrunedHistoryMessage,
): PrunedHistoryMatchResult {
	const actualRole = message && ownString(message, "role");
	const toolName = actualRole === "toolResult" && message ? ownString(message, "toolName") : undefined;
	return {
		kind: "mismatch",
		firstMismatch: {
			index,
			expectedRole: record?.role,
			actualRole,
			...(toolName ? { toolName } : {}),
			hasRewriteMarker: message !== undefined && hasRewriteMarker(message),
			reason,
		},
	};
}

function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function hasToolResultRewriteMarker(message: PrunedHistoryMessage): boolean {
	return finiteNumber(ownValue(message, "prunedAt")) || finiteNumber(ownValue(message, "compactedAt"))
		|| ownValue(message, "collapsedStub") === true && finiteNumber(ownValue(message, "shakeRewriteAt"));
}

function hasRewriteMarker(message: PrunedHistoryMessage): boolean {
	return hasToolResultRewriteMarker(message)
		|| ownString(message, "role") !== "toolResult" && hasShakeRewriteMarker(message);
}

function hasShakeRewriteMarker(message: PrunedHistoryMessage): boolean {
	return finiteNumber(ownValue(message, "shakeRewriteAt"));
}

function sameAssistantProof(stored: AssistantRewriteProof, candidate: AssistantRewriteCandidate): boolean {
	if (candidate.shape !== stored.shape || candidate.calls.length !== stored.calls.length) return false;
	if (candidate.thinking.length !== 0) {
		if (candidate.thinking.length !== stored.thinking.length) return false;
		for (let index = 0; index < stored.thinking.length; index++) {
			const expected = stored.thinking[index]!;
			const actual = candidate.thinking[index]!;
			if (actual.position !== expected.position || actual.digest !== expected.digest) return false;
		}
	}
	for (let index = 0; index < stored.calls.length; index++) {
		const expected = stored.calls[index]!;
		const actual = candidate.calls[index]!;
		if (actual.digest !== expected.digest && !(actual.collapsed === true && actual.shell === expected.shell)) return false;
	}
	return true;
}

function sameToolIdentity(tool: PrunedToolIdentity, message: PrunedHistoryMessage): boolean {
	return ownValue(message, "toolCallId") === tool.toolCallId
		&& ownValue(message, "toolName") === tool.toolName
		&& Boolean(ownValue(message, "isError")) === tool.isError;
}

function ownString(value: object, key: PropertyKey): string | undefined {
	const field = ownValue(value, key);
	return typeof field === "string" ? field : undefined;
}

function ownValue(value: object, key: PropertyKey): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/** Reject custom, sparse and accessor-backed arrays without evaluating entries. */
export function isPlainHistoryArray(value: unknown): value is readonly unknown[] {
	if (types.isProxy(value) || !Array.isArray(value) || value.length > MAX_PRUNED_HISTORY_RECORDS
		|| Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) return false;
	for (let index = 0; index < value.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return false;
	}
	return true;
}

/** Validate before fingerprinting, including fields JSON hashing would traverse. */
export function isPlainHistoryMessage(value: unknown, requireEnumerableFields = false): value is PrunedHistoryMessage {
	if (!value || typeof value !== "object" || types.isProxy(value) || ownString(value, "role") === undefined) return false;
	try {
		return !Array.isArray(value) && isPlainData(value, new Map(), requireEnumerableFields);
	} catch {
		return false;
	}
}

function isPlainData(value: unknown, seen: Map<object, boolean>, requireEnumerableFields = false): boolean {
	if (value === null || typeof value !== "object") {
		return typeof value !== "function" && typeof value !== "symbol" && typeof value !== "bigint";
	}
	const prior = seen.get(value);
	if (prior !== undefined) return prior;
	if (types.isProxy(value)) return false;
	const array = Array.isArray(value);
	const prototype = Object.getPrototypeOf(value);
	if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
	if (Object.getOwnPropertySymbols(value).length > 0) return false;
	const keys = Reflect.ownKeys(value);
	const size = array ? value.length : keys.length;
	if (array && keys.length !== size + 1) return false;
	seen.set(value, false); // A back edge is a cycle, not a serializable alias.
	for (let index = 0; index < size; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, array ? index : keys[index]!);
		if (!descriptor || !Object.hasOwn(descriptor, "value") || ((array || requireEnumerableFields) && !descriptor.enumerable)
			|| !isPlainData(descriptor.value, seen, requireEnumerableFields)) return false;
	}
	seen.set(value, true);
	return true;
}
