import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runtimeAssetPath } from "../asset.ts";

export const SHARED_DAEMON_PROTOCOL_VERSION = 1;
export const DEFAULT_SHARED_DAEMON_IDLE_MS = 900_000;
export const MAX_DAEMON_HANDSHAKE_BYTES = 4 * 1024;
export const MAX_PENDING_HANDSHAKES = 32;
export const MAX_DAEMON_FRAME_BYTES = 64 * 1024 * 1024;
export const MAX_CLIENT_BACKPRESSURE_BYTES = 16 * 1024 * 1024;
export const SHARED_DAEMON_STDERR_PREFIX = "\u0000omp-acp-stderr:";
export const SHARED_DAEMON_STDERR_LINE_MAX_BYTES = 4 * 1024;
export const SHARED_DAEMON_SHUTDOWN_GRACE_MS = process.platform === "win32" ? 10_000 : 750;

// macOS sun_path is 104 bytes (Linux 108); stay comfortably under both.
const MAX_UNIX_SOCKET_PATH_BYTES = 96;

const PROXY_ENV_KEYS = [
	"PI_ANTIGRAVITY_ACP_PROXY",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
] as const;

export interface SharedDaemonMetadata {
	version: number;
	key: string;
	pid: number;
	// Older records can still be stopped cooperatively, never by PID alone.
	daemonStartId?: string;
	upstreamPid?: number;
	upstreamStartId?: string;
	transport: "unix" | "tcp";
	socketPath?: string;
	host?: "127.0.0.1";
	port?: number;
	token: string;
	startedAt: string;
	idleTimeoutMs: number;
	commandLabel: string;
}

export interface SharedDaemonStatus {
	version: number;
	key: string;
	pid: number;
	upstreamPid?: number;
	clients: number;
	sessions: number;
	initialized: boolean;
	uptimeSec: number;
	transport: "unix" | "tcp";
	commandLabel: string;
}

export interface SharedDaemonKeyInput {
	stateDir: string;
	command: string;
	args: readonly string[];
	env: NodeJS.ProcessEnv;
	/** Effective request credential identity, never the secret itself. */
	credential?: string;
}

export function resolveSharedDaemonEntry(): string {
	return runtimeAssetPath("src/acp/shared-daemon.mjs");
}

export function resolveDaemonDir(stateDir: string): string {
	return path.join(path.resolve(stateDir), "daemons");
}

export function resolveDaemonMetadataPath(stateDir: string, key: string): string {
	return path.join(resolveDaemonDir(stateDir), `${key}.json`);
}

export function resolveDaemonLockPath(stateDir: string, key: string): string {
	return path.join(resolveDaemonDir(stateDir), `${key}.lock`);
}

export function resolveDaemonErrorPath(stateDir: string, key: string): string {
	return path.join(resolveDaemonDir(stateDir), `${key}.err`);
}

export function resolveDaemonSocketPath(stateDir: string, key: string): string | undefined {
	if (process.platform === "win32") return undefined; // Authenticated loopback TCP.
	const preferred = path.join(resolveDaemonDir(stateDir), `${key}.sock`);
	if (Buffer.byteLength(preferred) <= MAX_UNIX_SOCKET_PATH_BYTES) return preferred;

	// mkdtemp atomically creates a fresh 0700 directory, never trusting a
	// pre-existing path in a shared temp directory. TMPDIR can itself be long.
	const prefix = `omp-acp-${process.geteuid!()}-`;
	const name = `${randomBytes(8).toString("hex")}.sock`;
	const temp = path.resolve(os.tmpdir());
	const base = Buffer.byteLength(path.join(temp, `${prefix}XXXXXX`, name)) <= MAX_UNIX_SOCKET_PATH_BYTES ? temp : "/tmp";
	return path.join(fs.mkdtempSync(path.join(base, prefix)), name);
}

