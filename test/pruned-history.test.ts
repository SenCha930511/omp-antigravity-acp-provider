import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { assistantRewriteProof } from "../extension/runtime/history-boundary.ts";
import {
	capturePrunedHistoryCheckpoint,
	isAssistantRewriteMatch,
	isHistorySystemMessage,
	isPlainHistoryMessage,
	isToolResultRewriteMatch,
	matchPrunedHistoryCheckpoint,
	type AssistantRewriteProofProvider,
	type PrunedHistoryMessage,
} from "../extension/runtime/pruned-history.ts";

interface Message extends PrunedHistoryMessage {
	readonly details?: unknown;
}

const result = { role: "toolResult", toolCallId: "private-call-id", toolName: "read", content: "old output" };
const user = { role: "user", content: "question" };
const system = { role: "system", content: "old delta" };
const text = (value: string) => ({ type: "text", text: value });
const call = (argumentsValue: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	type: "toolCall", id: "call-1", name: "bash", arguments: argumentsValue, ...extra,
});
const assistant = (content: readonly unknown[], marker: Record<string, unknown> = {}) => ({
	role: "assistant", provider: "acp", model: "flash", content, ...marker,
});

function fingerprint({ role, content, toolCallId, toolName, isError }: Message): string {
	return createHash("sha256").update(JSON.stringify({ role, content, toolCallId, toolName, isError })).digest("hex");
}

function checkpoint(messages: readonly Message[], assistantProof?: AssistantRewriteProofProvider) {
	const captured = capturePrunedHistoryCheckpoint(messages, fingerprint, assistantProof ? { assistantProof } : undefined);
	assert.ok(captured);
	return captured;
}

test("exact messages and marker-only changes match without a prune rebase", () => {
	const saved = checkpoint([user, result]);
	assert.equal(saved.hasToolResults, true);
	assert.equal(saved.hasAssistantRewrites, false);
	assert.equal(checkpoint([user]).hasToolResults, false);
	assert.equal(checkpoint([user]).hasAssistantRewrites, false);
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [{ ...user }, { ...result, prunedAt: 9 }], fingerprint), {
		kind: "unchanged",
	});
	assert.equal(capturePrunedHistoryCheckpoint([], fingerprint), undefined);
});

test("finite markers allow one or more changes with the same Boolean tool identity", () => {
	const failing = { ...result, toolCallId: "another-id", isError: true };
	const saved = checkpoint([result, user, failing]);
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [
		{ ...result, isError: 0, content: "short", prunedAt: 0 },
		user,
		failing,
	], fingerprint), { kind: "matched", rewrittenIndices: [0] });
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [
		{ ...result, isError: null, content: "short", prunedAt: 0 },
		user,
		{ ...failing, isError: "truthy", content: "short", prunedAt: -7.5 },
	], fingerprint), { kind: "matched", rewrittenIndices: [0, 2] });
});

test("compacted results and collapsed tool exchanges accept one-way tool-result rewrites", () => {
	const compacted = { ...result, content: "summary", compactedAt: 0 };
	const collapsed = { ...result, content: "[tool exchange collapsed]", collapsedStub: true, shakeRewriteAt: 3 };
	const saved = checkpoint([result, result, result]);
	assert.equal(isToolResultRewriteMatch(saved.records[0]!, compacted), true);
	assert.equal(isToolResultRewriteMatch(saved.records[0]!, collapsed), true);
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [compacted, result, collapsed], fingerprint), {
		kind: "matched", rewrittenIndices: [0, 2],
	});
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [result, { ...result, content: "summary", compactedAt: 5 }, result], fingerprint), {
		kind: "matched", rewrittenIndices: [1],
	});
});

test("missing and nonfinite markers cannot authorize a rewritten tool result", () => {
	const saved = checkpoint([result]);
	for (const prunedAt of [undefined, NaN, Infinity, -Infinity, "12", null, true]) {
		const edited = { ...result, content: "arbitrarily rewritten", prunedAt };
		assert.equal(isToolResultRewriteMatch(saved.records[0]!, edited), false);
		assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [edited], fingerprint), {
			kind: "mismatch",
			firstMismatch: {
				index: 0, expectedRole: "toolResult", actualRole: "toolResult", toolName: "read",
				hasRewriteMarker: false, reason: "missing-rewrite-marker",
			},
		});
	}
});

