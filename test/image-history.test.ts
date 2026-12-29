import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

import {
	captureImageHistoryCheckpoint,
	matchesImageHistoryCheckpoint,
} from "../extension/runtime/image-history.ts";
import {
	capturePrunedHistoryCheckpoint,
	isHistorySystemMessage,
	isToolResultRewriteMatch,
} from "../extension/runtime/pruned-history.ts";
import { AntigravityRuntime } from "../extension/runtime.mjs";

// The exact marker emitted by OMP (packages/coding-agent/src/session/
// provider-image-budget.ts) when an eviction empties a message.
const MARKER = { type: "text", text: "[image omitted: provider image limit]" };

const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const text = (value: string) => ({ type: "text", text: value });
const user = (content: any) => ({ role: "user", content });

// Mirrors the runtime's boundary fingerprint: role plus content, and the tool
// identity for tool results. Extra host fields never participate.
const fingerprint = (message: any): string => createHash("sha256").update(JSON.stringify({
	role: message.role,
	content: message.content,
	...(message.role === "toolResult"
		? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }
		: {}),
})).digest("hex");

// The official OMP transform: drop the oldest image blocks in message/content
// order, and substitute the exact marker when a message's content empties.
function clamp(messages: any[], drops: number, emptyMarker = true): any[] {
	let remaining = drops;
	return messages.map((message) => {
		if (!["user", "developer", "toolResult"].includes(message.role) || !Array.isArray(message.content)) return message;
		const kept: any[] = [];
		let changed = false;
		for (const block of message.content) {
			if (block?.type === "image" && remaining > 0) {
				remaining--;
				changed = true;
				continue;
			}
			kept.push(block);
		}
		if (!changed) return message;
		if (kept.length) return { ...message, content: kept };
		return { ...message, content: emptyMarker || message.role === "toolResult" ? [MARKER] : [] };
	});
}

test("a history without clampable images never produces a checkpoint", () => {
	const messages = [user([text("A")]), { role: "assistant", content: [text("B")] }];
	assert.equal(captureImageHistoryCheckpoint(messages, fingerprint), undefined);
	// An assistant image is never evicted, so it cannot justify a checkpoint.
	assert.equal(captureImageHistoryCheckpoint([
		{ role: "assistant", content: [image("A")] },
	], fingerprint), undefined);
});

test("a proven oldest-image eviction matches exactly", () => {
	const messages = [
		user([text("Q1"), image("A")]),
		{ role: "assistant", content: [text("A1")] },
		user([text("Q2"), image("B"), image("C")]),
	];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	// Dropping only the oldest image is the official transform.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clamp(messages, 1), fingerprint), true);
	// Dropping every image is also one-way eviction.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clamp(messages, 3), fingerprint), true);
	// An untouched history is not an eviction.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, messages, fingerprint), false);
});

test("dropping a newer image instead of the oldest does not match", () => {
	const messages = [user([text("Q"), image("A"), image("B")])];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	const newestOnly = [user([text("Q"), image("A")])];
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, newestOnly, fingerprint), false);
});

test("evicting a newer message while an older image survives does not match", () => {
	const messages = [
		user([text("Q1"), image("A")]),
		user([text("Q2"), image("B")]),
	];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	const newestDropped = [messages[0], user([text("Q2")])];
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, newestDropped, fingerprint), false);
});

test("text edits, image substitutions and tool identity changes never match", () => {
	const messages = [
		user([text("Q1"), image("A")]),
		{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [image("T")], isError: false },
	];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	const editedText = clamp(messages, 1).map((message) =>
		message.role === "user" ? { ...message, content: [text("Q1 edited")] } : message);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, editedText, fingerprint), false);
	// Same count, different image bytes: never an eviction.
	const substituted = [user([text("Q1"), image("A2")]), messages[1]];
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, substituted, fingerprint), false);
	const otherTool = clamp(messages, 1).map((message) =>
		message.role === "toolResult" ? { ...message, toolCallId: "call-2" } : message);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, otherTool, fingerprint), false);
});

test("reordered blocks around a surviving image do not match", () => {
	const messages = [user([image("A"), text("T"), image("B")])];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clamp(messages, 1), fingerprint), true);
	// Same blocks, same image, wrong order: the clamp never moves text.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([image("B"), text("T")])], fingerprint), false);
});

test("an image-only tool result matches only the exact omission marker", () => {
	const messages = [
		user([text("Q")]),
		{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [image("T")], isError: false },
	];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clamp(messages, 1), fingerprint), true);
	// The host never leaves an emptied tool result empty.
	const empty = [messages[0], { ...messages[1], content: [] }];
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, empty, fingerprint), false);
	// Nor does it attach extra text to the marker.
	const padded = [messages[0], { ...messages[1], content: [MARKER, text("extra")] }];
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, padded, fingerprint), false);
});

test("an emptied user message matches both official marker generations", () => {
	const messages = [user([image("A")])];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([MARKER])], fingerprint), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([])], fingerprint), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([text("replaced")])], fingerprint), false);
});

