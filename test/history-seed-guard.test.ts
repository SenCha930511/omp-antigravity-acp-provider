import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { inspect } from "node:util";

import { AcpFailure, classifyAcpFailure } from "../extension/acp-errors.ts";
import { AntigravityAcpError } from "../extension/runtime/acp/errors.ts";
import { HistorySeedError, HistorySeedGuard, resolveSeedTimeouts, type HistorySeedFailureCode } from "../extension/runtime/history-seed.ts";
import { quotaExhaustion } from "../extension/usage-accounting.ts";

function clock(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	return (ms: number) => t.mock.timers.tick(ms);
}

interface PendingStep {
	readonly child: AbortSignal;
	readonly result: Promise<{ value: string } | { error: unknown }>;
	readonly resolve: (value: string) => void;
	readonly reject: (error: unknown) => void;
}

// The request deliberately does not resolve on abort: the guard must reject
// promptly even if the transport has not finished handling cancellation.
function start(guard: HistorySeedGuard): PendingStep {
	const request = Promise.withResolvers<string>();
	let child!: AbortSignal;
	const result = guard.run((signal) => {
		child = signal;
		return request.promise;
	}).then((value) => ({ value }), (error: unknown) => ({ error }));
	return { child, result, resolve: request.resolve, reject: request.reject };
}

async function failure(step: PendingStep, code: HistorySeedFailureCode) {
	const outcome = await Promise.race([step.result, setImmediate()]);
	assert.ok(outcome && "error" in outcome && outcome.error instanceof HistorySeedError, `Expected a guard failure (${code})`);
	assert.equal(outcome.error.code, code);
	assert.equal(step.child.aborted, true);
	return outcome.error;
}

test("thought progress allows a hidden step to acknowledge after the default idle budget", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard(undefined, { routeKind: "shadow", stepIndex: 2, stepCount: 3, stepBytes: 185_000 });
	const step = start(guard);
	for (const thought of ["one", "two", "three"]) {
		tick(30_000);
		guard.noteThought(thought);
	}
	tick(10_000);
	guard.appendText(" OK\n");
	step.resolve("end_turn");
	assert.deepEqual(await step.result, { value: "end_turn" });
	guard.assertAcknowledged();
	assert.deepEqual(guard.snapshot(), {
		routeKind: "shadow", stepIndex: 2, stepCount: 3, stepBytes: 185_000,
		phase: "text", elapsedMs: 100_000, idleMs: 0,
		thoughtChunks: 3, thoughtChars: 11, textChunks: 1, textChars: 4, activityEvents: 0,
	});
});

test("a thinking stall fails exactly one idle budget after progress, without exposing thought text", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard(undefined, { stepIndex: 1, stepCount: 2 });
	const step = start(guard);
	tick(20_000);
	guard.noteThought("private-thought-marker");
	tick(59_999);
	assert.equal(step.child.aborted, false);
	guard.noteThought("");
	guard.noteThought(undefined as unknown as string);
	tick(1);
	const error = await failure(step, "idle_timeout");
	assert.match(error.message, /step 1\/2.*acknowledgement deadline.*thinking/);
	assert.equal(error.snapshot.phase, "thinking");
	assert.equal(error.snapshot.elapsedMs, 80_000);
	assert.equal(error.snapshot.idleMs, 60_000);
	assert.equal(error.snapshot.thoughtChunks, 1);
	assert.doesNotMatch(inspect(error), /private-thought-marker/);
});

test("continuous thought cannot extend the default hard step deadline", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard(undefined, { stepIndex: 2, stepCount: 4 });
	const step = start(guard);
	for (let index = 0; index < 8; index++) {
		tick(20_000);
		guard.noteThought("thinking");
	}
	tick(19_999);
	assert.equal(step.child.aborted, false);
	tick(1);
	const error = await failure(step, "step_deadline");
	assert.match(error.message, /step 2\/4.*acknowledgement deadline.*thoughtChunks: 8/);
	assert.equal(error.snapshot.elapsedMs, 180_000);
	assert.equal(error.snapshot.idleMs, 20_000);
});