test("missing, nonfinite, or partial markers cannot authorize compaction or collapse", () => {
	const saved = checkpoint([result]);
	const edited = { ...result, content: "rewritten" };
	for (const marker of [
		{ compactedAt: undefined }, { compactedAt: NaN }, { compactedAt: Infinity }, { compactedAt: -Infinity },
		{ compactedAt: "12" }, { compactedAt: null }, { compactedAt: true },
		{ collapsedStub: true }, { collapsedStub: true, shakeRewriteAt: undefined },
		{ collapsedStub: true, shakeRewriteAt: NaN }, { collapsedStub: true, shakeRewriteAt: Infinity },
		{ collapsedStub: true, shakeRewriteAt: "3" }, { collapsedStub: 1, shakeRewriteAt: 3 },
		{ collapsedStub: false, shakeRewriteAt: 3 }, { shakeRewriteAt: 3 },
	]) {
		const marked = { ...edited, ...marker };
		assert.equal(isToolResultRewriteMatch(saved.records[0]!, marked), false);
		assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [marked], fingerprint), {
			kind: "mismatch",
			firstMismatch: {
				index: 0, expectedRole: "toolResult", actualRole: "toolResult", toolName: "read",
				hasRewriteMarker: false, reason: "missing-rewrite-marker",
			},
		});
	}
});

test("compacted and collapsed results cannot change tool identity", () => {
	const saved = checkpoint([result]);
	for (const marker of [{ compactedAt: 4 }, { collapsedStub: true, shakeRewriteAt: 4 }]) {
		const marked = { ...result, content: "short", ...marker };
		for (const changed of [{ toolCallId: "different" }, { toolCallId: undefined }, { toolName: "grep" }, { isError: 1 }]) {
			const proof = matchPrunedHistoryCheckpoint(saved, [{ ...marked, ...changed }], fingerprint);
			assert.equal(proof.kind, "mismatch");
			assert.equal(proof.firstMismatch.reason, "tool-identity-mismatch");
			assert.equal(proof.firstMismatch.hasRewriteMarker, true);
		}
	}
});

test("a marked tool result cannot change its call ID, tool name, or Boolean error state", () => {
	const saved = checkpoint([result]);
	const edited = { ...result, content: "short", prunedAt: 4 };
	assert.equal(isToolResultRewriteMatch(saved.records[0]!, edited), true);
	for (const changed of [{ toolCallId: "different" }, { toolCallId: undefined }, { toolName: "grep" }, { isError: 1 }]) {
		const proof = matchPrunedHistoryCheckpoint(saved, [{ ...edited, ...changed }], fingerprint);
		assert.equal(proof.kind, "mismatch");
		assert.equal(proof.firstMismatch.reason, "tool-identity-mismatch");
		assert.equal(proof.firstMismatch.hasRewriteMarker, true);
	}
});

test("a tool result without a complete original identity is exact-match only", () => {
	for (const incomplete of [
		{ ...result, toolCallId: "" },
		{ ...result, toolName: "" },
		{ role: "toolResult", toolName: "read", content: "old output" },
		{ role: "toolResult", toolCallId: "call", content: "old output" },
	]) {
		const saved = checkpoint([incomplete]);
		assert.equal(saved.hasToolResults, true);
		assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [incomplete], fingerprint), { kind: "unchanged" });
		const marked = { ...incomplete, content: "short", prunedAt: 4 };
		assert.equal(isToolResultRewriteMatch(saved.records[0]!, marked), false);
		assert.equal(matchPrunedHistoryCheckpoint(saved, [marked], fingerprint).kind, "mismatch");
	}
});