test("mixed text survives a full eviction unchanged", () => {
	const messages = [user([text("KEEP"), image("A")])];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([text("KEEP")])], fingerprint), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([text("KEEP"), MARKER])], fingerprint), false);
});

test("an oldest-image eviction can precede a later tool prune and system delta", () => {
	const tool = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [image("tool image")] };
	const system = { role: "system", content: "old delta" };
	const messages = [user([image("old"), image("kept")]), tool, system];
	const pruneCheckpoint = capturePrunedHistoryCheckpoint(messages, fingerprint);
	assert.ok(pruneCheckpoint);
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);

	const pruned = { ...tool, content: [text("pruned output")], prunedAt: 0 };
	const editedSystem = { ...system, content: "new delta" };
	const allowRebased = (index: number, message: unknown) => {
		const record = pruneCheckpoint.records[index]!;
		return isToolResultRewriteMatch(record, message) || (record.role === "system" && isHistorySystemMessage(message));
	};
	const current = [user([image("kept")]), pruned, editedSystem];
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, current, fingerprint, { allowRebased }), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, current, fingerprint), false);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [messages[0], pruned, editedSystem], fingerprint, {
		allowRebased,
	}), false, "pruning and system deltas alone are not a proven image eviction");
});

test("an image retained by a pruned tool result prevents eviction of a newer image", () => {
	const tool = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [text("long output"), image("kept")] };
	const messages = [user([image("oldest")]), tool, user([image("newer")])];
	const pruneCheckpoint = capturePrunedHistoryCheckpoint(messages, fingerprint);
	assert.ok(pruneCheckpoint);
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);

	const pruned = { ...tool, content: [text("short output"), image("kept")], prunedAt: 5 };
	const options = {
		allowRebased: (index: number, message: unknown) => isToolResultRewriteMatch(pruneCheckpoint.records[index]!, message),
	};
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([MARKER]), pruned, messages[2]], fingerprint,
		options), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([MARKER]), pruned, user([MARKER])], fingerprint,
		options), false);
});

test("image verification rejects an exotic position before hashing or applying a rebase exemption", () => {
	const tool = { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [text("before")] };
	const messages = [user([image("oldest")]), tool];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);

	let accesses = 0;
	const tracked = () => { accesses++; return "before"; };
	const proxiedBlock = new Proxy(text("before"), {
		get(target, key, receiver) { accesses++; return Reflect.get(target, key, receiver); },
	});
	const accessorBlock = { type: "text", get text() { return tracked(); } };
	const proxiedMessage = new Proxy(tool, {
		get(target, key, receiver) { accesses++; return Reflect.get(target, key, receiver); },
	});
	const accessorMessage = { ...tool, get content() { tracked(); return [text("before")]; } };
	let exemptions = 0;
	for (const invalid of [
		proxiedMessage,
		accessorMessage,
		...[[proxiedBlock], [accessorBlock], [, text("before")], new Proxy([text("before")], {}), Object.create(Array.prototype)]
			.map(content => ({ ...tool, content, prunedAt: 1 })),
	]) {
		assert.equal(matchesImageHistoryCheckpoint(checkpoint, [user([MARKER]), invalid], fingerprint, {
			allowRebased: index => {
				if (index !== 1) return false;
				exemptions++;
				return true;
			},
		}), false);
		assert.equal(captureImageHistoryCheckpoint([messages[0], invalid], fingerprint), undefined);
	}
	assert.equal(exemptions, 0);
	assert.equal(accesses, 0);
	const foreignArray = Object.setPrototypeOf([user([MARKER]), tool], Object.create(Array.prototype));
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, foreignArray, fingerprint), false);
});

test("partial image eviction cannot hide a changed non-enumerable tool identity", () => {
	const tool = { role: "toolResult", toolName: "read", content: [image("older"), image("kept")] };
	const checkpoint = captureImageHistoryCheckpoint([{ ...tool, toolCallId: "first" }], fingerprint);
	assert.ok(checkpoint);
	const withHiddenIdentity = (content: readonly unknown[], toolCallId: string) =>
		Object.defineProperty({ ...tool, content }, "toolCallId", { value: toolCallId });
	assert.equal(captureImageHistoryCheckpoint([withHiddenIdentity(tool.content, "first")], fingerprint), undefined);
	const modified = withHiddenIdentity([image("kept")], "different");
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [modified], fingerprint), false);
});

test("exotic content shapes fail closed", () => {
	const plain = [user([text("Q"), image("A")])];
	const checkpoint = captureImageHistoryCheckpoint(plain, fingerprint);
	assert.ok(checkpoint);
	const proxied = new Proxy([text("Q")], {});
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [{ role: "user", content: proxied }], fingerprint), false);
	assert.equal(captureImageHistoryCheckpoint([{ role: "user", content: proxied }], fingerprint), undefined);
	const sparse = [text("Q")] as any[];
	sparse[2] = text("T");
	assert.equal(captureImageHistoryCheckpoint([{ role: "user", content: sparse }], fingerprint), undefined);
	const accessor = [text("Q")];
	Object.defineProperty(accessor, "1", { get: () => image("A"), enumerable: true, configurable: true });
	assert.equal(captureImageHistoryCheckpoint([{ role: "user", content: accessor }], fingerprint), undefined);
	const extraKey = Object.assign([text("Q"), image("A")], { note: "host" });
	assert.equal(captureImageHistoryCheckpoint([{ role: "user", content: extraKey }], fingerprint), undefined);
	const foreignPrototype = Object.create(Array.prototype);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [{ role: "user", content: foreignPrototype }], fingerprint), false);
	// A proxied message array is never trusted either.
	assert.equal(captureImageHistoryCheckpoint(new Proxy([...plain], {}), fingerprint), undefined);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, new Proxy([...plain], {}), fingerprint), false);
	// A length mismatch can never be image eviction.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, [...plain, user("more")], fingerprint), false);
});

