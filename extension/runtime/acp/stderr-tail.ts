// Bounded ring buffer for child-process stderr diagnostics. Drops upstream
// `RAW WS MSG:` debug flood lines (unless OMP_ACP_TRACE=1) so they cannot
// evict real crash diagnostics from the fixed-size tail buffer.
const RAW_WS_MSG_LINE = /^(?:\[[^\]]*\]\s*)*RAW WS MSG:/u;

export interface BoundedStderrTailOptions {
	filterRawWsMsg?: boolean;
}

export class BoundedStderrTail {
	private readonly limit: number;
	private readonly filterRawWsMsg: boolean;
	private retained = "";
	private partial = "";
	private dropped = 0;

	constructor(limit = 16 * 1024, options: BoundedStderrTailOptions = {}) {
		this.limit = Math.max(0, limit);
		this.filterRawWsMsg = options.filterRawWsMsg ?? process.env.OMP_ACP_TRACE !== "1";
	}

	get droppedNoiseLines(): number {
		return this.dropped;
	}

	get text(): string {
		if (!this.partial) return this.retained;
		if (this.filterRawWsMsg && RAW_WS_MSG_LINE.test(this.partial)) return this.retained;
		return this.tail(this.retained + this.partial);
	}

	push(chunk: string): void {
		if (!chunk || this.limit === 0) return;
		let start = 0;
		for (;;) {
			const nl = chunk.indexOf("\n", start);
			if (nl === -1) {
				this.partial += chunk.slice(start);
				if (this.partial.length > this.limit) {
					if (this.filterRawWsMsg && RAW_WS_MSG_LINE.test(this.partial)) {
						// Keep only enough prefix to continue recognizing this noise line.
						this.partial = this.partial.slice(0, 64);
					} else {
						this.partial = this.partial.slice(-this.limit);
					}
				}
				return;
			}
			const lineWithNewline = this.partial + chunk.slice(start, nl + 1);
			this.partial = "";
			start = nl + 1;
			if (this.filterRawWsMsg && RAW_WS_MSG_LINE.test(lineWithNewline)) {
				this.dropped += 1;
				continue;
			}
			this.retained = this.tail(this.retained + lineWithNewline);
		}
	}

	private tail(value: string): string {
		return value.length > this.limit ? value.slice(-this.limit) : value;
	}
}