test("assistant rewrite proofs accept thinking stripping and collapsed calls with a shake marker", () => {
	const originalCall = call({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" });
	const original = assistant([{ type: "thinking", thinking: "private" }, text("running"), originalCall]);
	const saved = checkpoint([user, original], assistantRewriteProof);
	assert.equal(saved.hasAssistantRewrites, true);
	assert.equal(saved.records[1]!.assistant!.calls.length, 1);
	assert.deepEqual(Object.keys(saved.records[1]!.assistant!.calls[0]!), ["digest", "shell"]);
	assert.equal(saved.records[1]!.assistant!.thinking.length, 1);
	const options = { assistantProof: assistantRewriteProof };
	const stripped = { ...original, content: [text("running"), originalCall], shakeRewriteAt: 0 };
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user, stripped], fingerprint, options), {
		kind: "matched", rewrittenIndices: [1],
	});
	const collapsed = { ...original, content: [text("running"), call({})], shakeRewriteAt: 2 };
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user, collapsed], fingerprint, options), {
		kind: "matched", rewrittenIndices: [1],
	});
	const keptThinking = { ...original, content: [{ type: "thinking", thinking: "private" }, text("running"), call({})], shakeRewriteAt: 3 };
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user, keptThinking], fingerprint, options), {
		kind: "matched", rewrittenIndices: [1],
	});
});

test("assistant rewrite proofs reject shape, shell, marker, and proof failures", () => {
	const originalCall = call({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" });
	const original = assistant([{ type: "thinking", thinking: "private" }, text("running"), originalCall]);
	const saved = checkpoint([original], assistantRewriteProof);
	const options = { assistantProof: assistantRewriteProof };
	const matches = (message: PrunedHistoryMessage) =>
		matchPrunedHistoryCheckpoint(saved, [message], fingerprint, options);

	for (const edited of [
		{ ...original, content: [text("edited"), originalCall], shakeRewriteAt: 1 },
		{ ...original, content: [text("running"), call({ command: "other" }, { rawBlock: "raw", thoughtSignature: "sig" })], shakeRewriteAt: 1 },
		{ ...original, content: [text("running"), call({}, { namespace: "other" })], shakeRewriteAt: 1 },
		{ ...original, content: [text("running"), { ...originalCall, id: "other" }], shakeRewriteAt: 1 },
		{ ...original, content: [{ type: "thinking", thinking: "changed" }, text("running"), originalCall], shakeRewriteAt: 1 },
		{ ...original, content: [{ type: "thinking", thinking: "private" }, { type: "thinking", thinking: "added" }, text("running"), originalCall], shakeRewriteAt: 1 },
	]) {
		const proof = matches(edited);
		assert.equal(proof.kind, "mismatch");
		assert.equal(proof.firstMismatch.reason, "digest-mismatch");
		assert.equal(proof.firstMismatch.hasRewriteMarker, true);
	}
	const withoutThinking = assistant([text("answer")]);
	const withoutThinkingSaved = checkpoint([withoutThinking], assistantRewriteProof);
	const insertedThinking = { ...withoutThinking, content: [{ type: "thinking", thinking: "new" }, text("answer")], shakeRewriteAt: 1 };
	assert.equal(matchPrunedHistoryCheckpoint(withoutThinkingSaved, [insertedThinking], fingerprint, options).kind, "mismatch");
	const twoThoughts = assistant([{ type: "thinking", thinking: "a" }, { type: "thinking", thinking: "b" }, text("answer")]);
	const twoThoughtsSaved = checkpoint([twoThoughts], assistantRewriteProof);
	const partialStrip = { ...twoThoughts, content: [{ type: "thinking", thinking: "a" }, text("answer")], shakeRewriteAt: 1 };
	assert.equal(matchPrunedHistoryCheckpoint(twoThoughtsSaved, [partialStrip], fingerprint, options).kind, "mismatch");
	const fullStrip = { ...twoThoughts, content: [text("answer")], shakeRewriteAt: 1 };
	assert.equal(matchPrunedHistoryCheckpoint(twoThoughtsSaved, [fullStrip], fingerprint, options).kind, "matched");
	const ordered = assistant([{ type: "thinking", thinking: "plan" }, text("first"), text("second")]);
	const orderedSaved = checkpoint([ordered], assistantRewriteProof);
	const movedThinking = { ...ordered, content: [text("first"), { type: "thinking", thinking: "plan" }, text("second")], shakeRewriteAt: 1 };
	assert.equal(matchPrunedHistoryCheckpoint(orderedSaved, [movedThinking], fingerprint, options).kind, "mismatch");
	const stripped = { ...original, content: [text("running"), originalCall] };
	for (const shakeRewriteAt of [undefined, NaN, Infinity, -Infinity, "1", null, true]) {
		const proof = matches({ ...stripped, shakeRewriteAt });
		assert.equal(proof.kind, "mismatch");
		assert.deepEqual(proof.firstMismatch, {
			index: 0, expectedRole: "assistant", actualRole: "assistant", hasRewriteMarker: false, reason: "digest-mismatch",
		});
	}
	const marked = { ...stripped, shakeRewriteAt: 1 };
	const withoutProof = checkpoint([original]);
	assert.equal(isAssistantRewriteMatch(withoutProof.records[0]!, marked, assistantRewriteProof), false);
	assert.equal(isAssistantRewriteMatch(saved.records[0]!, { ...marked, role: "user" }, assistantRewriteProof), false);
	assert.equal(isAssistantRewriteMatch(saved.records[0]!, marked), false);
	assert.equal(isAssistantRewriteMatch(saved.records[0]!, new Proxy(marked, {}), assistantRewriteProof), false);
	assert.equal(matchPrunedHistoryCheckpoint(withoutProof, [marked], fingerprint, options).kind, "mismatch");
});

test("a system delta requires explicit permission and is not counted as tool pruning", () => {
	const saved = checkpoint([system, result]);
	const edited = { ...system, content: "new delta" };
	const marked = { ...result, content: "short", prunedAt: 4 };
	assert.equal(isHistorySystemMessage(edited), true);
	assert.equal(isHistorySystemMessage(user), false);
	assert.equal(matchPrunedHistoryCheckpoint(saved, [edited, marked], fingerprint).kind, "mismatch");
	const options = { allowSystemDelta: true };
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [edited, marked], fingerprint, options), {
		kind: "matched", rewrittenIndices: [1],
	});
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [edited, result], fingerprint, options), { kind: "unchanged" });
	assert.equal(matchPrunedHistoryCheckpoint(saved, [user, marked], fingerprint, options).kind, "mismatch");
});