test("checkpoint capture is bounded", () => {
	const manyImages = Array.from({ length: 257 }, () => user([image("A")]));
	assert.equal(captureImageHistoryCheckpoint(manyImages, fingerprint), undefined);
	const manyMessages = Array.from({ length: 4097 }, () => user("text"));
	assert.equal(captureImageHistoryCheckpoint(manyMessages, fingerprint), undefined);
});

test("the runtime keeps a warm session across an image eviction but rebuilds on a text edit", async () => {
	const model = {
		id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
		contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
	const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };
	const connections: any[] = [];
	const runtime = new AntigravityRuntime((options: any) => {
		const exit = Promise.withResolvers<any>();
		const process = { alive: true, exited: exit.promise };
		let id = randomUUID();
		const prompts: any[] = [];
		const connection = {
			process, prompts,
			async initialize() {
				return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true, image: true } } };
			},
			async newSession() { id = randomUUID(); return { sessionId: id, modes, models }; },
			getSessionState() { return { modes, models }; },
			async prompt(request: any) {
				prompts.push(structuredClone(request));
				options.handlers.onUpdate({ sessionId: id, update: {
					sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ANSWER_${prompts.length}` } } });
				return { stopReason: "end_turn" };
			},
			async close() { if (!process.alive) return; process.alive = false; exit.resolve({ code: 0 }); },
		};
		connections.push(connection);
		return connection;
	}, "yolo");

	async function turn(messages: any[]) {
		const events: any[] = [];
		for await (const event of runtime.stream(model as any, { messages, tools: [] }, { sessionId: "image-evict" }).stream) {
			events.push(structuredClone(event));
		}
		const error = events.find((event) => event.type === "error");
		if (error) throw new Error(error.error.errorMessage);
		return events.find((event) => event.type === "done")?.message;
	}

	try {
		const first = user([text("QUESTION_ONE"), image("IMAGE_ONE")]);
		const answer = await turn([first]);
		assert.ok(answer, "first turn must answer");
		const assistant = {
			role: "assistant", provider: model.provider, model: model.id,
			content: answer.content.map((block: any) => ({ ...block })),
		};
		// OMP drops the oldest image from the outgoing context, then appends a turn.
		const evicted = [user([text("QUESTION_ONE")]), assistant, user("QUESTION_TWO")];
		await turn(evicted);
		assert.equal(connections.length, 1, "a proven image eviction must keep the warm ACP session");
		assert.equal(connections[0].prompts.length, 2, "only the unseen question is sent");
		assert.doesNotMatch(JSON.stringify(connections[0].prompts[1]), /QUESTION_ONE|IMAGE_ONE/);
		assert.match(JSON.stringify(connections[0].prompts[1]), /QUESTION_TWO/);

		// The same committed prefix with edited text is not eviction: rebuild.
		const secondAnswer = { role: "assistant", provider: model.provider, model: model.id,
			content: [{ type: "text", text: "ANSWER_2" }] };
		const edited = [user([text("QUESTION_ONE_EDITED")]), assistant, user("QUESTION_TWO"),
			secondAnswer, user("QUESTION_THREE")];
		await turn(edited);
		assert.equal(connections.length, 2, "a text edit must still rebuild the ACP session");
		assert.match(JSON.stringify(connections[1].prompts[0]), /QUESTION_ONE_EDITED/);
		assert.match(JSON.stringify(connections[1].prompts[0]), /QUESTION_THREE/);
	} finally {
		await runtime.close();
	}
});

// OMP 19.4+ transform (`provider-image-budget.ts`): appends `[N image(s) omitted: provider image limit]`
// when remaining blocks survive, and substitutes `[image omitted: provider image limit]` when empty.
function clampCounted(messages: any[], drops: number): any[] {
	let remaining = drops;
	return messages.map((message) => {
		if (!["user", "developer", "toolResult"].includes(message.role) || !Array.isArray(message.content)) return message;
		const kept: any[] = [];
		let omitted = 0;
		for (const block of message.content) {
			if (block?.type === "image" && remaining > 0) {
				remaining--;
				omitted++;
				continue;
			}
			kept.push(block);
		}
		if (!omitted) return message;
		if (!kept.length) return { ...message, content: [MARKER] };
		return {
			...message,
			content: [...kept, text(`[${omitted} image${omitted === 1 ? "" : "s"} omitted: provider image limit]`)],
		};
	});
}

test("OMP 19.4+ counted omission notes match mixed user/toolResult evictions and reject malformed variants", () => {
	const readResult = (id: string, img: string) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [text("Read image file [image/jpeg] (displayed as image/webp)"), image(img)],
		isError: false,
	});
	const messages = [
		user([text("Batch"), image("A"), image("B")]),
		readResult("call-1", "C"),
		readResult("call-2", "D"),
	];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.ok(checkpoint);

	// Single-image partial drop appends singular counted note.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clampCounted(messages, 1), fingerprint), true);
	// Full multi-image drop on user + full drop on first toolResult.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clampCounted(messages, 3), fingerprint), true);
	// Full eviction across every message.
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clampCounted(messages, 4), fingerprint), true);

	// Wrong count, wrong pluralization, leading zero, extra keys, or non-trailing placement must fail closed.
	const single = [readResult("call-1", "C")];
	const singleCp = captureImageHistoryCheckpoint(single, fingerprint);
	assert.ok(singleCp);
	const badVariants = [
		[text("Read image file [image/jpeg] (displayed as image/webp)"), text("[2 images omitted: provider image limit]")],
		[text("Read image file [image/jpeg] (displayed as image/webp)"), text("[1 images omitted: provider image limit]")],
		[text("Read image file [image/jpeg] (displayed as image/webp)"), text("[01 image omitted: provider image limit]")],
		[text("Read image file [image/jpeg] (displayed as image/webp)"), text("[0 images omitted: provider image limit]")],
		[text("[1 image omitted: provider image limit]"), text("Read image file [image/jpeg] (displayed as image/webp)")],
		[text("Read image file [image/jpeg] (displayed as image/webp)"), { type: "text", text: "[1 image omitted: provider image limit]", extra: true }],
		[text("Read image file [image/jpeg] (displayed as image/webp)"), Object.assign({ type: "text", text: "[1 image omitted: provider image limit]" }, { [Symbol("k")]: 1 })],
		[text("Edited text"), text("[1 image omitted: provider image limit]")],
	];
	for (const content of badVariants) {
		assert.equal(matchesImageHistoryCheckpoint(singleCp, [{ ...single[0], content }], fingerprint), false);
	}

	// Counted note placed before a surviving image must fail closed.
	const twoImg = [user([image("A"), image("B")])];
	const twoImgCp = captureImageHistoryCheckpoint(twoImg, fingerprint);
	assert.ok(twoImgCp);
	assert.equal(
		matchesImageHistoryCheckpoint(twoImgCp, [user([text("[1 image omitted: provider image limit]"), image("B")])], fingerprint),
		false,
	);
	assert.equal(
		matchesImageHistoryCheckpoint(twoImgCp, [user([image("B"), text("[1 image omitted: provider image limit]")])], fingerprint),
		true,
	);
});

test("incremental multi-turn counted evictions rebase across turns for both mixed and image-only messages", () => {
	// Mixed message: [text, A, B, C] -> drop 1 -> drop 2 -> drop 3.
	const mixedRaw = [user([text("Batch"), image("A"), image("B"), image("C")])];
	let cp = captureImageHistoryCheckpoint(mixedRaw, fingerprint);
	assert.ok(cp);
	for (const drops of [1, 2, 3]) {
		const clamped = clampCounted(mixedRaw, drops);
		assert.equal(matchesImageHistoryCheckpoint(cp, clamped, fingerprint, { requireMarker: true }), true);
		cp = captureImageHistoryCheckpoint(clamped, fingerprint);
	}
	assert.equal(cp, undefined, "no clampable images remain after the last image is evicted");

	// Image-only message: [A, B, C] -> [B, C, "[1 image...]"] -> [C, "[2 images...]"] -> ["[image omitted...]"].
	const imgOnlyRaw = [user([image("A"), image("B"), image("C")])];
	let imgCp = captureImageHistoryCheckpoint(imgOnlyRaw, fingerprint);
	assert.ok(imgCp);
	for (const drops of [1, 2, 3]) {
		const clamped = clampCounted(imgOnlyRaw, drops);
		assert.equal(matchesImageHistoryCheckpoint(imgCp, clamped, fingerprint, { requireMarker: true }), true);
		imgCp = captureImageHistoryCheckpoint(clamped, fingerprint);
	}
	assert.equal(imgCp, undefined);

	// requireMarker rejects legacy unmarked drops while accepting OMP 19.4+ counted notes.
	const legacyCheck = captureImageHistoryCheckpoint(mixedRaw, fingerprint);
	assert.equal(matchesImageHistoryCheckpoint(legacyCheck, clamp(mixedRaw, 1), fingerprint, { requireMarker: true }), false);
	assert.equal(matchesImageHistoryCheckpoint(legacyCheck, clamp(mixedRaw, 1), fingerprint), true);
});

test("runtime stays warm across OMP 19.4+ counted image evictions during bridged read tool continuations and above default cap", async () => {
	const model = {
		id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
		contextWindow: 1_048_576, maxTokens: 65_536, reasoning: false, input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
	const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Gemini 4 Neon" }] };
	const readTool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const connections: any[] = [];
	const runtime = new AntigravityRuntime((options: any) => {
		const exit = Promise.withResolvers<any>();
		const process = { alive: true, exited: exit.promise };
		let id = randomUUID();
		const prompts: any[] = [];
		const connection = {
			process, prompts,
			async initialize() {
				return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true, image: true }, mcpCapabilities: { http: true } } };
			},
			async newSession() { id = randomUUID(); return { sessionId: id, modes, models }; },
			getSessionState() { return { modes, models }; },
			async prompt(request: any, signal?: AbortSignal) {
				prompts.push(structuredClone(request));
				if (signal?.aborted) return { stopReason: "cancelled" };
				options.handlers.onUpdate({
					sessionId: id,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ANSWER_${prompts.length}` } },
				});
				return { stopReason: "end_turn" };
			},
			async close() { if (!process.alive) return; process.alive = false; exit.resolve({ code: 0 }); },
		};
		connections.push(connection);
		return connection;
	}, "yolo");

	async function turn(messages: any[], sessionId: string) {
		const events: any[] = [];
		for await (const event of runtime.stream(model as any, { messages, tools: [readTool] as any }, { sessionId }).stream) {
			events.push(structuredClone(event));
		}
		const error = events.find((event) => event.type === "error");
		if (error) throw new Error(error.error.errorMessage);
		return events.find((event) => event.type === "done")?.message;
	}

	try {
		// Build a 5-image conversation (at the default budget), then trigger two
		// consecutive OMP 19.4+ counted evictions (`[1 image omitted: provider image limit]`).
		const readMsg = (n: number) => ({
			role: "toolResult",
			toolCallId: `read-${n}`,
			toolName: "read",
			content: [text(`Read image file ${n}`), image(`IMG_${n}`)],
			isError: false,
		});
		const base: any[] = [
			user("Inspect these images"),
			readMsg(1), readMsg(2), readMsg(3), readMsg(4), readMsg(5),
		];
		const ans1 = await turn(base, "omp19-evict");
		const asst1 = { role: "assistant", provider: model.provider, model: model.id, content: ans1.content.map((b: any) => ({ ...b })) };

		// 6th image arrives -> OMP 19.4+ evicts read-1 with `[1 image omitted: provider image limit]`.
		const turn2 = [...clampCounted(base, 1), asst1, user([text("Inspect 6"), image("IMG_6")])];
		const ans2 = await turn(turn2, "omp19-evict");
		assert.equal(connections.length, 1, "OMP 19.4+ counted omission must keep the warm ACP session");
		assert.equal(connections[0].prompts.length, 2);

		// 7th image arrives -> OMP 19.4+ evicts read-2 with `[1 image omitted: provider image limit]`.
		const asst2 = { role: "assistant", provider: model.provider, model: model.id, content: ans2.content.map((b: any) => ({ ...b })) };
		const turn3 = [...clampCounted(turn2, 1), asst2, user([text("Inspect 7"), image("IMG_7")])];
		await turn(turn3, "omp19-evict");
		assert.equal(connections.length, 1, "consecutive OMP 19.4+ counted evictions must stay warm");
		assert.equal(connections[0].prompts.length, 3);

		// Higher configured OMP image cap (> 5 remaining): counted marker rebases, unmarked drop rebuilds.
		const highBase: any[] = [
			user("High cap"),
			readMsg(1), readMsg(2), readMsg(3), readMsg(4), readMsg(5), readMsg(6),
		];
		const highAns1 = await turn(highBase, "omp19-high-cap");
		const highAsst1 = { role: "assistant", provider: model.provider, model: model.id, content: highAns1.content.map((b: any) => ({ ...b })) };
		const highTurn2 = [...clampCounted(highBase, 1), highAsst1, user([text("More"), image("IMG_7")])];
		const highAns2 = await turn(highTurn2, "omp19-high-cap");
		assert.equal(connections.length, 2, "marked eviction above default budget must keep its warm session");
		assert.equal(connections[1].prompts.length, 2);

		const highAsst2 = { role: "assistant", provider: model.provider, model: model.id, content: highAns2.content.map((b: any) => ({ ...b })) };
		const highTurn3Unmarked = [...clamp(highTurn2, 1), highAsst2, user([text("Even more"), image("IMG_8")])];
		await turn(highTurn3Unmarked, "omp19-high-cap");
		assert.equal(connections.length, 3, "unmarked drop above default budget must still rebuild conservatively");
	} finally {
		await runtime.close();
	}
});

