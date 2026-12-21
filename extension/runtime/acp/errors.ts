export type AntigravityAcpErrorCode =
	| "aborted"
	| "auth"
	| "model"
	| "protocol"
	| "quota"
	| "spawn"
	| "timeout"
	| "process_exit"
	| "invalid_input";

export class AntigravityAcpError extends Error {
	constructor(
		readonly code: AntigravityAcpErrorCode,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "AntigravityAcpError";
	}
}

export class AcpOperationTimeoutError extends AntigravityAcpError {
	constructor(
		readonly phase: string,
		readonly timeoutMs: number,
		stderrTail = "",
	) {
		const detail = redactTail(stderrTail).trim();
		super(
			"timeout",
			`Antigravity ACP ${phase} timed out after ${timeoutMs}ms${detail ? `: ${detail}` : ""}`,
		);
	}
}

export function abortError(message = "Antigravity ACP request aborted"): AntigravityAcpError {
	return new AntigravityAcpError("aborted", message);
}

export function errorMessage(cause: unknown): string {
	if (cause instanceof Error && cause.message) return redact(cause.message);
	return redact(String(cause));
}

const REDACT_LIMIT = 4_096;

function redactAll(text: string): string {
	return text
		.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/giu, "$1<redacted>@")
		.replace(/(?:AIza|sk-|npm_|gh[opurs]_|GOCSPX-)[A-Za-z0-9_-]{12,}/gu, "<redacted>")
		.replace(/\b(?:ya29\.|1\/\/)[A-Za-z0-9._~+/-]{12,}/gu, "<redacted>")
		.replace(/((?:["'])(?:authorization|cookie|set-cookie)(?:["'])\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/giu, '$1"<redacted>"')
		.replace(
			/(\\"(?:authorization|cookie|set-cookie|access_token|refresh_token|id_token|client_secret|api[-_]?key)\\"\s*:\s*)(?:\\"(?:\\\\|\\[^"]|[^"\\])*\\"|[^\s,}\]]+)/giu,
			'$1\\"<redacted>\\"',
		)
		.replace(/(\bauthorization\s*[:=]\s*)(["']?)(digest)([ \t]+)[^\r\n]*/giu, "$1$2$3$4<redacted>")
		.replace(/(\bauthorization\s*[:=]\s*)(["'])(?:(bearer|basic|token|apikey|api-key|oauth|negotiate)([ \t]+))?[^"'\r\n]*\2?/giu,
			(_match, prefix: string, quote: string, scheme?: string, space?: string) =>
				scheme ? `${prefix}${quote}${scheme}${space}<redacted>${quote}` : `${prefix}${quote}<redacted>${quote}`)
		.replace(/(\bauthorization\s*[:=]\s*)(bearer|basic|token|apikey|api-key|oauth|negotiate)([ \t]+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/giu,
			"$1$2$3<redacted>")
		.replace(/(\bauthorization\s*[:=]\s*)(?!["']|(?:bearer|basic|token|digest|apikey|api-key|oauth|negotiate)\b)[^\s"']+/giu, "$1<redacted>")
		.replace(/(\b(?:set-)?cookie\s*[:=]\s*)[^\r\n"']+/giu, "$1<redacted>")
		.replace(/\b(bearer|basic)([ \t]+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/giu, "$1$2<redacted>")
		.replace(
			/((?:["']?(?:access_token|refresh_token|id_token|client_secret|api[-_]?key)["']?)\s*[:=]\s*["']?)[^"'\s,;&}]+/giu,
			"$1<redacted>",
		);
}

export function redact(text: string): string {
	return redactAll(text).slice(0, REDACT_LIMIT);
}

/** Redact first, then keep the newest characters. A process stderr tail must
 * retain the output that preceded a crash, not the first 4 KiB it ever wrote. */
export function redactTail(text: string): string {
	return redactAll(text).slice(-REDACT_LIMIT);
}
