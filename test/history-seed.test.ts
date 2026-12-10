import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { OmpAssistantMessage } from "../extension/runtime/stream/pi-events.ts";
import type { OmpSessionContinuity } from "../extension/runtime/runtime.ts";
import { OmpSessionLifecycle } from "../extension/omp-session-lifecycle.ts";
import type { AgentNoticeCapture } from "../extension/agent-notices.ts";
import { Diagnostics, instrumentRuntime } from "../extension/diagnostics.ts";

import { HistorySeedError, HistorySeedGuard } from "../extension/runtime/history-seed.ts";
import { AcpSessionStore, AntigravityRuntime } from "../extension/runtime.mjs";

const abortable = (signal: AbortSignal): Promise<never> => new Promise((_, reject) => {
	signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

test("an exact trimmed OK acknowledgement passes", () => {
	const guard = new HistorySeedGuard();
	guard.appendText("  OK\n");
	assert.equal(guard.text, "  OK\n");
	guard.assertAcknowledged();
});

test("anything but the exact OK is rejected with a compact-history hint", () => {
	const guard = new HistorySeedGuard();
	guard.appendText("OKAY");
	assert.throws(() => guard.assertAcknowledged(), (error: unknown) =>
		error instanceof HistorySeedError && /did not acknowledge with OK/.test(error.message) &&
		/Compact OMP history/.test(error.message));
	const empty = new HistorySeedGuard();
	assert.throws(() => empty.assertAcknowledged(), HistorySeedError);
	const quotaNotice = new HistorySeedGuard();
	quotaNotice.appendText("Usage Limit Reached\n\nYou have reached your current quota for this period.");
	// The runtime checks quota before this assertion, so the guard stays exact.
	assert.throws(() => quotaNotice.assertAcknowledged(), /did not acknowledge with OK/);
});

test("captured text is bounded", () => {
	const guard = new HistorySeedGuard();
	guard.appendText("x".repeat(5000));
	assert.equal(guard.text.length, 4096);
	guard.appendText("y".repeat(100));
	assert.equal(guard.text.length, 4096);
	assert.equal(guard.text.endsWith("y"), false);
});

test("a tool attempt aborts the in-flight step and fails it", async () => {
	const guard = new HistorySeedGuard();
	let child: AbortSignal | undefined;
	const pending = guard.run((signal) => {
		child = signal;
		return abortable(signal);
	});
	guard.rejectTool();
	await assert.rejects(pending, (error: unknown) =>
		error instanceof HistorySeedError && /requested a tool or permission/.test(error.message));
	assert.equal(child?.aborted, true);
	// The recorded failure survives a later successful-looking reply.
	guard.appendText("OK");
	assert.throws(() => guard.assertAcknowledged(), /requested a tool or permission/);
});

test("a step that never answers waits for the hard step deadline, not the idle budget", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const guard = new HistorySeedGuard();
	let aborted = false;
	const pending = guard.run((signal) => {
		signal.addEventListener("abort", () => { aborted = true; }, { once: true });
		return abortable(signal);
	});
	t.mock.timers.tick(179_999);
	assert.equal(aborted, false, "server-side compaction sends no update, so the idle budget must not apply yet");
	t.mock.timers.tick(1);
	await assert.rejects(pending, (error: unknown) =>
		error instanceof HistorySeedError && /step acknowledgement deadline.*waiting-first-update/.test(error.message));
	assert.equal(aborted, true);
});

test("a parent abort keeps its exact reason and aborts the child", async () => {
	const controller = new AbortController();
	const guard = new HistorySeedGuard(controller.signal);
	const reason = new Error("user cancelled during seed step");
	let child: AbortSignal | undefined;
	const pending = guard.run((signal) => {
		child = signal;
		return abortable(signal);
	});
	controller.abort(reason);
	await assert.rejects(pending, (error: unknown) => error === reason);
	assert.equal(child?.aborted, true);
	assert.equal(child?.reason, reason);
});

test("an already aborted parent never starts the request", async () => {
	const controller = new AbortController();
	const reason = new Error("cancelled before the seed");
	controller.abort(reason);
	const guard = new HistorySeedGuard(controller.signal);
	let started = false;
	await assert.rejects(guard.run(() => { started = true; return Promise.resolve("OK"); }), (error: unknown) => error === reason);
	assert.equal(started, false);
});

test("disposal rejects the in-flight step and aborts it", async () => {
	const guard = new HistorySeedGuard();
	let child: AbortSignal | undefined;
	const pending = guard.run((signal) => {
		child = signal;
		return abortable(signal);
	});
	guard.dispose();
	await assert.rejects(pending, (error: unknown) =>
		error instanceof HistorySeedError && /guard was disposed/.test(error.message));
	assert.equal(child?.aborted, true);
	// A disposed guard accepts no new step and no more text.
	guard.appendText("OK");
	assert.equal(guard.text, "");
	await assert.rejects(guard.run(() => Promise.resolve("OK")), /guard was disposed/);
});

test("a guard runs exactly one step", async () => {
	const guard = new HistorySeedGuard();
	assert.equal(await guard.run(() => Promise.resolve("value")), "value");
	await assert.rejects(guard.run(() => Promise.resolve("again")), /already started/);
});

// A history large enough that OMP must replay it through hidden seed steps.
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
const SEEDED = [
	user("HISTORY_PART_ONE_" + "a".repeat(120_000)),
	user("HISTORY_PART_TWO_" + "b".repeat(120_000)),
	user("FINAL_QUESTION"),
];
const lastText = (request: any): string => request.prompt
	.filter((block: any) => block.type === "text").map((block: any) => block.text).join("\n");

interface SeedPeer {
	update(update: SessionNotification["update"]): void;
	text(text: string): void;
	retry(): void;
	hiddenTool(): void;
	capture(evidence: Partial<AgentNoticeCapture>): void;
}

function fixture(history = SEEDED, coldLimit?: number, store?: AcpSessionStore) {
	const model = { id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
		contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	if (coldLimit !== undefined) Object.assign(model, { ompContextPolicy: { maxColdSeedSteps: coldLimit } });
	const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
	const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };
	const connections: any[] = [];
	const actions: Array<string | ((peer: SeedPeer) => void)> = [];
	const runtime = new AntigravityRuntime((options: any) => {
		const exit = Promise.withResolvers<any>();
		const process = { alive: true, exited: exit.promise };
		let id = randomUUID();
		let evidence: Partial<AgentNoticeCapture> | undefined;
		const update = (update: SessionNotification["update"]) => options.handlers.onUpdate({ sessionId: id, update });
		const connection: any = {
			process, prompts: [], toolResults: [],
			...(coldLimit === undefined ? {} : {
				toolRouting: { nativeTools: "prefer", channel: "system-append" },
				setOmpSystemInstructions(text: string) { connection.instructions = text; },
			}),
			async initialize() {
				return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { embeddedContext: true } } };
			},
			async newSession() { id = randomUUID(); return { sessionId: id, modes, models }; },
			getSessionState() { return { modes, models }; },
			consumeNoticeCapture() {
				const captured = evidence;
				evidence = undefined;
				return captured;
			},
			async prompt(request: any) {
				connection.prompts.push(structuredClone(request));
				const seed = lastText(request).endsWith("Reply only with: OK");
				const action = seed ? actions.shift() : undefined;
				if (typeof action === "function") {
					action({
						update, text: text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
						retry: () => options.handlers.onActivity?.(id),
						hiddenTool: () => options.handlers.onHiddenToolAttempt?.(id),
						capture: value => { evidence = value; },
					});
					return { stopReason: "end_turn" };
				}
				if (action === "tool") {
					options.handlers.onUpdate({ sessionId: id, update: {
						sessionUpdate: "tool_call", toolCallId: "seed-tool", title: "Seed tool", status: "in_progress" } });
					return { stopReason: "end_turn" };
				}
				if (action === "permission") {
					await options.handlers.onPermission({ sessionId: id,
						toolCall: { toolCallId: "seed-permission", title: "Seed permission" },
						options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
					return { stopReason: "end_turn" };
				}
				if (action === "mcp") {
					const binding = [...runtime.resolvedBindings].find((candidate: any) => candidate.session.sessionId === id);
					const result = await runtime.requestPiTool(binding, { id: "seed-mcp", name: "read", arguments: {} });
					connection.toolResults.push(result);
					return { stopReason: "end_turn" };
				}
				if (action === "not-ok") {
					options.handlers.onUpdate({ sessionId: id, update: {
						sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NOT_AN_ACK" } } });
					return { stopReason: "end_turn" };
				}
				options.handlers.onUpdate({ sessionId: id, update: {
					sessionUpdate: "agent_message_chunk", content: { type: "text", text: seed ? "OK" : "FINAL_ANSWER" } } });
				return { stopReason: "end_turn" };
			},
			async close() { if (!process.alive) return; process.alive = false; exit.resolve({ code: 0 }); },
		};
		connections.push(connection);
		return connection;
	}, "yolo", store);
	async function turn(messages = history, ids: { sessionId?: string; parentSessionId?: string;
		instructions?: string; signal?: AbortSignal; continuity?: OmpSessionContinuity } = {}) {
		const events: AssistantMessageEvent[] = [];
		for await (const event of runtime.stream(model as any, { messages, tools: [], systemPrompt: ids.instructions },
			{ sessionId: ids.sessionId ?? "history-seed", parentSessionId: ids.parentSessionId,
				signal: ids.signal, ompSessionContinuity: ids.continuity }).stream) {
			events.push(structuredClone(event));
		}
		const error = events.find(event => event.type === "error");
		if (error?.error) throw Object.assign(new Error(error.error.errorMessage, { cause: error.reason }), {
			requiresCompaction: (error.error as OmpAssistantMessage).errorRequiresCompaction,
		});
		return events.find((event) => event.type === "done")?.message;
	}
	const side = (question: string, sessionId = "history-seed:side:conversation:btw:a:0") => turn([
		...history,
		{ role: "developer", content: "Ephemeral side-channel turn; tools are not available this turn.", timestamp: 9 },
		user(`<btw>\nQuestion:\n${question}\n</btw>`),
	], { sessionId, parentSessionId: "history-seed" });
	return { runtime, connections, actions, turn, side };
}

for (const route of ["main", "shadow"] as const) {
	test(`cold ${route} seed overflow sends nothing and replaces an empty binding only when setup changes`, async () => {
		const f = fixture(SEEDED, 0);
		const ids = route === "main" ? { sessionId: "cold" } : {
			sessionId: "cold:side:conversation:btw:a:0", parentSessionId: "cold",
		};
		const turn = (messages: typeof SEEDED, instructions: string) => f.turn(messages, { ...ids, instructions });
		try {
			for (let i = 0; i < 3; i++) {
				await assert.rejects(turn(SEEDED, "setup A"), { requiresCompaction: true });
				assert.equal(f.connections.length, 1, "repeated rejections reuse the compatible empty session");
				assert.equal(f.connections[0].prompts.length, 0, "not even the first hidden prompt may be sent");
			}
			await assert.rejects(turn(SEEDED, "setup B"), { requiresCompaction: true });
			assert.equal(f.connections[0].process.alive, false);
			assert.equal(f.connections.length, 2);
			assert.equal(f.connections[1].instructions, "setup B");
			assert.equal(f.connections[1].prompts.length, 0);
			await turn([user("fits")], "setup B");
			assert.equal(f.connections.length, 2, "matching instructions must reuse the ready empty session");
			assert.equal(f.connections[1].prompts.length, 1);
		} finally { await f.runtime.close(); }
	});
}

test("a fitting retry aborted before dispatch leaves later cold rebuilds subject to the seed limit", async t => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-cold-retry-"));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const controller = new AbortController();
	let failDispatch = false;
	class Store extends AcpSessionStore {
		override async save(checkpoint: Parameters<AcpSessionStore["save"]>[0]) {
			const retained = await super.save(checkpoint);
			if (failDispatch && checkpoint.ompInFlight) controller.abort();
			return retained;
		}
	}
	const store = new Store(path.join(dir, "sessions.json"));
	const original = fixture(SEEDED, 0, store);
	const next = fixture(SEEDED, 0, store);
	const lifecycle = new OmpSessionLifecycle(async () => {});
	const host = new Map();
	const ticket = lifecycle.capture("cold", host);
	const ids = { sessionId: "cold", continuity: lifecycle.continuity(ticket) };
	try {
		await assert.rejects(original.turn(SEEDED, ids), { requiresCompaction: true });
		failDispatch = true;
		await assert.rejects(original.turn([user("fits")], { ...ids, signal: controller.signal }), /abort|cancel/i);
		assert.ok(original.connections.every(connection => connection.prompts.length === 0));
		await original.runtime.close();
		failDispatch = false;

		await assert.rejects(next.turn(SEEDED, ids), { requiresCompaction: true });
		assert.equal(next.connections.length, 1);
		assert.equal(next.connections[0].prompts.length, 0);
	} finally {
		lifecycle.finish(ticket);
		ticket.scope.close();
		await Promise.all([original.runtime.close(), next.runtime.close()]);
	}
});

const SEED_FAILURES = [
	["tool", /requested a tool or permission/],
	["permission", /requested a tool or permission/],
	["mcp", /requested a tool or permission/],
	["not-ok", /did not acknowledge with OK/],
] as const;

for (const [action, pattern] of SEED_FAILURES) {
	test(`a ${action} attempt fails the seed turn, retires the partial session and rebuilds on retry`, async () => {
		const f = await fixture();
		try {
			f.actions.push(action);
			await assert.rejects(f.turn(), (error: unknown) =>
				pattern.test(String((error as Error).message)) &&
				/Compact OMP history/.test(String((error as Error).message)));
			assert.equal(f.connections.length, 1);
			assert.equal(f.connections[0].process.alive, false, "the unsafe partial session must be retired");
			assert.equal(f.connections[0].prompts.some(request => lastText(request).includes("FINAL_QUESTION")), false,
				"the current user request must never be dispatched to the retired partial session");
			const answer = await f.turn();
			assert.equal(f.connections.length, 2, "the retry must replay on a fresh ACP session");
			assert.match(JSON.stringify(f.connections[1].prompts), /HISTORY_PART_ONE_/);
			assert.match(lastText(f.connections[1].prompts.at(-1)), /FINAL_QUESTION/);
			assert.equal(answer.content.map((block: any) => block.text).join(""), "FINAL_ANSWER");
		} finally {
			await f.runtime.close();
		}
	});
}

test("legitimate seed steps that answer OK complete the turn", async () => {
	const f = await fixture();
	try {
		const answer = await f.turn();
		assert.equal(f.connections.length, 1);
		assert.ok(f.connections[0].prompts.length >= 2, "the history must be seeded before the final request");
		assert.match(lastText(f.connections[0].prompts[0]), /Reply only with: OK/);
		assert.match(lastText(f.connections[0].prompts.at(-1)), /FINAL_QUESTION/);
		assert.equal(answer.content.map((block: any) => block.text).join(""), "FINAL_ANSWER");
	} finally {
		await f.runtime.close();
	}
});

test("shadow seed chunks precede the final side question on one retained ACP session", async () => {
	const f = await fixture();
	try {
		const answer = await f.side("SHADOW_FINAL_QUESTION");
		assert.match(JSON.stringify(answer.content), /FINAL_ANSWER/);
		assert.equal(f.connections.length, 1, "the side turn owns one shadow connection");
		const shadow = f.connections[0];
		assert.ok(shadow.prompts.length >= 2, "the supplied side history must require hidden seeding");
		const firstTurnPrompts = [...shadow.prompts];
		const seeds = firstTurnPrompts.slice(0, -1);
		assert.ok(seeds.every(request => lastText(request).endsWith("Reply only with: OK")));
		assert.ok(seeds.every(request => !lastText(request).includes("SHADOW_FINAL_QUESTION")),
			"no hidden seed may contain the final side question");
		assert.match(JSON.stringify(seeds), /HISTORY_PART_ONE_/);
		assert.match(JSON.stringify(firstTurnPrompts.at(-1)), /HISTORY_PART_TWO_/,
			"the fitting trailing history shares the final payload with the side question");
		assert.match(lastText(firstTurnPrompts.at(-1)), /SHADOW_FINAL_QUESTION/);
		assert.equal(lastText(firstTurnPrompts.at(-1)).endsWith("Reply only with: OK"), false);
		const sessionId = firstTurnPrompts[0].sessionId;

		const next = await f.side("SHADOW_NEXT_QUESTION", "history-seed:side:conversation:btw:b:0");
		assert.match(JSON.stringify(next.content), /FINAL_ANSWER/);
		assert.equal(f.connections.length, 1, "the completed seed must leave a reusable shadow");
		assert.equal(shadow.prompts.length, firstTurnPrompts.length + 1, "the warm side turn sends only its delta");
		assert.ok(shadow.prompts.every(request => request.sessionId === sessionId),
			"all seed, final and warm requests retain the same ACP session");
		assert.match(lastText(shadow.prompts.at(-1)), /SHADOW_NEXT_QUESTION/);
	} finally {
		await f.runtime.close();
	}
});

for (const [action, pattern] of SEED_FAILURES) {
	test(`shadow: a ${action} seed attempt invalidates only the shadow and blocks the final side question`, async () => {
		const f = await fixture();
		try {
			await f.turn();
			const main = f.connections[0];
			const mainPromptCount = main.prompts.length;
			const question = `SHADOW_FAILED_${action}`;
			f.actions.push(action);
			await assert.rejects(f.side(question), (error: unknown) =>
				pattern.test(String((error as Error).message)) &&
				/Compact OMP history/.test(String((error as Error).message)));
			assert.equal(f.connections.length, 2, "the failed side turn creates exactly one shadow");
			const shadow = f.connections[1];
			assert.equal(shadow.process.alive, false, "the unsafe partial shadow must be invalidated");
			assert.ok(shadow.prompts.length > 0, "the failure must occur during a hidden seed step");
			assert.ok(shadow.prompts.every(request => lastText(request).endsWith("Reply only with: OK")));
			assert.doesNotMatch(JSON.stringify(shadow.prompts), new RegExp(question),
				"the final side question must not reach the invalid shadow");
			assert.equal(main.process.alive, true, "a shadow seed failure must not retire the main session");
			assert.equal(main.prompts.length, mainPromptCount, "a shadow seed must never replay into the main transcript");
			assert.doesNotMatch(JSON.stringify(main.prompts), new RegExp(question));
			if (action === "mcp") {
				assert.equal(shadow.toolResults.length, 1);
				assert.equal(shadow.toolResults[0].isError, true, "the seed-time tool call must be discarded, not executed");
			}

			const recovered = await f.side("SHADOW_RECOVERED", "history-seed:side:conversation:btw:b:0");
			assert.match(JSON.stringify(recovered.content), /FINAL_ANSWER/);
			assert.equal(f.connections.length, 3, "recovery must build a fresh shadow rather than reuse the partial session");
			assert.notEqual(f.connections[2].prompts[0].sessionId, shadow.prompts[0].sessionId);
			assert.match(lastText(f.connections[2].prompts.at(-1)), /SHADOW_RECOVERED/);
			assert.equal(main.prompts.length, mainPromptCount, "shadow recovery also leaves the main transcript untouched");
		} finally {
			await f.runtime.close();
		}
	});
}

// Three large history records force two hidden acknowledgements before the request.
const TWO_STEPS = [user("PRIVATE_SEED_" + "界".repeat(40_000)), ...SEEDED];
const QUOTA_CHUNKS = ["Usage Limit Reached\r\n", "\r\nYou have reached your current quota for this period.",
	" Your limit will reset on Nov 12, 2026 01:02 UTC."];

for (const route of ["main", "shadow"] as const) {
	for (const fault of ["non-ok", "silent", "quota"] as const) {
		test(`${route}: ${fault} on step two reports the cause and retries on a fresh session`, async t => {
			t.mock.timers.enable({ apis: ["setTimeout"] });
			const f = fixture(TWO_STEPS);
			const run = () => route === "main" ? f.turn() : f.side("SIDE_REQUEST");
			const diagnostics = new Diagnostics("", true);
			instrumentRuntime(f.runtime, diagnostics);
			try {
				f.actions.push("ok", peer => {
					if (fault === "quota") QUOTA_CHUNKS.forEach(chunk => peer.text(chunk));
					else if (fault === "non-ok") peer.text("PRIVATE_RUNAWAY");
					else t.mock.timers.tick(180_000);
				});
				await assert.rejects(run(), error => {
					assert.ok(error instanceof Error && error.cause === "error", "a seed failure is not a caller cancellation");
					const message = String(error);
					assert.doesNotMatch(message, /PRIVATE_|HISTORY_PART/);
					if (fault === "quota") assert.match(message, /quota exceeded.*2026-11-12T01:02:00\.000Z/i);
					else {
						assert.match(message, /step 2\/2/);
						assert.match(message, fault === "non-ok" ? /did not acknowledge with OK.*phase: text/ : /step acknowledgement deadline.*waiting-first-update/);
					}
					return true;
				});
				const failed = f.connections[0];
				assert.equal(failed.prompts.length, 2);
				assert.ok(failed.prompts.every(p => lastText(p).endsWith("Reply only with: OK")));
				assert.equal(failed.process.alive, false);
				assert.equal(diagnostics.status().stages["history.seed.step"].count, 2);
				const answer = await run();
				assert.match(JSON.stringify(answer.content), /FINAL_ANSWER/);
				const recovered = f.connections[1].prompts;
				assert.notEqual(recovered[0].sessionId, failed.prompts[0].sessionId);
				assert.deepEqual(recovered.slice(0, 2).map(p => p.prompt), failed.prompts.map(p => p.prompt));
			} finally { await f.runtime.close(); }
		});
	}
}

// The official runtime compacts a ~500k-token context server-side before it
// answers, silently, for 60-80 seconds. A seed step on that turn must survive
// the silence and keep the session.
for (const route of ["main", "shadow"] as const) {
	test(`${route}: a seed step silent through server-side compaction still acknowledges on the same session`, async t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const f = fixture(TWO_STEPS);
		const run = () => route === "main" ? f.turn() : f.side("SIDE_REQUEST");
		try {
			f.actions.push("ok", peer => {
				t.mock.timers.tick(90_000);
				peer.text("OK");
			});
			const answer = await run();
			assert.match(JSON.stringify(answer.content), /FINAL_ANSWER/);
			assert.equal(f.connections.length, 1, "the compacting seed must not retire its session");
			assert.equal(f.connections[0].process.alive, true);
		} finally { await f.runtime.close(); }
	});
}

test("hidden progress keeps the idle window open and traces counts, not content", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = fixture();
	const previous = process.env.OMP_ACP_TRACE;
	const stderr = t.mock.method(console, "error", () => {});
	try {
		process.env.OMP_ACP_TRACE = "1";
		f.actions.push(peer => {
			t.mock.timers.tick(40_000);
			peer.retry();
			t.mock.timers.tick(40_000);
			peer.update({ sessionUpdate: "usage_update", used: 1000, size: 10000 });
			t.mock.timers.tick(40_000);
			peer.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE_THOUGHT" } });
			t.mock.timers.tick(40_000);
			peer.text("OK");
		});
		const answer = await f.turn();
		assert.deepEqual(answer.content.map((block: { text?: string }) => block.text), ["FINAL_ANSWER"]);
		const lines = stderr.mock.calls.map(c => c.arguments.join(" ")).filter(s => s.startsWith("[ACP seed] "));
		assert.equal(lines.length, 1);
		const trace = JSON.parse(lines[0].slice("[ACP seed] ".length));
		assert.equal(trace.outcome, "ok");
		assert.equal(trace.routeKind, "main");
		assert.equal(trace.phase, "text");
		assert.equal(trace.thoughtChunks, 1);
		assert.equal(trace.activityEvents, 2);
		assert.ok(trace.stepBytes > 120_000, "includes embedded resource as well as ACK instruction bytes");
		assert.ok(!lines[0].includes(f.connections[0].prompts[0].sessionId));
		assert.doesNotMatch(lines[0], /PRIVATE_THOUGHT|HISTORY_PART|FINAL_QUESTION/);
	} finally {
		if (previous === undefined) delete process.env.OMP_ACP_TRACE;
		else process.env.OMP_ACP_TRACE = previous;
		await f.runtime.close();
	}
});

test("invalid seed timeouts stop before the first hidden prompt", async () => {
	const previous = process.env.OMP_ACP_SEED_IDLE_TIMEOUT_MS;
	const f = fixture();
	try {
		process.env.OMP_ACP_SEED_IDLE_TIMEOUT_MS = "1";
		await assert.rejects(f.turn(), /OMP_ACP_SEED_IDLE_TIMEOUT_MS/);
		assert.equal(f.connections[0].prompts.length, 0);
	} finally {
		if (previous === undefined) delete process.env.OMP_ACP_SEED_IDLE_TIMEOUT_MS;
		else process.env.OMP_ACP_SEED_IDLE_TIMEOUT_MS = previous;
		await f.runtime.close();
	}
});

for (const [source, expected] of [
	["terminal", /own error banner/],
	["refused", /quota exceeded/i],
	["transient", /step acknowledgement deadline/],
	["quota-then-stall", /quota exceeded.*2026-11-12T01:02:00\.000Z/i],
	["suppressed-tool", /requested a tool or permission/],
] as const) {
	test(`a failed prompt reports ${source} with its proper precedence`, async t => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const f = fixture();
		try {
			f.actions.push(peer => {
				if (source === "quota-then-stall") {
					peer.capture({ apiDetail: "⚠ API error (attempt 1): 503" });
					QUOTA_CHUNKS.forEach(chunk => peer.text(chunk));
				}
				if (source === "terminal") peer.capture({ terminal: "⚠ Agent execution terminated due to error." });
				if (source === "transient") peer.capture({ apiDetail: "⚠ API error (attempt 1): 503" });
				if (source === "refused") peer.capture({ refusedDetail: "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted PRIVATE_ECHO" });
				if (source === "suppressed-tool") peer.hiddenTool();
				if (source === "refused") peer.text("PRIVATE_RUNAWAY");
				else t.mock.timers.tick(180_000);
			});
			await assert.rejects(f.turn(), error => {
				assert.match(String(error), expected);
				assert.doesNotMatch(String(error), /PRIVATE_ECHO|PRIVATE_RUNAWAY/);
				return true;
			});
		} finally { await f.runtime.close(); }
	});
}