test("mid-turn bridged read returning an image stays warm across OMP 19.4+ counted eviction without canceling or rebuilding", async () => {
	const model = {
		id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
		contextWindow: 1_048_576, maxTokens: 65_536, reasoning: false, input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
	const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Gemini 4 Neon" }] };
	const readTool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } };
	const connections: any[] = [];
	const mcpResults: any[] = [];
	let cancelCount = 0;

	const runtime = new AntigravityRuntime((options: any) => {
		const exit = Promise.withResolvers<any>();
		const process = { alive: true, exited: exit.promise };
		let id = randomUUID();
		const prompts: any[] = [];
		const connection = {
			process, prompts,
			async initialize() {
				return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true, image: true }, mcpCapabilities: { http: true } } };
			},
			async newSession() {
				id = randomUUID();
				return { sessionId: id, modes, models };
			},
			getSessionState() { return { modes, models }; },
			holdPromptWatchdog() { return () => {}; },
			async cancel() { cancelCount++; },
			async prompt(request: any, signal?: AbortSignal) {
				prompts.push(structuredClone(request));
				if (signal?.aborted) return { stopReason: "cancelled" };
				const binding = [...(runtime as any).resolvedBindings].find((b: any) => b.session.sessionId === id);
				assert.ok(binding, "active binding must exist for the in-flight prompt");
				// Simulate two consecutive mid-turn image reads inside a single warm ACP turn.
				mcpResults.push(await (runtime as any).requestPiTool(binding, { id: "mid-read-1", name: "read", arguments: { path: "/tmp/img_6.jpg" } }));
				mcpResults.push(await (runtime as any).requestPiTool(binding, { id: "mid-read-2", name: "read", arguments: { path: "/tmp/img_7.jpg" } }));
				options.handlers.onUpdate({
					sessionId: id,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE_BOTH_READS" } },
				});
				return { stopReason: "end_turn" };
			},
			async close() { if (!process.alive) return; process.alive = false; exit.resolve({ code: 0 }); },
		};
		connections.push(connection);
		return connection;
	}, "yolo");

	async function runStep(messages: any[]) {
		const events: any[] = [];
		for await (const event of runtime.stream(model as any, { messages, tools: [readTool] as any }, { sessionId: "mid-turn-read" }).stream) {
			events.push(structuredClone(event));
		}
		const error = events.find((event) => event.type === "error");
		if (error) throw new Error(error.error.errorMessage);
		return events.find((event) => event.type === "done")?.message;
	}

	const readMsg = (id: string, img: string) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [text(`Read image file [image/jpeg] (${img})`), image(img)],
		isError: false,
	});

	try {
		// Start with 5 historical images in context (at OMP's default cap of 5).
		const initial: any[] = [
			user("Inspect and compare the new grids"),
			readMsg("old-1", "IMG_1"),
			readMsg("old-2", "IMG_2"),
			readMsg("old-3", "IMG_3"),
			readMsg("old-4", "IMG_4"),
			readMsg("old-5", "IMG_5"),
		];
		// First step yields toolCall for /tmp/img_6.jpg.
		const call1Msg = await runStep(initial);
		const tc1 = call1Msg.content.find((block: any) => block.type === "toolCall");
		assert.ok(tc1, "first step must yield a bridged read tool call");
		const asst1 = { role: "assistant", provider: model.provider, model: model.id, content: call1Msg.content.map((b: any) => ({ ...b })) };

		// OMP appends toolResult with IMG_6 and evicts old-1 using `[1 image omitted: provider image limit]`.
		const afterRead1 = [...clampCounted(initial, 1), asst1, readMsg(tc1.id, "IMG_6")];
		const call2Msg = await runStep(afterRead1);
		const tc2 = call2Msg.content.find((block: any) => block.type === "toolCall");
		assert.ok(tc2, "second step must yield the second bridged read tool call on the same warm session");
		assert.equal(connections.length, 1, "first mid-turn image eviction must not rebuild the ACP session");
		assert.equal(cancelCount, 0, "warm ACP turn must not be canceled");

		// OMP appends toolResult with IMG_7 and evicts old-2 using `[1 image omitted: provider image limit]`.
		const asst2 = { role: "assistant", provider: model.provider, model: model.id, content: call2Msg.content.map((b: any) => ({ ...b })) };
		const afterRead2 = [...clampCounted(afterRead1, 1), asst2, readMsg(tc2.id, "IMG_7")];
		const finalMsg = await runStep(afterRead2);

		assert.equal(connections.length, 1, "second consecutive mid-turn image eviction must stay on the same warm session");
		assert.equal(connections[0].prompts.length, 1, "both reads must complete inside the single warm ACP prompt");
		assert.equal(cancelCount, 0);
		assert.equal(mcpResults.length, 2);
		assert.equal(mcpResults[0].content.some((b: any) => b.type === "image" && b.data === "IMG_6"), true);
		assert.equal(mcpResults[1].content.some((b: any) => b.type === "image" && b.data === "IMG_7"), true);
		assert.equal(finalMsg.content.map((b: any) => b.text).join(""), "DONE_BOTH_READS");
	} finally {
		await runtime.close();
	}
});