export function removeDaemonSocket(socketPath: string): void {
	if (process.platform === "win32") return;
	try {
		if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
	} catch { /* The listener normally unlinks its own socket. */ }
	const dir = path.dirname(socketPath);
	if (path.basename(dir).startsWith(`omp-acp-${process.geteuid!()}-`) && /^[a-f0-9]{16}\.sock$/u.test(path.basename(socketPath))) {
		try { fs.rmdirSync(dir); } catch { /* Only remove an empty private directory. */ }
	}
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * Derive an isolation key for a shared daemon instance. Processes with
 * different targets, permission auto-approval flags, credential stores, proxy
 * settings, TLS roots, or adapter state directories never share an upstream
 * ACP server. Raw secrets (API keys, proxy credentials) are only hashed.
 */
export function computeSharedDaemonKey(input: SharedDaemonKeyInput): string {
	const env = input.env;
	const proxySnapshot = PROXY_ENV_KEYS.map((name) => `${name}=${env[name] ?? ""}`).join("\u0000");
	const payload = JSON.stringify({
		v: SHARED_DAEMON_PROTOCOL_VERSION,
		stateDir: path.resolve(input.stateDir),
		command: input.command,
		args: input.args,
		autoApprove: env.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS ?? "",
		geminiHome: env.GEMINI_HOME ?? "",
		home: env.HOME?.trim() || env.USERPROFILE?.trim() || "",
		credential: input.credential ?? "managed",
		apiKeyHash: env.GEMINI_API_KEY ? sha256Hex(env.GEMINI_API_KEY) : "",
		forceFileStorage: env.AGY_ACP_FORCE_FILE_STORAGE ?? "",
		agyCliDisableAutoUpdate: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "",
		googleCloudProject: env.GOOGLE_CLOUD_PROJECT ?? "",
		googleCloudProjectId: env.GOOGLE_CLOUD_PROJECT_ID ?? "",
		gcloudProject: env.GCLOUD_PROJECT ?? "",
		cloudsdkCoreProject: env.CLOUDSDK_CORE_PROJECT ?? "",
		googleApplicationCredentials: env.GOOGLE_APPLICATION_CREDENTIALS ?? "",
		cloudsdkConfig: env.CLOUDSDK_CONFIG ?? "",
		appData: env.APPDATA ?? "",
		xdgConfigHome: env.XDG_CONFIG_HOME ?? "",
		proxyHash: sha256Hex(proxySnapshot),
		sslCertFile: env.SSL_CERT_FILE ?? "",
		nodeExtraCaCerts: env.NODE_EXTRA_CA_CERTS ?? "",
	});
	return sha256Hex(payload).slice(0, 24);
}

export function timingSafeTokenEqual(left: unknown, right: unknown): boolean {
	if (typeof left !== "string" || typeof right !== "string" || !left || !right) {
		return false;
	}
	const a = Buffer.from(left, "utf8");
	const b = Buffer.from(right, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

export function isPidAlive(pid: number | undefined): boolean {
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

export function parseSharedDaemonMetadata(raw: unknown): SharedDaemonMetadata | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (rec.version !== SHARED_DAEMON_PROTOCOL_VERSION) return undefined;
	if (typeof rec.key !== "string" || !/^[a-f0-9]{16,64}$/u.test(rec.key)) return undefined;
	if (typeof rec.pid !== "number" || !Number.isSafeInteger(rec.pid) || rec.pid <= 1 || rec.pid > 0x7fff_ffff) return undefined;
	if (rec.upstreamPid !== undefined && (typeof rec.upstreamPid !== "number" || !Number.isSafeInteger(rec.upstreamPid) || rec.upstreamPid <= 1 || rec.upstreamPid > 0x7fff_ffff)) {
		return undefined;
	}
	if (typeof rec.token !== "string" || rec.token.length < 32) return undefined;
	if (typeof rec.startedAt !== "string" || !rec.startedAt) return undefined;
	if (typeof rec.idleTimeoutMs !== "number" || !Number.isSafeInteger(rec.idleTimeoutMs) || rec.idleTimeoutMs < 0) return undefined;
	const common = {
		version: rec.version,
		key: rec.key,
		pid: rec.pid,
		daemonStartId: typeof rec.daemonStartId === "string" ? rec.daemonStartId : undefined,
		upstreamPid: rec.upstreamPid,
		upstreamStartId: typeof rec.upstreamStartId === "string" ? rec.upstreamStartId : undefined,
		token: rec.token,
		startedAt: rec.startedAt,
		idleTimeoutMs: rec.idleTimeoutMs,
		commandLabel: typeof rec.commandLabel === "string" && rec.commandLabel ? rec.commandLabel : "acp",
	};
	if (rec.transport === "unix") {
		if (typeof rec.socketPath !== "string" || !rec.socketPath) return undefined;
		return { ...common, transport: "unix", socketPath: rec.socketPath };
	}
	if (rec.transport === "tcp") {
		if (rec.host !== "127.0.0.1") return undefined;
		if (typeof rec.port !== "number" || !Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535) return undefined;
		return { ...common, transport: "tcp", host: "127.0.0.1", port: rec.port };
	}
	return undefined;
}

/**
 * Bounded UTF-8 NDJSON line splitter shared between the handshake phase and
 * steady-state ACP traffic so pipelined frames in the first TCP packet are
 * never lost across a reader handoff.
 */
export class BoundedLineSplitter {
	private chunks: Buffer[] = [];
	private bufferedBytes = 0;
	private failed = false;
	maxLineBytes: number;
	private readonly onLine: (line: string) => void;
	private readonly onOversized: () => void;

	constructor(
		maxLineBytes: number,
		onLine: (line: string) => void,
		onOversized: () => void,
	) {
		this.maxLineBytes = maxLineBytes;
		this.onLine = onLine;
		this.onOversized = onOversized;
	}

	push(chunk: Buffer | string): void {
		if (this.failed) return;
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		if (buf.length === 0) return;

		let offset = 0;
		while (offset < buf.length && !this.failed) {
			const nl = buf.indexOf(0x0a, offset);
			if (nl === -1) {
				const tail = offset === 0 ? buf : buf.subarray(offset);
				if (this.bufferedBytes + tail.length > this.maxLineBytes) {
					this.failOversized();
					return;
				}
				this.chunks.push(tail);
				this.bufferedBytes += tail.length;
				return;
			}
			const segment = buf.subarray(offset, nl);
			const totalLen = this.bufferedBytes + segment.length;
			if (totalLen > this.maxLineBytes) {
				this.failOversized();
				return;
			}
			let lineBuf: Buffer;
			if (this.chunks.length === 0) {
				lineBuf = segment;
			} else {
				this.chunks.push(segment);
				lineBuf = Buffer.concat(this.chunks, totalLen);
				this.chunks = [];
				this.bufferedBytes = 0;
			}
			if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
				lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
			}
			offset = nl + 1;
			this.onLine(lineBuf.toString("utf8"));
		}
	}

	flush(): void {
		if (this.failed || this.bufferedBytes === 0) return;
		let lineBuf = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.bufferedBytes);
		this.chunks = [];
		this.bufferedBytes = 0;
		if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
			lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
		}
		if (lineBuf.length > 0) this.onLine(lineBuf.toString("utf8"));
	}

	private failOversized(): void {
		this.failed = true;
		this.chunks = [];
		this.bufferedBytes = 0;
		this.onOversized();
	}
}
