import { Buffer } from "node:buffer";

import { AntigravityAcpError } from "./errors.ts";

export const AGY_OAUTH_CLIENT_ID =
	"1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";

const MAX_BUFFER_BYTES = 64 * 1024;
const AUTH_URL_PREFIX = "https://accounts.google.com/";
const URL_TERMINATOR = /[\s\x1b]/u;

function validateAuthorizationUrl(candidate: string): string {
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new AntigravityAcpError("auth", "Antigravity CLI printed a malformed Google sign-in URL.");
	}
	if (
		parsed.protocol !== "https:" ||
		parsed.hostname !== "accounts.google.com" ||
		parsed.searchParams.get("client_id") !== AGY_OAUTH_CLIENT_ID
	) {
		throw new AntigravityAcpError("auth", "Antigravity CLI printed a Google sign-in URL for an unexpected OAuth client.");
	}
	return candidate;
}

function ensureWithinLimit(text: string): void {
	if (Buffer.byteLength(text, "utf8") > MAX_BUFFER_BYTES) {
		throw new AntigravityAcpError("auth", "Antigravity CLI output exceeded the 64 KiB login buffer limit.");
	}
}

/** Extract the first complete Google authorization URL printed by `agy login`.
 * The CLI may split output across chunks, print it on stdout or stderr, and
 * surround it with unrelated progress lines. */
export class AgyAuthUrlParser {
	private buffer = "";
	private readonly decoder = new TextDecoder();
	private found = false;

	push(chunk: string | Uint8Array, end = false): string | undefined {
		if (this.found) return undefined;
		let text: string;
		if (typeof chunk === "string") {
			text = this.decoder.decode() + chunk;
		} else {
			text = this.decoder.decode(chunk, { stream: !end });
		}
		if (text) this.buffer += text;

		const urlStart = this.buffer.indexOf(AUTH_URL_PREFIX);
		if (urlStart === -1) {
			const lastBreak = Math.max(this.buffer.lastIndexOf("\n"), this.buffer.lastIndexOf("\r"));
			if (lastBreak !== -1) this.buffer = this.buffer.slice(lastBreak + 1);
			ensureWithinLimit(this.buffer);
			if (end) this.buffer = "";
			return undefined;
		}

		const lineStart =
			Math.max(
				this.buffer.lastIndexOf("\n", urlStart - 1),
				this.buffer.lastIndexOf("\r", urlStart - 1),
			) + 1;
		ensureWithinLimit(this.buffer.slice(lineStart, urlStart));

		const from = urlStart + AUTH_URL_PREFIX.length;
		const terminator = URL_TERMINATOR.exec(this.buffer.slice(from));
		if (terminator === null) {
			const pending = this.buffer.slice(urlStart);
			ensureWithinLimit(pending);
			if (!end) {
				this.buffer = pending;
				return undefined;
			}
			this.buffer = "";
			const url = validateAuthorizationUrl(pending);
			this.found = true;
			return url;
		}

		const candidate = this.buffer.slice(urlStart, from + terminator.index);
		ensureWithinLimit(candidate);
		this.buffer = "";
		const url = validateAuthorizationUrl(candidate);
		this.found = true;
		return url;
	}
}

/** Validate a pasted authorization code or localhost callback URL before it is
 * written to the CLI's stdin. */
export function agyAuthorizationCode(input: string): string {
	if (/[\r\n]/u.test(input)) {
		throw new AntigravityAcpError("auth", "The pasted authorization code must be a single line.");
	}
	const trimmed = input.trim();
	if (!trimmed) {
		throw new AntigravityAcpError("auth", "No authorization code was pasted.");
	}
	if (/^https?:/iu.test(trimmed) || trimmed.includes("://")) {
		let url: URL;
		try {
			url = new URL(trimmed);
		} catch {
			throw new AntigravityAcpError("auth", "The pasted callback URL is malformed.");
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") {
			throw new AntigravityAcpError("auth", "The pasted callback URL must use http or https.");
		}
		const code = url.searchParams.get("code")?.trim();
		if (!code) {
			throw new AntigravityAcpError("auth", "The pasted callback URL does not contain an authorization code.");
		}
		if (/[\r\n]/u.test(code)) {
			throw new AntigravityAcpError("auth", "The pasted authorization code must be a single line.");
		}
		return code;
	}
	return trimmed;
}