// OMP 19.4+ runs composer prediction and titles as side turns over the same
// clamped history, so the side (shadow) session must survive an eviction too.
test("side turns stay on one warm shadow session across OMP 19.4+ counted image evictions", async () => {
	const model = {
		id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
		contextWindow: 1_048_576, maxTokens: 65_536, reasoning: false, input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
	const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Gemini 4 Neon" }] };
	const connections: any[] = [];
	const runtime = new AntigravityRuntime((options: any) => {
		const exit = Promise.withResolvers<any>();
		const process = { alive: true, exited: exit.promise };
		let id = randomUUID();
		const prompts: any[] = [];
		const connection = {
			process, prompts,
			async initialize() { return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true, image: true } } }; },
			async newSession() { id = randomUUID(); return { sessionId: id, modes, models }; },
			getSessionState() { return { modes, models }; },
			async prompt(request: any) {
				prompts.push(structuredClone(request));
				options.handlers.onUpdate({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PREDICTION" } } });
				return { stopReason: "end_turn" };
			},
			async close() { if (!process.alive) return; process.alive = false; exit.resolve({ code: 0 }); },
		};
		connections.push(connection);
		return connection;
	}, "yolo");
	const readMsg = (n: number) => ({
		role: "toolResult", toolCallId: `read-${n}`, toolName: "read",
		content: [text(`Read image file ${n}`), image(`IMG_${n}`)], isError: false,
	});
	async function side(history: any[], nonce: string) {
		const messages = [...history,
			{ role: "developer", content: "Ephemeral side-channel turn; tools are not available this turn." },
			user(`<btw>\nQuestion:\nPredict next (${nonce})\n</btw>`)];
		const events: any[] = [];
		for await (const event of runtime.stream(model as any, { messages, tools: [] },
			{ sessionId: `side-evict:side:conversation:btw:${nonce}:0`, parentSessionId: "side-evict" } as any).stream) events.push(event);
		const error = events.find((event) => event.type === "error");
		if (error) throw new Error(error.error.errorMessage);
	}

	try {
		const base: any[] = [user("Inspect these"), readMsg(1), readMsg(2), readMsg(3), readMsg(4), readMsg(5)];
		await side(base, "a");
		// The 6th image arrives; OMP evicts the oldest with `[1 image omitted: provider image limit]`.
		const grown = [...clampCounted(base, 1), readMsg(6)];
		await side(grown, "b");
		assert.equal(connections.length, 1, "a counted eviction must keep the warm shadow session");
		assert.equal(connections[0].prompts.length, 2);
		const delta = JSON.stringify(connections[0].prompts[1]);
		assert.match(delta, /Read image file 6/);
		assert.doesNotMatch(delta, /Read image file 1|Read image file 2/, "the delta must not replay absorbed history");

		// A real edit to absorbed history still rebuilds the shadow.
		const edited = [user("Inspect these, edited"), ...grown.slice(1)];
		await side(edited, "c");
		assert.equal(connections.length, 2, "a text edit must still rebuild the shadow");
	} finally {
		await runtime.close();
	}
});