test("the first non-prune mismatch reports metadata without hashing later messages", () => {
	const saved = checkpoint([result, user, result]);
	const marked = { ...result, content: "short", prunedAt: 4 };
	const changed = { ...user, content: "private user content", prunedAt: 2 };
	const digested: number[] = [];
	const match = matchPrunedHistoryCheckpoint(saved, [marked, changed, { ...result, content: "another wrong output" }],
		(message, index) => { digested.push(index); return fingerprint(message); });
	assert.deepEqual(digested, [0, 1]);
	assert.deepEqual(match, {
		kind: "mismatch",
		firstMismatch: { index: 1, expectedRole: "user", actualRole: "user", hasRewriteMarker: true, reason: "digest-mismatch" },
	});
	const changedTool = matchPrunedHistoryCheckpoint(checkpoint([result]), [{ ...marked, toolName: "grep" }], fingerprint);
	assert.deepEqual(changedTool, {
		kind: "mismatch",
		firstMismatch: {
			index: 0, expectedRole: "toolResult", actualRole: "toolResult", toolName: "grep",
			hasRewriteMarker: true, reason: "tool-identity-mismatch",
		},
	});
});

test("shrinking or growing a plain prefix reports the first excess position", () => {
	const saved = checkpoint([user, result]);
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user], fingerprint), {
		kind: "mismatch",
		firstMismatch: { index: 1, expectedRole: "toolResult", actualRole: undefined, hasRewriteMarker: false, reason: "length-mismatch" },
	});
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user, result, system], fingerprint), {
		kind: "mismatch",
		firstMismatch: { index: 2, expectedRole: undefined, actualRole: "system", hasRewriteMarker: false, reason: "length-mismatch" },
	});
});

