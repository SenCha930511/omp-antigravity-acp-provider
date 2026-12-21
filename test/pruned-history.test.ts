import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
	capturePrunedHistoryCheckpoint,
	isHistorySystemMessage,
	isPlainHistoryMessage,
	isPrunedToolResultMatch,
	matchPrunedHistoryCheckpoint,
	type PrunedHistoryMessage,
} from "../extension/runtime/pruned-history.ts";

interface Message extends PrunedHistoryMessage {
	readonly content?: unknown;
	readonly details?: unknown;
}

const result = { role: "toolResult", toolCallId: "private-call-id", toolName: "read", content: "old output" };
const user = { role: "user", content: "question" };
const system = { role: "system", content: "old delta" };

function fingerprint({ role, content, toolCallId, toolName, isError }: Message): string {
	return createHash("sha256").update(JSON.stringify({ role, content, toolCallId, toolName, isError })).digest("hex");
}

function checkpoint(messages: readonly Message[]) {
	const captured = capturePrunedHistoryCheckpoint(messages, fingerprint);
	assert.ok(captured);
	return captured;
}

test("exact messages and marker-only changes match without a prune rebase", () => {
	const saved = checkpoint([user, result]);
	assert.equal(saved.hasToolResults, true);
	assert.equal(checkpoint([user]).hasToolResults, false);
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
	], fingerprint), { kind: "matched", prunedIndices: [0] });
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [
		{ ...result, isError: null, content: "short", prunedAt: 0 },
		user,
		{ ...failing, isError: "truthy", content: "short", prunedAt: -7.5 },
	], fingerprint), { kind: "matched", prunedIndices: [0, 2] });
});

test("missing and nonfinite markers cannot authorize a rewritten tool result", () => {
	const saved = checkpoint([result]);
	for (const prunedAt of [undefined, NaN, Infinity, -Infinity, "12", null, true]) {
		const edited = { ...result, content: "arbitrarily rewritten", prunedAt };
		assert.equal(isPrunedToolResultMatch(saved.records[0]!, edited), false);
		assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [edited], fingerprint), {
			kind: "mismatch",
			firstMismatch: {
				index: 0, expectedRole: "toolResult", actualRole: "toolResult", toolName: "read",
				hasPrunedAt: false, reason: "missing-pruned-at",
			},
		});
	}
});

test("a marked tool result cannot change its call ID, tool name, or Boolean error state", () => {
	const saved = checkpoint([result]);
	const edited = { ...result, content: "short", prunedAt: 4 };
	assert.equal(isPrunedToolResultMatch(saved.records[0]!, edited), true);
	for (const changed of [{ toolCallId: "different" }, { toolCallId: undefined }, { toolName: "grep" }, { isError: 1 }]) {
		const proof = matchPrunedHistoryCheckpoint(saved, [{ ...edited, ...changed }], fingerprint);
		assert.equal(proof.kind, "mismatch");
		assert.equal(proof.firstMismatch.reason, "tool-identity-mismatch");
		assert.equal(proof.firstMismatch.hasPrunedAt, true);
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
		assert.equal(isPrunedToolResultMatch(saved.records[0]!, marked), false);
		assert.equal(matchPrunedHistoryCheckpoint(saved, [marked], fingerprint).kind, "mismatch");
	}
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
		kind: "matched", prunedIndices: [1],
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
		firstMismatch: { index: 1, expectedRole: "user", actualRole: "user", hasPrunedAt: true, reason: "digest-mismatch" },
	});
	const changedTool = matchPrunedHistoryCheckpoint(checkpoint([result]), [{ ...marked, toolName: "grep" }], fingerprint);
	assert.deepEqual(changedTool, {
		kind: "mismatch",
		firstMismatch: {
			index: 0, expectedRole: "toolResult", actualRole: "toolResult", toolName: "grep",
			hasPrunedAt: true, reason: "tool-identity-mismatch",
		},
	});
});

test("shrinking or growing a plain prefix reports the first excess position", () => {
	const saved = checkpoint([user, result]);
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user], fingerprint), {
		kind: "mismatch",
		firstMismatch: { index: 1, expectedRole: "toolResult", actualRole: undefined, hasPrunedAt: false, reason: "length-mismatch" },
	});
	assert.deepEqual(matchPrunedHistoryCheckpoint(saved, [user, result, system], fingerprint), {
		kind: "mismatch",
		firstMismatch: { index: 2, expectedRole: undefined, actualRole: "system", hasPrunedAt: false, reason: "length-mismatch" },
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
		assert.equal(isPrunedToolResultMatch(saved.records[0]!, exotic), false);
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