test("a counted note with an unexpected count is stale and fails closed", () => {
	// Mixed message evicted across turns: OMP clamps the original each time, so
	// the note always counts every image dropped from it so far.
	const mixedRaw = [user([text("Batch"), image("A"), image("B"), image("C")])];
	const mixedCp = captureImageHistoryCheckpoint(clampCounted(mixedRaw, 1), fingerprint);
	assert.ok(mixedCp);
	const official = clampCounted(mixedRaw, 2);
	assert.equal(matchesImageHistoryCheckpoint(mixedCp, official, fingerprint), true);
	const staleMixed = [user([text("Batch"), image("C"), text("[1 image omitted: provider image limit]")])];
	assert.equal(matchesImageHistoryCheckpoint(mixedCp, staleMixed, fingerprint), false);
	// A note whose count matches neither the new nor the cumulative drop.
	const overMixed = [user([text("Batch"), image("C"), text("[3 images omitted: provider image limit]")])];
	assert.equal(matchesImageHistoryCheckpoint(mixedCp, overMixed, fingerprint), false);
	// A counted note dropped from a message that carried one is not an 18.x drop.
	const unmarkedAfterNote = [user([text("Batch"), image("C")])];
	assert.equal(matchesImageHistoryCheckpoint(mixedCp, unmarkedAfterNote, fingerprint), false);

	// Image-only message: once only the note would remain, OMP substitutes the
	// empty-message marker; a leftover counted note is stale.
	const imageOnlyRaw = [user([image("A"), image("B"), image("C")])];
	const imageOnlyCp = captureImageHistoryCheckpoint(clampCounted(imageOnlyRaw, 1), fingerprint);
	assert.ok(imageOnlyCp);
	assert.equal(matchesImageHistoryCheckpoint(imageOnlyCp, clampCounted(imageOnlyRaw, 3), fingerprint), true);
	assert.equal(matchesImageHistoryCheckpoint(imageOnlyCp,
		[user([text("[1 image omitted: provider image limit]")])], fingerprint), false);
	assert.equal(matchesImageHistoryCheckpoint(imageOnlyCp,
		[user([text("[2 images omitted: provider image limit]")])], fingerprint), false);

	// The marker-free OMP 18.x unmarked drop keeps its fallback.
	const legacyCp = captureImageHistoryCheckpoint(mixedRaw, fingerprint);
	assert.equal(matchesImageHistoryCheckpoint(legacyCp, clamp(mixedRaw, 2), fingerprint), true);
});

