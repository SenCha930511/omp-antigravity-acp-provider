// Hidden history/request seed steps must only acknowledge with OK. Adapted
// from the ldfhhc fork (ldfhhc/omp-antigravity-acp-provider@343f29f, author
// junyu.zhou) and re-derived for this adapter's owned runtime.
//
// A seed step is an adapter-owned prompt that replays part of the conversation
// so a later prompt fits the ACP single-step text budget. Pi cannot answer a
// tool call or a permission prompt during that step, and a looping model must
// not keep the session busy: the first tool/permission attempt, a non-ACK
// reply, an idle stall after the first update, or the hard per-step deadline
// aborts the step. Before any update only the hard deadline applies: the
// official runtime compacts a large context server-side before replying, for
// over a minute and without sending any session update.
// Session-update and MCP callbacks signal failure without throwing, and the
// parent abort reason is propagated unchanged.
// The guard rejects a bridged tool before it is dispatched; a native action the
// official runtime already executed before announcing it cannot be undone.

import { QUOTA_NOTICE_PREFIX } from "../usage-accounting.ts";
import { AntigravityAcpError } from "./acp/errors.ts";

const ACK = "OK";
const TEXT_LIMIT = 4_096;
const WHITESPACE_ONLY_LIMIT = 64;
const QUOTA_GRACE_LIMIT = 512;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_STEP_TIMEOUT_MS = 180_000;
const MIN_ENV_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const IDLE_TIMEOUT_ENV = "OMP_ACP_SEED_IDLE_TIMEOUT_MS";
const MAX_TIMEOUT_ENV = "OMP_ACP_SEED_MAX_TIMEOUT_MS";
const RETRY_HINT = "Compact OMP history before retrying.";

export type HistorySeedRouteKind = "main" | "shadow";
export type HistorySeedPhase = "waiting-first-update" | "thinking" | "text";
export type HistorySeedFailureCode = "idle_timeout" | "step_deadline" | "non_ok" | "tool_attempt" | "disposed" | "already_started";

export interface HistorySeedTimeouts {
	readonly idleTimeoutMs: number;
	readonly maxStepTimeoutMs: number;
}

export interface HistorySeedOptions {
	readonly idleTimeoutMs?: number;
	readonly maxStepTimeoutMs?: number;
	readonly stepIndex?: number;
	readonly stepCount?: number;
	readonly stepBytes?: number;
	readonly routeKind?: HistorySeedRouteKind;
	readonly now?: () => number;
}

export interface HistorySeedSnapshot {
	readonly routeKind?: HistorySeedRouteKind;
	readonly stepIndex?: number;
	readonly stepCount?: number;
	readonly stepBytes?: number;
	readonly phase: HistorySeedPhase;
	readonly elapsedMs: number;
	readonly idleMs: number;
	readonly thoughtChunks: number;
	readonly thoughtChars: number;
	readonly textChunks: number;
	readonly textChars: number;
	readonly activityEvents: number;
}

function isTimeout(value: number, min: number): boolean {
	return Number.isSafeInteger(value) && value >= min && value <= MAX_TIMEOUT_MS;
}