test("agy 1.5.27 quota, 404, and unlisted warning banners during seed steps report their real cause instead of non-OK", async () => {
	for (const [label, send, expected] of [
		["captured-individual-quota", (peer: SeedPeer) => {
			peer.capture({ terminal: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h0m0s." });
		}, /Antigravity quota exceeded.*Resets at/i],
		["streamed-individual-quota", (peer: SeedPeer) => {
			peer.text("\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h0m0s.\n");
		}, /Antigravity quota exceeded.*Resets at/i],
		["captured-404", (peer: SeedPeer) => {
			peer.capture({ terminal: "⚠ NOT_FOUND (code 404): Requested entity was not found. PRIVATE_ECHO" });
		}, /history seed step 1\/1 with its own error banner: server error/i],
		["unlisted-warning-banner", (peer: SeedPeer) => {
			peer.text("\n⚠ Future upstream fault 503 service unavailable PRIVATE_ECHO\n");
		}, /history seed step 1\/1 with its own error banner: server error/i],
	] as const) {
		const f = fixture();
		try {
			f.actions.push(peer => {
				send(peer);
				return { stopReason: "end_turn" };
			});
			await assert.rejects(f.turn(), error => {
				const message = String(error);
				assert.match(message, expected, label);
				assert.doesNotMatch(message, /did not acknowledge with OK|Compact OMP history|PRIVATE_ECHO/, label);
				return true;
			});
		} finally { await f.runtime.close(); }
	}
});