test("acceptUnchanged matches the checkpoint's own history but no other transform", () => {
	const messages = [user([text("Q1"), image("A")]), { role: "assistant", content: [text("A1")] }];
	const checkpoint = captureImageHistoryCheckpoint(messages, fingerprint);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, messages, fingerprint), false);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, messages, fingerprint, { acceptUnchanged: true }), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint, clampCounted(messages, 1), fingerprint, { acceptUnchanged: true }), true);
	assert.equal(matchesImageHistoryCheckpoint(checkpoint,
		[user([text("Q1 edited"), image("A")]), messages[1]], fingerprint, { acceptUnchanged: true }), false);
});

// The no-eviction run is the control: the queued scenario itself stays warm,
// so any rebuild with an eviction comes from the rebase.
for (const drops of [0, 1]) test(`an older queued turn stays warm behind a newer queued turn (${drops} evicted)`, { timeout: 10_000 }, async () => {
	const model = {
		id: "gemini-4-neon", name: "Gemini 4 Neon", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
		contextWindow: 1_048_576, maxTokens: 65_536, reasoning: false, input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
	const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Gemini 4 Neon" }] };
	const previousMode = process.env.OMP_ACP_STEER_MODE;
	process.env.OMP_ACP_STEER_MODE = "queue";
	const connections: any[] = [];
	const held = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	const runtime = new AntigravityRuntime((options: any) => {
		const exit = Promise.withResolvers<any>();
		const process = { alive: true, exited: exit.promise };
		let id = randomUUID();
		const prompts: any[] = [];
		let muted = false;
		const connection = {
			process, prompts,
			async initialize() {
				return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true, image: true } } };
			},
			async newSession() { id = randomUUID(); return { sessionId: id, modes, models }; },
			getSessionState() { return { modes, models }; },
			async cancel() {},
			// Mirrors TierConnection: a queued steer mutes the active turn's chunks.
			muteSteerChunks() { muted = true; },
			async prompt(request: any) {
				prompts.push(structuredClone(request));
				const payload = JSON.stringify(request);
				if (payload.includes("HOLD_ME")) { reached.resolve(); await held.promise; }
				// The older queued request answers silently, so the newer queued
				// request that lacks its answer is still a valid continuation.
				if (!muted && !payload.includes("SILENT_ME")) {
					options.handlers.onUpdate({ sessionId: id, update: {
						sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ANSWER_${prompts.length}` } } });
				}
				muted = false;
				return { stopReason: "end_turn" };
			},
			async close() { if (!process.alive) return; process.alive = false; exit.resolve({ code: 0 }); },
		};
		connections.push(connection);
		return connection;
	}, "yolo");
	// The runtime enqueues a request with `queues.set` right before it waits on
	// the turn ahead, so resolving there is an exact "queued" signal.
	const queued: Array<PromiseWithResolvers<void>> = [];
	(runtime as any).queues = new (class extends Map<string, Promise<void>> {
		override set(key: string, value: Promise<void>) {
			super.set(key, value);
			queued.shift()?.resolve();
			return this;
		}
	})();
	function nextQueued(): Promise<void> {
		const signal = Promise.withResolvers<void>();
		queued.push(signal);
		return signal.promise;
	}
	async function turn(messages: any[]) {
		const events: any[] = [];
		for await (const event of runtime.stream(model as any, { messages, tools: [] }, { sessionId: "queued-evict" }).stream) {
			events.push(structuredClone(event));
		}
		const error = events.find((event) => event.type === "error");
		if (error) throw new Error(error.error.errorMessage);
		return events.find((event) => event.type === "done")?.message;
	}

	try {
		const base: any[] = [user("START"), ...[1, 2, 3, 4].map((n) => user([text(`Q${n}`), image(`IMG_${n}`)]))];
		const first = await turn(base);
		const asst = { role: "assistant", provider: model.provider, model: model.id, content: first.content.map((b: any) => ({ ...b })) };
		// The active turn carries the fifth image, at OMP's default budget.
		const active = [...base, asst, user([text("HOLD_ME"), image("IMG_5")])];
		const activeDone = turn(active);
		await reached.promise;
		// An older queued request still sees the pre-eviction history ...
		const older = [...active, user("SILENT_ME")];
		const olderQueued = nextQueued();
		const olderDone = turn(older);
		await olderQueued;
		// ... while a newer one carries a sixth image; with `drops`, OMP evicts IMG_1.
		const newer = clampCounted([...older, user([text("Q6"), image("IMG_6")])], drops);
		const newerQueued = nextQueued();
		const newerDone = turn(newer);
		await newerQueued;
		held.resolve();
		await Promise.all([activeDone, olderDone, newerDone]);

		assert.equal(connections.length, 1, "neither queued turn may cold-rebuild the ACP session");
		const prompts = connections[0].prompts.map((request: any) => JSON.stringify(request));
		assert.equal(prompts.length, 4);
		assert.match(prompts[2], /SILENT_ME/);
		assert.match(prompts[3], /Q6/);
		for (const prompt of prompts.slice(2)) assert.doesNotMatch(prompt, /START|IMG_1/, "no history replay");
	} finally {
		if (previousMode === undefined) delete process.env.OMP_ACP_STEER_MODE;
		else process.env.OMP_ACP_STEER_MODE = previousMode;
		await runtime.close();
	}
});