test("exotic arrays and message shapes fail closed without invoking getters or proxy traps", () => {
	let accesses = 0;
	const read = () => { accesses++; return result; };
	const trackedProxy = {
		get(target: object, key: PropertyKey, receiver: unknown) { accesses++; return Reflect.get(target, key, receiver); },
		getPrototypeOf(target: object) { accesses++; return Object.getPrototypeOf(target); },
		getOwnPropertyDescriptor(target: object, key: PropertyKey) {
			accesses++;
			return Object.getOwnPropertyDescriptor(target, key);
		},
	};
	const saved = checkpoint([result]);
	const arrayGetter = [result];
	Object.defineProperty(arrayGetter, 0, { get: read, enumerable: true });
	for (const messages of [new Proxy([result], trackedProxy), Object.setPrototypeOf([result], null),
		Array<Message>(1), arrayGetter, Object.assign([result], { extra: 1 })]) {
		assert.equal(capturePrunedHistoryCheckpoint(messages, fingerprint), undefined);
		const proof = matchPrunedHistoryCheckpoint(saved, messages, fingerprint);
		assert.equal(proof.kind, "mismatch");
		assert.equal(proof.firstMismatch.reason, "exotic");
	}
	const edited = { ...result, prunedAt: 3 };
	const accessor = { ...edited, get content() { return read().content; } };
	const markerGetter = { ...edited, get prunedAt() { read(); return 3; } };
	const nested = { ...edited, content: [{ type: "text", get text() { return read().content; } }] };
	for (const exotic of [new Proxy(edited, trackedProxy), accessor, markerGetter, nested,
		{ ...edited, content: new Proxy([], trackedProxy) }, Object.setPrototypeOf({ ...edited }, { inherited: true })]) {
		assert.equal(capturePrunedHistoryCheckpoint([exotic], fingerprint), undefined);
		assert.equal(isToolResultRewriteMatch(saved.records[0]!, exotic), false);
		const proof = matchPrunedHistoryCheckpoint(saved, [exotic], fingerprint);
		assert.equal(proof.kind, "mismatch");
		assert.equal(proof.firstMismatch.reason, "exotic");
	}
	const exoticSystem = { ...system, content: [{ get text() { return read().content; } }] };
	assert.equal(isHistorySystemMessage(exoticSystem), false);
	assert.equal(matchPrunedHistoryCheckpoint(checkpoint([system]), [exoticSystem], fingerprint, {
		allowSystemDelta: true,
	}).kind, "mismatch");
	assert.equal(accesses, 0);
});

test("the proof never accepts a missing checkpoint, fingerprint failure, or over-capacity prefix", () => {
	const atLimit = Array<Message>(4096).fill(user);
	const saved = checkpoint(atLimit);
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, atLimit, fingerprint), { kind: "unchanged" });
	const tooMany = [...atLimit, user];
	assert.equal(capturePrunedHistoryCheckpoint(tooMany, fingerprint), undefined);
	const oversize = matchPrunedHistoryCheckpoint(saved, tooMany, fingerprint);
	assert.equal(oversize.kind, "mismatch");
	assert.equal(oversize.firstMismatch.reason, "exotic");
	const unavailable = matchPrunedHistoryCheckpoint(undefined, [user], fingerprint);
	assert.equal(unavailable.kind, "mismatch");
	assert.equal(unavailable.firstMismatch.reason, "exotic");

	const failing = () => { throw new Error("unavailable digest"); };
	assert.equal(capturePrunedHistoryCheckpoint([user], failing), undefined);
	const failed = matchPrunedHistoryCheckpoint(checkpoint([user]), [user], failing);
	assert.equal(failed.kind, "mismatch");
	assert.equal(failed.firstMismatch.reason, "exotic");
});

test("the fingerprint callback can supply precomputed digests by position", () => {
	const messages = [user, { ...user }];
	const saved = capturePrunedHistoryCheckpoint(messages, (_message, index) => ["first", "second"][index]!);
	assert.ok(saved);
	const mismatch = matchPrunedHistoryCheckpoint(saved, messages, (_message, index) => ["first", "different"][index]!);
	assert.equal(mismatch.kind, "mismatch");
	assert.equal(mismatch.firstMismatch.index, 1);
});

test("isPlainHistoryMessage forwards requireEnumerableFields and rejects bigint, symbol, and symbol keys", () => {
	const hiddenBlock: Record<string, unknown> = { text: "ok" };
	Object.defineProperty(hiddenBlock, "type", { value: "text", enumerable: false });
	const nestedHidden = { role: "user", content: [hiddenBlock] };
	assert.equal(isPlainHistoryMessage(nestedHidden, false), true);
	assert.equal(isPlainHistoryMessage(nestedHidden, true), false);

	assert.equal(isPlainHistoryMessage({ role: "user", content: 1n }), false);
	assert.equal(isPlainHistoryMessage({ role: "user", content: Symbol("s") }), false);
	const withSymKey: Record<PropertyKey, unknown> = { role: "user", content: "ok", [Symbol("x")]: 1 };
	assert.equal(isPlainHistoryMessage(withSymKey), false);
});