test("usage or retry activity renews the idle timeout without changing phase or moving the hard cap", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	for (let index = 0; index < 4; index++) {
		tick(40_000);
		guard.noteActivity();
	}
	tick(19_999);
	assert.equal(step.child.aborted, false);
	tick(1);
	const { snapshot } = await failure(step, "step_deadline");
	assert.equal(snapshot.phase, "waiting-first-update");
	assert.equal(snapshot.activityEvents, 4);
	assert.equal(snapshot.elapsedMs, 180_000);
	assert.equal(snapshot.idleMs, 20_000);
});

test("split OK and trailing whitespace renew the idle timeout, with a 64-character ACK limit", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	tick(55_000);
	guard.appendText("O");
	tick(55_000);
	guard.appendText("K");
	tick(55_000);
	guard.appendText(" ".repeat(62));
	tick(14_999);
	assert.equal(step.child.aborted, false);
	step.resolve("end_turn");
	assert.deepEqual(await step.result, { value: "end_turn" });
	guard.assertAcknowledged();
});

test("small whitespace, empty and non-text updates do not keep a silent step alive", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	guard.appendText(" ".repeat(54));
	tick(30_000);
	guard.appendText(" ".repeat(10));
	guard.appendText("");
	guard.appendText(undefined as unknown as string);
	tick(29_999);
	assert.equal(step.child.aborted, false);
	tick(1);
	const { snapshot } = await failure(step, "idle_timeout");
	assert.equal(snapshot.phase, "waiting-first-update");
	assert.equal(snapshot.idleMs, 60_000);
	assert.equal(snapshot.textChunks, 0);
});

test("a silent start (server-side compaction) is bounded only by the hard cap, then acknowledges", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard(undefined, { stepIndex: 7, stepCount: 7 });
	const step = start(guard);
	tick(90_000);
	assert.equal(step.child.aborted, false);
	guard.appendText("OK");
	step.resolve("end_turn");
	assert.deepEqual(await step.result, { value: "end_turn" });
	guard.assertAcknowledged();
	assert.equal(guard.snapshot().elapsedMs, 90_000);
});

test("after the first update, a stall still fails one idle budget later", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	tick(100_000);
	guard.appendText("O");
	tick(59_999);
	assert.equal(step.child.aborted, false);
	tick(1);
	const { snapshot } = await failure(step, "idle_timeout");
	assert.equal(snapshot.phase, "text");
	assert.equal(snapshot.elapsedMs, 160_000);
});

for (const [description, delta, phase] of [
	["private reply prose", "Sure, let me share this private-output-marker", "text"],
	["a near-OK reply", "OKAY", "text"],
	["an oversized whitespace-only reply", " ".repeat(65), "waiting-first-update"],
	["an oversized whitespace-padded OK", `OK${" ".repeat(63)}`, "text"],
] as const) {
	test(`${description} is rejected immediately as non-OK`, async (t) => {
		clock(t);
		const guard = new HistorySeedGuard(undefined, { stepIndex: 2, stepCount: 2 });
		const step = start(guard);
		guard.appendText(delta);
		const error = await failure(step, "non_ok");
		assert.match(error.message, /step 2\/2.*did not acknowledge with OK.*Compact OMP history/);
		assert.equal(error.snapshot.phase, phase);
		assert.equal(error.snapshot.elapsedMs, 0);
		assert.equal(error.snapshot.textChars, phase === "text" ? delta.length : 0);
		assert.doesNotMatch(inspect(error), /private-output-marker/);
	});
}

// Literal wire fixture, independent of the production quota prefix.
const quotaBanner = "Usage Limit Reached\n\nYou have reached your current quota for this period.";

test("a split CRLF quota banner renews the idle window and preserves its reset timestamp", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	tick(40_000);
	guard.appendText(" \tUsage Limit Reached\r");
	tick(40_000);
	guard.appendText("\n\r\nYou have reached your current quota for this period.");
	tick(40_000);
	guard.appendText(" Your limit will reset in 2 minutes.");
	step.resolve("end_turn");
	assert.deepEqual(await step.result, { value: "end_turn" });
	assert.deepEqual(quotaExhaustion(guard.text, 0), { resetAt: "1970-01-01T00:02:00.000Z" });
});

