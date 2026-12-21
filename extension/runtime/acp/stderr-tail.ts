const RAW_WS_MSG_LINE = /^(?:\[[^\]]*\]\s*)*RAW WS MSG:/u;
const RAW_WS_NOISE_PREFIX_CHARS = 64;

export interface BoundedStderrTailOptions {
	filterRawWsMsg?: boolean;
	onLine?: (line: string) => void;
}

export class BoundedStderrTail {
	private readonly limit: number;
	private readonly filterRawWsMsg: boolean;
	private readonly onLine?: (line: string) => void;
	private retained = "";
	private partial = "";
	private dropped = 0;

	constructor(limit = 16 * 1024, options: BoundedStderrTailOptions = {}) {
		this.limit = Math.max(0, limit);
		this.filterRawWsMsg = options.filterRawWsMsg ?? process.env.OMP_ACP_TRACE !== "1";
		this.onLine = options.onLine;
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
						this.partial = this.partial.slice(0, RAW_WS_NOISE_PREFIX_CHARS);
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
			this.onLine?.(lineWithNewline.replace(/\r?\n$/u, ""));
		}
	}

	private tail(value: string): string {
		return value.length > this.limit ? value.slice(-this.limit) : value;
	}
}
