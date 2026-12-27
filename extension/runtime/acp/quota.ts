import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Creates a private temporary working directory for quota probes. */
export function createQuotaWorkingDirectory(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-acp-quota-"));
	try { fs.chmodSync(dir, 0o700); } catch { /* Best effort on Windows. */ }
	return dir;
}

/** agy retries a model-path 429 forever, logging only to stderr: no update and no reply.
 * Tolerate this many retries per inference before failing the prompt. */
export const RESOURCE_EXHAUSTED_MAX_RETRIES = 2;
/** Total retry delay agy may announce per inference before failing. */
export const RESOURCE_EXHAUSTED_GRACE_MS = 15_000;
/** After a retry, agy logs nothing more if the call succeeds, so silence alone cannot tell recovery from a hang.
 * Each retry therefore allows its announced delay plus this margin for the model to start streaming. */
export const RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS = 30_000;
/** Delay assumed for a retry whose announced delay cannot be parsed. */
export const RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS = 10_000;

const API_ERROR = /\bError \d{3}, Message: /u;
const EXHAUSTED = /\bError 429, Message: .*, Status: RESOURCE_EXHAUSTED\b/u;
// The delay is Go's time.Duration.String(), e.g. "4s", "7.262817364s", "1m2.5s"; it stays optional so a
// format change still counts the retry.
const RETRY = /\bEncountered retryable api error\. retrying in\b(?: ((?:\d+(?:\.\d+)?(?:h|ms|m|s|us|µs|ns))+))?/u;
const DURATION_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1, us: 1e-3, "µs": 1e-3, ns: 1e-6 };

export interface ResourceExhaustionOptions {
	maxRetries?: number;
	graceMs?: number;
	startupMarginMs?: number;
	unknownDelayMs?: number;
}

/** Counts 429 RESOURCE_EXHAUSTED retries from agy's stderr; only a retry that follows the
 * exact 429 error counts, so prompt text, model names and other retryable errors do not. */
export class ResourceExhaustionTracker {
	private retryFollowsResourceExhausted = false;
	private retries = 0;
	private nextDelayMs: number | undefined;
	private waitedMs = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private done = false;
	private readonly maxRetries: number;
	private readonly graceMs: number;
	private readonly startupMarginMs: number;
	private readonly unknownDelayMs: number;

	constructor(
		private readonly onExhausted: (message: string) => void,
		options: ResourceExhaustionOptions = {},
	) {
		this.maxRetries = options.maxRetries ?? RESOURCE_EXHAUSTED_MAX_RETRIES;
		this.graceMs = options.graceMs ?? RESOURCE_EXHAUSTED_GRACE_MS;
		this.startupMarginMs = options.startupMarginMs ?? RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS;
		this.unknownDelayMs = options.unknownDelayMs ?? RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS;
	}

	get retryCount(): number {
		return this.retries;
	}

	/** The last announced retry delay, if agy's log line could be parsed. */
	get nextRetryDelayMs(): number | undefined {
		return this.nextDelayMs;
	}

	noteStderrLine(line: string): void {
		if (this.done) return;
		if (API_ERROR.test(line)) this.retryFollowsResourceExhausted = EXHAUSTED.test(line);
		const retry = RETRY.exec(line);
		if (!retry || !this.retryFollowsResourceExhausted) return;
		this.retryFollowsResourceExhausted = false;
		this.retries += 1;
		this.nextDelayMs = undefined;
		if (retry[1]) {
			this.nextDelayMs = 0;
			for (const [, count, unit] of retry[1].matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s|us|µs|ns)/gu)) {
				this.nextDelayMs += Number(count) * DURATION_MS[unit!]!;
			}
		}
		const delayMs = this.nextDelayMs ?? this.unknownDelayMs;
		this.waitedMs += delayMs;
		if (this.retries > this.maxRetries || this.waitedMs > this.graceMs) {
			this.fire();
			return;
		}
		this.clearTimer();
		this.timer = setTimeout(() => this.fire(), delayMs + this.startupMarginMs);
		this.timer.unref?.();
	}

	/** The model answered: earlier retries recovered. */
	noteProgress(): void {
		if (this.done) return;
		this.retryFollowsResourceExhausted = false;
		this.retries = 0;
		this.waitedMs = 0;
		this.clearTimer();
	}

	dispose(): void {
		this.done = true;
		this.clearTimer();
	}

	private clearTimer(): void {
		if (!this.timer) return;
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private fire(): void {
		this.dispose();
		const times = this.retries === 1 ? "time" : "times";
		const next = this.nextDelayMs === undefined
			? "next retry delay unknown"
			: `next retry in ${Number((this.nextDelayMs / 1_000).toFixed(2))}s`;
		this.onExhausted(
			`Antigravity HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); ` +
				`agy retried ${this.retries} ${times}, ${next}, without a reply. ` +
				"Retry later or switch to another provider.",
		);
	}
}