test("runaway quota-like output fails as soon as the normalized prefix and suffix exceed the grace window", async (t) => {
	clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	guard.appendText(` ${quotaBanner.replaceAll("\n", "\r\n")}${"x".repeat(439)}`);
	assert.equal(step.child.aborted, false);
	guard.appendText("x");
	await failure(step, "non_ok");
	assert.equal(quotaExhaustion(guard.text), undefined);
});

test("a single-line agy warning banner stays within the grace window while multi-line or emoji warnings fail immediately", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	tick(1_000);
	guard.appendText("\n⚠ Individual ");
	tick(1_000);
	guard.appendText("quota reached. Resets in 2h.\n");
	step.resolve("end_turn");
	assert.deepEqual(await step.result, { value: "end_turn" });
	assert.equal(guard.text, "\n⚠ Individual quota reached. Resets in 2h.\n");
	assert.throws(() => guard.assertAcknowledged(), /did not acknowledge with OK/);

	const multiline = new HistorySeedGuard();
	const multiStep = start(multiline);
	multiline.appendText("⚠ Warning\nSecond line of model prose");
	await failure(multiStep, "non_ok");

	const emoji = new HistorySeedGuard();
	const emojiStep = start(emoji);
	emoji.appendText("⚠️ markdown warning");
	await failure(emojiStep, "non_ok");
});
test("late quota evidence remains available without reviving a failed guard or replacing its failure", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	guard.appendText(" ".repeat(65));
	const original = await failure(step, "non_ok");
	tick(1);
	guard.noteThought("ignored thought");
	guard.noteActivity();
	guard.rejectTool();
	guard.appendText(quotaBanner);
	assert.deepEqual(quotaExhaustion(guard.text), {});
	assert.equal(guard.snapshot().thoughtChunks, 0);
	assert.equal(guard.snapshot().activityEvents, 0);
	assert.equal(guard.snapshot().textChunks, 0);
	assert.throws(() => guard.assertAcknowledged(), (error: unknown) => error === original);
});

test("a tool attempt after activity retains the thinking phase and yields its typed failure", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	tick(10_000);
	guard.noteThought("thinking");
	tick(10_000);
	guard.noteActivity();
	guard.rejectTool();
	const { snapshot } = await failure(step, "tool_attempt");
	assert.equal(snapshot.phase, "thinking");
	assert.equal(snapshot.activityEvents, 1);
	assert.equal(snapshot.idleMs, 0);
});

test("ending a prompt without a complete acknowledgement yields a typed non-OK failure", async (t) => {
	clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	guard.appendText("O");
	step.resolve("end_turn");
	assert.deepEqual(await step.result, { value: "end_turn" });
	assert.throws(() => guard.assertAcknowledged(), (error: unknown) =>
		error instanceof HistorySeedError && error.code === "non_ok" && error.snapshot.phase === "text");
});

for (const transportOutcome of ["resolved", "rejected"] as const) {
	test(`timers and parent cancellation no longer affect a ${transportOutcome} request`, async (t) => {
		const tick = clock(t);
		const parent = new AbortController();
		const guard = new HistorySeedGuard(parent.signal);
		const step = start(guard);
		if (transportOutcome === "resolved") {
			step.resolve("end_turn");
			assert.deepEqual(await step.result, { value: "end_turn" });
		} else {
			const error = new Error("transport failure");
			step.reject(error);
			assert.deepEqual(await step.result, { error });
		}
		guard.noteActivity();
		tick(180_000);
		assert.equal(step.child.aborted, false);
		parent.abort();
		guard.dispose();
		assert.equal(step.child.aborted, false);
	});
}

test("a duplicate run cannot disturb the active request, and disposal produces a typed failure", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard();
	const step = start(guard);
	await assert.rejects(guard.run(() => Promise.resolve("second request")), (error: unknown) =>
		error instanceof HistorySeedError && error.code === "already_started" && /already started/.test(error.message));
	assert.equal(step.child.aborted, false);
	tick(5);
	guard.dispose();
	const { snapshot } = await failure(step, "disposed");
	assert.equal(snapshot.elapsedMs, 5);
});