// Collect a single-line agy `⚠ <error>` banner instead of aborting on the first
// chunk as non-OK, so quota/model/server banners are classified accurately even
// if a newer agy release adds a banner format not yet in AgentNoticeFilter.
function isAgentErrorBannerPrefix(lead: string): boolean {
	if (lead.length > QUOTA_GRACE_LIMIT || !lead.startsWith("⚠")) return false;
	if (lead.length === 1) return true;
	if (lead[1] !== " ") return false;
	return !lead.trimEnd().includes("\n");
}
function readTimeout(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = env[name];
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!isTimeout(value, MIN_ENV_TIMEOUT_MS)) {
		throw new AntigravityAcpError("invalid_input", `${name} must be an integer between ${MIN_ENV_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
	}
	return value;
}

export function resolveSeedTimeouts(env: NodeJS.ProcessEnv = process.env): HistorySeedTimeouts {
	const idleTimeoutMs = readTimeout(env, IDLE_TIMEOUT_ENV, DEFAULT_IDLE_TIMEOUT_MS);
	const maxStepTimeoutMs = readTimeout(env, MAX_TIMEOUT_ENV, Math.max(DEFAULT_MAX_STEP_TIMEOUT_MS, idleTimeoutMs));
	if (maxStepTimeoutMs < idleTimeoutMs) {
		throw new AntigravityAcpError("invalid_input", `${MAX_TIMEOUT_ENV} must be at least ${IDLE_TIMEOUT_ENV}`);
	}
	return { idleTimeoutMs, maxStepTimeoutMs };
}

export class HistorySeedError extends Error {
	constructor(
		message: string,
		readonly code: HistorySeedFailureCode,
		readonly snapshot: HistorySeedSnapshot,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "HistorySeedError";
	}
}

export class HistorySeedGuard {
	private readonly options?: HistorySeedOptions;
	private readonly now: () => number;
	private readonly idleTimeoutMs: number;
	private readonly maxStepTimeoutMs: number;
	private buffer = "";
	private failure?: HistorySeedError;
	private child?: AbortController;
	private idleTimer?: NodeJS.Timeout;
	private maxTimer?: NodeJS.Timeout;
	private detachParent?: () => void;
	private rejectInflight?: (reason: unknown) => void;
	private used = false;
	private disposed = false;
	private startedAt?: number;
	private lastProgressAt?: number;
	private phase: HistorySeedPhase = "waiting-first-update";
	private thoughtChunks = 0;
	private thoughtChars = 0;
	private textChunks = 0;
	private textChars = 0;
	private activityEvents = 0;

	constructor(private readonly parent?: AbortSignal, optionsOrTimeoutMs?: number | HistorySeedOptions) {
		if (typeof optionsOrTimeoutMs === "number") {
			this.idleTimeoutMs = this.maxStepTimeoutMs = optionsOrTimeoutMs;
		} else {
			this.options = optionsOrTimeoutMs;
			this.idleTimeoutMs = this.options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
			this.maxStepTimeoutMs = this.options?.maxStepTimeoutMs ?? Math.max(DEFAULT_MAX_STEP_TIMEOUT_MS, this.idleTimeoutMs);
		}
		this.now = this.options?.now ?? Date.now;
		if (!isTimeout(this.idleTimeoutMs, 1) || !isTimeout(this.maxStepTimeoutMs, 1) || this.maxStepTimeoutMs < this.idleTimeoutMs) {
			throw new RangeError(`History seed deadlines must be integers between 1 and ${MAX_TIMEOUT_MS}, with the step deadline at least the idle deadline`);
		}
	}

	/** Bounded acknowledgement text seen so far. */
	get text(): string {
		return this.buffer;
	}

	noteThought(delta: string): void {
		if (this.disposed || this.failure || typeof delta !== "string" || delta.length === 0) return;
		this.phase = "thinking";
		this.thoughtChunks++;
		this.thoughtChars += delta.length;
		this.noteProgress();
	}

	noteActivity(): void {
		if (this.disposed || this.failure) return;
		this.activityEvents++;
		this.noteProgress();
	}

	appendText(delta: string): void {
		if (this.disposed || typeof delta !== "string" || delta.length === 0) return;
		const room = TEXT_LIMIT - this.buffer.length;
		if (room > 0) this.buffer += delta.length <= room ? delta : delta.slice(0, room);
		// Keep bounded evidence for quota classification, even after failure.
		if (this.failure) return;
		// Any update, even whitespace, proves the runtime is answering, so the
		// idle window starts here; only progress renews it.
		if (this.rejectInflight && this.idleTimer === undefined) this.armIdleTimer();

		const lead = this.buffer.replace(/\r\n?/gu, "\n").trimStart();
		if (lead.length === 0) {
			if (this.buffer.length > WHITESPACE_ONLY_LIMIT) this.fail("non_ok");
			return;
		}

		this.phase = "text";
		this.textChunks++;
		this.textChars += delta.length;
		if ((this.buffer.length <= WHITESPACE_ONLY_LIMIT && (ACK.startsWith(lead) || lead.trimEnd() === ACK))
			|| (lead.length <= QUOTA_GRACE_LIMIT && (QUOTA_NOTICE_PREFIX.startsWith(lead) || lead.startsWith(QUOTA_NOTICE_PREFIX)))
			|| isAgentErrorBannerPrefix(lead)) {
			this.noteProgress();
		} else {
			this.fail("non_ok");
		}
	}

	/** A tool call or permission request during a seed step is fatal. */
	rejectTool(): void {
		this.fail("tool_attempt");
	}

	async run<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.disposed) throw this.createError("disposed");
		if (this.used) throw this.createError("already_started");
		this.used = true;
		if (this.parent?.aborted) throw this.parent.reason;
		if (this.failure) throw this.failure;

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const rejectRequest = (reason: unknown) => {
			if (this.settle()) reject(reason);
		};
		this.startedAt = this.lastProgressAt = this.now();
		const child = this.child = new AbortController();
		this.rejectInflight = rejectRequest;
		// The idle window starts with the first update (appendText/noteProgress).
		this.maxTimer = setTimeout(() => this.fail("step_deadline"), this.maxStepTimeoutMs);
		this.maxTimer.unref?.();

		const parent = this.parent;
		if (parent) {
			const onAbort = () => this.cancel(parent.reason);
			parent.addEventListener("abort", onAbort, { once: true });
			this.detachParent = () => parent.removeEventListener("abort", onAbort);
			if (parent.aborted) onAbort();
		}

		try {
			if (!child.signal.aborted) {
				request(child.signal).then(
					(value) => { if (this.settle()) resolve(value); },
					rejectRequest,
				);
			}
		} catch (error) {
			rejectRequest(error);
		}
		return promise;
	}

	/** Exact trimmed OK, after quota handling has had first refusal. */
	assertAcknowledged(): void {
		if (this.failure) throw this.failure;
		if (this.buffer.trim() !== ACK) {
			const failure = this.failure = this.createError("non_ok");
			if (this.rejectInflight) this.cancel(failure);
			throw failure;
		}
	}

	snapshot(): HistorySeedSnapshot {
		const now = this.now();
		return {
			routeKind: this.options?.routeKind,
			stepIndex: this.options?.stepIndex,
			stepCount: this.options?.stepCount,
			stepBytes: this.options?.stepBytes,
			phase: this.phase,
			elapsedMs: Math.max(0, now - (this.startedAt ?? now)),
			idleMs: Math.max(0, now - (this.lastProgressAt ?? now)),
			thoughtChunks: this.thoughtChunks,
			thoughtChars: this.thoughtChars,
			textChunks: this.textChunks,
			textChars: this.textChars,
			activityEvents: this.activityEvents,
		};
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.rejectInflight) {
			this.cancel(this.parent?.aborted ? this.parent.reason : this.failure ?? this.createError("disposed"));
		}
	}

	private noteProgress(): void {
		this.lastProgressAt = this.now();
		if (this.rejectInflight) this.armIdleTimer();
	}

	private armIdleTimer(): void {
		if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => this.fail("idle_timeout"), this.idleTimeoutMs);
		this.idleTimer.unref?.();
	}

	private settle(): boolean {
		if (!this.rejectInflight) return false;
		this.rejectInflight = undefined;
		this.child = undefined;
		clearTimeout(this.idleTimer);
		clearTimeout(this.maxTimer);
		this.idleTimer = this.maxTimer = undefined;
		this.detachParent?.();
		this.detachParent = undefined;
		return true;
	}

	private fail(code: HistorySeedFailureCode): void {
		if (this.disposed || this.failure) return;
		if (this.parent?.aborted) this.cancel(this.parent.reason);
		else this.cancel(this.failure = this.createError(code));
	}

	private cancel(reason: unknown): void {
		const child = this.child;
		this.rejectInflight?.(reason);
		// Settlement releases the controller. Only the winning cancellation
		// notifies the transport, and a synchronous abort-hook error cannot
		// replace the recorded failure or escape into the ACP reader.
		if (child && !child.signal.aborted) {
			try { child.abort(reason); } catch { /* The guard has already rejected the step. */ }
		}
	}

	private createError(code: HistorySeedFailureCode): HistorySeedError {
		const snapshot = this.snapshot();
		const { stepIndex, stepCount, phase, elapsedMs, thoughtChunks } = snapshot;
		const step = stepIndex !== undefined && stepCount !== undefined ? ` (step ${stepIndex}/${stepCount})` : "";
		const context = `phase: ${phase}, elapsed: ${elapsedMs}ms`;
		let reason: string;
		switch (code) {
			case "idle_timeout":
				reason = `exceeded its idle acknowledgement deadline (${this.idleTimeoutMs}ms without progress; ${context})`;
				break;
			case "step_deadline":
				reason = `exceeded its step acknowledgement deadline (${this.maxStepTimeoutMs}ms max; phase: ${phase}, thoughtChunks: ${thoughtChunks}, elapsed: ${elapsedMs}ms)`;
				break;
			case "non_ok":
				reason = `did not acknowledge with OK (${context})`;
				break;
			case "tool_attempt":
				reason = `requested a tool or permission (${context})`;
				break;
			case "disposed":
				reason = "guard was disposed";
				break;
			case "already_started":
				reason = "step already started";
				break;
		}
		return new HistorySeedError(`ACP history seed${step} ${reason}. ${RETRY_HINT}`, code, snapshot);
	}
}