test("numeric construction keeps the legacy single deadline even with recent progress", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard(undefined, 17);
	const step = start(guard);
	tick(16);
	guard.appendText("O");
	assert.equal(step.child.aborted, false);
	tick(1);
	const { snapshot } = await failure(step, "step_deadline");
	assert.equal(snapshot.elapsedMs, 17);
	assert.equal(snapshot.idleMs, 1);
});

test("object construction can raise the implicit hard cap to the configured idle budget", async (t) => {
	const tick = clock(t);
	const guard = new HistorySeedGuard(undefined, { idleTimeoutMs: 200_000 });
	const step = start(guard);
	tick(180_000);
	guard.noteActivity();
	assert.equal(step.child.aborted, false);
	tick(20_000);
	const { snapshot } = await failure(step, "step_deadline");
	assert.equal(snapshot.elapsedMs, 200_000);
});

test("explicit object timeouts and the supplied clock govern deadlines and diagnostics", async (t) => {
	const tick = clock(t);
	let now = 10_000;
	const guard = new HistorySeedGuard(undefined, { idleTimeoutMs: 10, maxStepTimeoutMs: 18, now: () => now });
	const step = start(guard);
	tick(9);
	now = 10_012;
	guard.noteThought("progress");
	tick(8);
	assert.equal(step.child.aborted, false);
	now = 10_024;
	tick(1);
	const { snapshot } = await failure(step, "step_deadline");
	assert.equal(snapshot.elapsedMs, 24);
	assert.equal(snapshot.idleMs, 12);
});

test("constructor rejects invalid timer widths and inverted deadlines before any request", () => {
	for (const invalid of [0, -1, 1.5, Number.NaN, Infinity, 2_147_483_648]) {
		assert.throws(() => new HistorySeedGuard(undefined, invalid), RangeError);
		assert.throws(() => new HistorySeedGuard(undefined, { idleTimeoutMs: invalid }), RangeError);
		assert.throws(() => new HistorySeedGuard(undefined, { maxStepTimeoutMs: invalid }), RangeError);
	}
	assert.throws(() => new HistorySeedGuard(undefined, { idleTimeoutMs: 2, maxStepTimeoutMs: 1 }), RangeError);
});

const IDLE_ENV = "OMP_ACP_SEED_IDLE_TIMEOUT_MS";
const MAX_ENV = "OMP_ACP_SEED_MAX_TIMEOUT_MS";

test("seed timeout configuration defaults independently and accepts inclusive bounded millisecond values", () => {
	assert.deepEqual(resolveSeedTimeouts({}), { idleTimeoutMs: 60_000, maxStepTimeoutMs: 180_000 });
	assert.deepEqual(resolveSeedTimeouts({ [IDLE_ENV]: "1000", [MAX_ENV]: "2147483647" }), {
		idleTimeoutMs: 1_000, maxStepTimeoutMs: 2_147_483_647,
	});
	assert.deepEqual(resolveSeedTimeouts({ [IDLE_ENV]: "190000" }), { idleTimeoutMs: 190_000, maxStepTimeoutMs: 190_000 });
	assert.deepEqual(resolveSeedTimeouts({ [MAX_ENV]: "60000" }), { idleTimeoutMs: 60_000, maxStepTimeoutMs: 60_000 });
});

test("malformed or conflicting seed timeout settings are private, non-retryable protocol failures", () => {
	const expectInvalid = (env: NodeJS.ProcessEnv, variable: string) => {
		assert.throws(() => resolveSeedTimeouts(env), (error: unknown) => {
			assert.ok(error instanceof AntigravityAcpError);
			assert.equal(error.code, "invalid_input");
			assert.ok(error.message.includes(variable));
			assert.doesNotMatch(inspect(error), /private-config-marker/);
			const classified = classifyAcpFailure(error);
			assert.ok(classified instanceof AcpFailure);
			assert.equal(classified.code, "protocol");
			return true;
		});
	};
	for (const variable of [IDLE_ENV, MAX_ENV]) {
		for (const invalid of ["", "999", "1000.5", "Infinity", "2147483648", "1000private-config-marker"]) {
			expectInvalid({ [variable]: invalid }, variable);
		}
	}
	expectInvalid({ [MAX_ENV]: "59999" }, MAX_ENV);
	expectInvalid({ [IDLE_ENV]: "180001", [MAX_ENV]: "180000" }, MAX_ENV);
});
