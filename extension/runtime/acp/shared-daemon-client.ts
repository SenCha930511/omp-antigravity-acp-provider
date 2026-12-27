import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { applyCredentialStorageEnvironment } from "./credential-storage.ts";
import { redactTail } from "./errors.ts";
import { applyAcpProxyEnvironment } from "./proxy.ts";
import { processOwnership, signalProcessTree } from "./shared-daemon-process.ts";
import {
	BoundedLineSplitter,
	computeSharedDaemonKey,
	DEFAULT_SHARED_DAEMON_IDLE_MS,
	isPidAlive,
	MAX_DAEMON_FRAME_BYTES,
	MAX_DAEMON_HANDSHAKE_BYTES,
	parseSharedDaemonMetadata,
	removeDaemonSocket,
	resolveDaemonDir,
	resolveDaemonErrorPath,
	resolveDaemonLockPath,
	resolveDaemonMetadataPath,
	resolveSharedDaemonEntry,
	SHARED_DAEMON_PROTOCOL_VERSION,
	SHARED_DAEMON_SHUTDOWN_GRACE_MS,
	SHARED_DAEMON_STDERR_PREFIX,
	type SharedDaemonMetadata,
	type SharedDaemonStatus,
} from "./shared-daemon-protocol.ts";
import {
	allocateProcessGeneration,
	AntigravityProcess,
	applyDefaultTlsEnvironment,
	resolveAntigravityAcpLaunchCommand,
	resolveNodeBinary,
	type AntigravityProcessOptions,
	type AntigravityTransport,
	type ProcessExit,
} from "../process.ts";

const CONNECT_TIMEOUT_MS = 3_000;
const CONTROL_TIMEOUT_MS = 2_000;
const SPAWN_READY_TIMEOUT_MS = 10_000;
const LOCK_ACQUIRE_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 30_000;
const STOP_WAIT_MS = 3_000;
const FORCE_KILL_WAIT_MS = 2_000;

export interface SharedDaemonClientOptions {
	/** Adapter state directory storing daemon metadata and POSIX sockets. */
	stateDir: string;
	/** Idle shutdown timeout in ms (0 disables idle shutdown; default 15 minutes). */
	idleTimeoutMs?: number;
	/** Override daemon entry path (mainly for tests). */
	daemonEntryPath?: string;
	/** Fall back to a direct AntigravityProcess if the daemon fails to start (default true). */
	fallbackToDirect?: boolean;
}

interface ConnectedSocket {
	socket: net.Socket;
	daemonPid: number;
	upstreamPid?: number;
	initialLines: string[];
	attachLineHandler: (onLine: (line: string) => void, onOversized: () => void) => void;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function readMetadata(file: string): SharedDaemonMetadata | undefined {
	try {
		return parseSharedDaemonMetadata(JSON.parse(fs.readFileSync(file, "utf8")));
	} catch {
		return undefined;
	}
}

function readStartupError(file: string): string {
	try {
		return fs.readFileSync(file, "utf8").trim();
	} catch {
		return "";
	}
}

// Only under the per-key lock, after both original processes are gone.
function removeStaleMetadata(file: string, meta: SharedDaemonMetadata): void {
	if (meta.socketPath) removeDaemonSocket(meta.socketPath);
	fs.rmSync(file, { force: true });
}

function openRawSocket(meta: SharedDaemonMetadata): net.Socket {
	if (meta.transport === "unix" && meta.socketPath) {
		return net.createConnection({ path: meta.socketPath });
	}
	return net.createConnection({ host: meta.host ?? "127.0.0.1", port: meta.port! });
}

function connectAndAuthenticate(
	meta: SharedDaemonMetadata,
	signal?: AbortSignal,
	timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<ConnectedSocket> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Shared ACP daemon connection aborted"));
			return;
		}
		const socket = openRawSocket(meta);
		socket.setNoDelay?.(true);

		let settled = false;
		let authed = false;
		const initialLines: string[] = [];
		let lineHandler: ((line: string) => void) | undefined;
		let oversizedHandler: (() => void) | undefined;

		const cleanupPending = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanupPending();
			socket.destroy();
			reject(error);
		};
		const onAbort = () => fail(new Error("Shared ACP daemon connection aborted"));
		const timer = setTimeout(() => fail(new Error("Timed out connecting to shared ACP daemon")), timeoutMs);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });

		const splitter = new BoundedLineSplitter(
			MAX_DAEMON_HANDSHAKE_BYTES,
			(line) => {
				if (socket.destroyed) return;
				if (!authed) {
					let resp: Record<string, unknown>;
					try {
						const parsed: unknown = JSON.parse(line);
						if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
							fail(new Error("Invalid shared ACP daemon handshake response"));
							return;
						}
						resp = parsed as Record<string, unknown>;
					} catch {
						fail(new Error("Invalid shared ACP daemon handshake JSON"));
						return;
					}
					if (resp.muxAuth !== true || resp.version !== SHARED_DAEMON_PROTOCOL_VERSION) {
						fail(new Error(typeof resp.error === "string" ? resp.error : "Shared ACP daemon handshake rejected"));
						return;
					}
					authed = true;
					splitter.maxLineBytes = MAX_DAEMON_FRAME_BYTES;
					settled = true;
					cleanupPending();
					const daemonPid = typeof resp.pid === "number" && Number.isSafeInteger(resp.pid) ? resp.pid : meta.pid;
					const upstreamPid = typeof resp.upstreamPid === "number" && Number.isSafeInteger(resp.upstreamPid)
						? resp.upstreamPid
						: meta.upstreamPid;
					resolve({
						socket,
						daemonPid,
						...(upstreamPid === undefined ? {} : { upstreamPid }),
						initialLines,
						attachLineHandler: (onLine, onOversized) => {
							lineHandler = onLine;
							oversizedHandler = onOversized;
						},
					});
					return;
				}
				if (lineHandler) lineHandler(line);
				else initialLines.push(line);
			},
			() => {
				if (!settled) fail(new Error("Shared ACP daemon handshake exceeded frame limit"));
				else oversizedHandler?.();
			},
		);

		socket.on("data", (chunk: Buffer) => splitter.push(chunk));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({
				muxAuth: meta.token,
				version: SHARED_DAEMON_PROTOCOL_VERSION,
				stderrSideChannel: true,
			})}\n`);
		});
		socket.once("error", (error) => {
			if (!settled) fail(error);
		});
		socket.once("close", () => {
			if (!settled) fail(new Error("Shared ACP daemon closed connection during handshake"));
		});
	});
}

function sendControlCommand(
	meta: SharedDaemonMetadata,
	control: "status" | "stop",
	timeoutMs = CONTROL_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const socket = openRawSocket(meta);
		socket.setNoDelay?.(true);
		let settled = false;
		const finish = (err: Error | undefined, value?: Record<string, unknown>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (err) reject(err);
			else resolve(value ?? {});
		};
		const timer = setTimeout(() => finish(new Error(`Timed out running shared daemon control command: ${control}`)), timeoutMs);
		timer.unref?.();

		const splitter = new BoundedLineSplitter(
			MAX_DAEMON_HANDSHAKE_BYTES,
			(line) => {
				try {
					const parsed: unknown = JSON.parse(line);
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
						finish(new Error("Invalid shared daemon control response"));
						return;
					}
					finish(undefined, parsed as Record<string, unknown>);
				} catch {
					finish(new Error("Malformed shared daemon control response"));
				}
			},
			() => finish(new Error("Oversized shared daemon control response")),
		);
		socket.on("data", (chunk: Buffer) => splitter.push(chunk));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({
				muxAuth: meta.token,
				version: SHARED_DAEMON_PROTOCOL_VERSION,
				muxControl: control,
			})}\n`);
		});
		socket.once("error", (error) => finish(error));
		socket.once("close", () => finish(new Error("Shared daemon closed before answering control command")));
	});
}

async function acquireDaemonLock(lockPath: string, signal?: AbortSignal): Promise<() => void> {
	fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
	const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
	for (;;) {
		if (signal?.aborted) throw new Error("Shared ACP daemon lock acquisition aborted");
		try {
			fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }), {
				flag: "wx",
				mode: 0o600,
			});
			return () => {
				try {
					const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token?: unknown };
					if (current.token === token) fs.rmSync(lockPath, { force: true });
				} catch {
					// Already removed or replaced.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stale = false;
			try {
				const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown; startedAt?: unknown };
				const ownerPid = typeof raw.pid === "number" ? raw.pid : 0;
				const startedAt = typeof raw.startedAt === "number" ? raw.startedAt : 0;
				if (!isPidAlive(ownerPid) || (startedAt > 0 && Date.now() - startedAt > LOCK_STALE_MS)) {
					stale = true;
				}
			} catch {
				try {
					const stat = fs.statSync(lockPath);
					if (Date.now() - stat.mtimeMs > 1_000) stale = true;
				} catch {
					stale = false;
				}
			}
			if (stale) {
				try { fs.rmSync(lockPath, { force: true }); } catch { /* Contended removal. */ }
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error("Timed out waiting for shared ACP daemon startup lock");
			}
			await delay(40, signal);
		}
	}
}

function resolveUpstreamCommand(options: AntigravityProcessOptions, nodeBinary: string): { command: string; args: string[] } {
	if (options.command) return { command: options.command, args: [...(options.args ?? [])] };
	if (options.launch) return { command: options.launch.command, args: [...(options.launch.args ?? [])] };
	if (options.entryPath) return { command: nodeBinary, args: [options.entryPath, ...(options.args ?? [])] };
	return resolveAntigravityAcpLaunchCommand();
}

async function ensureDaemonConnected(
	options: AntigravityProcessOptions,
	daemonOptions: SharedDaemonClientOptions,
	signal: AbortSignal,
): Promise<{ connected: ConnectedSocket; key: string }> {
	const env = applyCredentialStorageEnvironment(
		applyDefaultTlsEnvironment(applyAcpProxyEnvironment(options.env ?? process.env)),
		options.credentialStorage ?? {},
	);
	if (options.accountGeminiHome) {
		env.GEMINI_HOME = options.accountGeminiHome;
		env.AGY_ACP_FORCE_FILE_STORAGE = "1";
	}
	if (env.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) {
		env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
	}
	const nodeBinary = resolveNodeBinary(env.NODE, env);
	const upstream = resolveUpstreamCommand(options, nodeBinary);
	const key = computeSharedDaemonKey({
		stateDir: daemonOptions.stateDir,
		command: upstream.command,
		args: upstream.args,
		env,
		credential: options.sharedDaemonCredential,
	});
	const metadataPath = resolveDaemonMetadataPath(daemonOptions.stateDir, key);
	const lockPath = resolveDaemonLockPath(daemonOptions.stateDir, key);
	const errorPath = resolveDaemonErrorPath(daemonOptions.stateDir, key);

	// Fast path: attach directly to an already-running daemon without locking.
	const existing = readMetadata(metadataPath);
	if (existing && existing.key === key && isPidAlive(existing.pid)) {
		try {
			const connected = await connectAndAuthenticate(existing, signal);
			return { connected, key };
		} catch {
			signal.throwIfAborted();
			// A peer could have started a replacement. Re-read under the lock.
		}
	}

	const releaseLock = await acquireDaemonLock(lockPath, signal);
	try {
		signal.throwIfAborted();
		const current = readMetadata(metadataPath);
		if (current) {
			if (current.key !== key) throw new Error("Shared ACP daemon metadata key mismatch");
			if (isPidAlive(current.pid)) {
				try {
					const connected = await connectAndAuthenticate(current, signal);
					return { connected, key };
				} catch (error) {
					// An attach failure says nothing about other clients. Only an
					// exited or replaced process proves the record is stale.
					signal.throwIfAborted();
					if (await processOwnership(current.pid, current.daemonStartId) !== "gone") throw error;
				}
			}
			signal.throwIfAborted();
			await forceStopPidTree(
				current.upstreamPid,
				current.upstreamStartId,
				signal,
				"Shared Antigravity ACP process is still running. Close it and retry.",
			);
			signal.throwIfAborted();
			removeStaleMetadata(metadataPath, current);
		} else if (process.platform !== "win32") {
			// A daemon that crashed between bind() and writing metadata leaves an
			// orphaned socket that would otherwise wedge future binds with EADDRINUSE.
			removeDaemonSocket(path.join(resolveDaemonDir(daemonOptions.stateDir), `${key}.sock`));
		}
		try { fs.rmSync(errorPath, { force: true }); } catch { /* Ignore missing file. */ }

		const daemonEntry = daemonOptions.daemonEntryPath ?? resolveSharedDaemonEntry();
		if (!fs.existsSync(daemonEntry)) {
			throw new Error(`Shared ACP daemon asset not found: ${daemonEntry}`);
		}
		const idleMs = daemonOptions.idleTimeoutMs ?? DEFAULT_SHARED_DAEMON_IDLE_MS;
		// Keep the long-lived multi-workspace daemon's OS cwd neutral so it never
		// pins the first caller's project directory (especially on Windows); each
		// ACP session passes its own workspace cwd in session/new, load, or resume.
		const daemonCwd = os.tmpdir();
		const daemonArgs = [
			daemonEntry,
			"--state-dir",
			path.resolve(daemonOptions.stateDir),
			"--key",
			key,
			"--idle-ms",
			String(idleMs),
			"--cwd",
			daemonCwd,
			"--",
			upstream.command,
			...upstream.args,
		];

		let spawnFailure: Error | undefined;
		const child = spawn(nodeBinary, daemonArgs, {
			cwd: daemonCwd,
			env,
			detached: true,
			windowsHide: true,
			stdio: "ignore",
		});
		child.once("error", (error) => {
			spawnFailure = error;
		});
		child.unref();

		let readyConnected: ConnectedSocket | undefined;
		try {
			const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
			while (Date.now() < deadline) {
				if (signal.aborted) throw new Error("Shared ACP daemon startup aborted");
				if (spawnFailure) throw new Error(`Failed to spawn shared ACP daemon: ${spawnFailure.message}`);
				const errDetail = readStartupError(errorPath);
				if (errDetail) throw new Error(errDetail);
				const fresh = readMetadata(metadataPath);
				if (fresh && fresh.key === key && (!child.pid || fresh.pid === child.pid) && isPidAlive(fresh.pid)) {
					try {
						readyConnected = await connectAndAuthenticate(fresh, signal);
						return { connected: readyConnected, key };
					} catch {
						signal.throwIfAborted();
					}
				}
				if (child.pid && !isPidAlive(child.pid)) {
					const detail = readStartupError(errorPath);
					throw new Error(detail || "Shared ACP daemon exited before becoming ready");
				}
				await delay(30, signal);
			}
			const detail = readStartupError(errorPath);
			throw new Error(detail || "Timed out waiting for shared ACP daemon to become ready");
		} finally {
			if (!readyConnected && child.pid && isPidAlive(child.pid)) {
				await signalProcessTree(child.pid, "SIGTERM");
				if (!(await waitForPidExit(child.pid, SHARED_DAEMON_SHUTDOWN_GRACE_MS + 1_500))) {
					await signalProcessTree(child.pid, "SIGKILL");
					await waitForPidExit(child.pid, 500);
				}
			}
			if (!readyConnected && child.pid && !isPidAlive(child.pid)) {
				const stale = readMetadata(metadataPath);
				if (stale && stale.key === key && stale.pid === child.pid && stale.upstreamPid && stale.upstreamPid !== child.pid) {
					await forceStopPidTree(stale.upstreamPid, stale.upstreamStartId).catch(() => undefined);
				}
			}
		}
	} finally {
		releaseLock();
	}
}

async function waitForPidExit(pid: number | undefined, timeoutMs: number): Promise<boolean> {
	if (!pid || !isPidAlive(pid)) return true;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) return true;
		await delay(40);
	}
	return !isPidAlive(pid);
}

async function forceStopPidTree(
	pid: number | undefined,
	startId: string | undefined,
	signal?: AbortSignal,
	stillRunningMessage = "Shared Antigravity ACP process is still running; credentials were not removed. Close it and retry logout.",
): Promise<boolean> {
	if (!pid) return false;
	const ownership = await processOwnership(pid, startId);
	signal?.throwIfAborted();
	if (ownership === "gone") return false;
	if (ownership === "unknown") {
		throw new Error("Cannot verify shared ACP process identity; refusing to force-stop it. Close it and retry.");
	}
	await signalProcessTree(pid, "SIGKILL");
	if (!await waitForPidExit(pid, FORCE_KILL_WAIT_MS) && await processOwnership(pid, startId) !== "gone") {
		throw new Error(stillRunningMessage);
	}
	return true;
}

/** Read-only: even a dead daemon's record may still own a live upstream. */
export async function inspectSharedDaemons(stateDir: string): Promise<SharedDaemonStatus[]> {
	const dir = resolveDaemonDir(stateDir);
	let entries: string[];
	try {
		entries = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	const statuses: SharedDaemonStatus[] = [];
	for (const name of entries) {
		const file = path.join(dir, name);
		const meta = readMetadata(file);
		if (!meta || !isPidAlive(meta.pid)) continue;
		try {
			const resp = await sendControlCommand(meta, "status");
			if (resp.ok === true && resp.status && typeof resp.status === "object") {
				statuses.push(resp.status as SharedDaemonStatus);
			}
		} catch {
			// An unavailable endpoint is not evidence of exit.
		}
	}
	return statuses;
}

/**
 * Stop every shared ACP daemon under `stateDir` and confirm both the daemon
 * and its upstream ACP process have exited before returning. Used by durable
 * logout and fresh Google login so no surviving server can flush tokens back
 * to credential stores after deletion.
 */
export async function stopSharedDaemons(stateDir: string): Promise<number> {
	const dir = resolveDaemonDir(stateDir);
	let entries: string[];
	try {
		entries = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return 0;
	}
	let stopped = 0;
	for (const name of entries) {
		const key = name.slice(0, -".json".length);
		if (!/^[a-f0-9]{16,64}$/u.test(key)) continue;
		const file = path.join(dir, name);
		const releaseLock = await acquireDaemonLock(resolveDaemonLockPath(stateDir, key));
		try {
			const meta = readMetadata(file);
			if (!meta || meta.key !== key) continue;
			const daemonAlive = await processOwnership(meta.pid, meta.daemonStartId) !== "gone";
			if (daemonAlive) {
				// Never take a kill target from a control reply. Only the recorded
				// PID/start-ID pairs can authorize escalation, checked again below.
				const reply = await sendControlCommand(meta, "stop").catch(() => undefined);
				if (reply?.ok === true) {
					await Promise.all([
						waitForPidExit(meta.pid, STOP_WAIT_MS),
						waitForPidExit(meta.upstreamPid, STOP_WAIT_MS),
					]);
				}
				await forceStopPidTree(meta.pid, meta.daemonStartId);
			}
			const stoppedUpstream = await forceStopPidTree(meta.upstreamPid, meta.upstreamStartId);
			removeStaleMetadata(file, meta);
			if (daemonAlive || stoppedUpstream) stopped += 1;
		} finally {
			releaseLock();
		}
	}
	return stopped;
}

/**
 * Client-side transport that speaks ACP over a shared daemon socket while
 * presenting the exact `AntigravityTransport` contract used by
 * `AntigravityAcpConnection` and `TierConnection`.
 *
 * Closing this transport disconnects only this client socket; the shared
 * daemon cancels and closes only this client's sessions while keeping the
 * upstream ACP process alive for other sessions.
 */
export class SharedDaemonTransport implements AntigravityTransport {
	readonly generation = allocateProcessGeneration();
	readonly input: ReadableStream<Uint8Array>;
	readonly output: WritableStream<Uint8Array>;
	readonly exited: Promise<ProcessExit>;

	private readonly options: AntigravityProcessOptions;
	private readonly daemonOptions: SharedDaemonClientOptions;
	private readonly connectAbort = new AbortController();
	private readonly encoder = new TextEncoder();

	private inputController!: ReadableStreamDefaultController<Uint8Array>;
	private inputClosed = false;
	private resolveExit!: (exit: ProcessExit) => void;
	private settled = false;
	private closing?: Promise<void>;
	private closedByCaller = false;
	private outputClosed = false;

	private socket?: net.Socket;
	private connectedDaemonPid?: number;
	private connectedUpstreamPid?: number;
	private fallbackProcess?: AntigravityProcess;
	private fallbackWriter?: WritableStreamDefaultWriter<Uint8Array>;
	private pendingWrites: Uint8Array[] = [];
	private stderr = "";
	private ignoredStdoutNoise = 0;
	private readonly stderrListeners = new Set<(line: string) => void>();
	private readonly fallbackStderrUnsubs = new Map<(line: string) => void, () => void>();

	constructor(options: AntigravityProcessOptions, daemonOptions: SharedDaemonClientOptions) {
		this.options = options;
		this.daemonOptions = daemonOptions;
		this.exited = new Promise((resolve) => {
			this.resolveExit = resolve;
		});
		this.input = new ReadableStream<Uint8Array>({
			start: (controller) => {
				this.inputController = controller;
			},
			cancel: () => {
				this.inputClosed = true;
			},
		});
		this.output = new WritableStream<Uint8Array>({
			write: async (chunk) => {
				if (this.settled || this.closedByCaller) return;
				if (this.fallbackWriter) {
					await this.fallbackWriter.write(chunk);
					return;
				}
				if (this.socket && !this.socket.destroyed && this.socket.writable) {
					this.socket.write(chunk);
					return;
				}
				this.pendingWrites.push(chunk);
			},
			close: async () => {
				this.outputClosed = true;
				if (this.fallbackWriter) {
					await this.fallbackWriter.close().catch(() => undefined);
					return;
				}
				if (this.socket && !this.socket.destroyed) {
					this.socket.end();
				}
			},
			abort: async () => {
				await this.close();
			},
		});
		void this.connect();
	}

	get shared(): boolean {
		return !this.fallbackProcess;
	}

	// Cleanup leases pin this OMP host process while multiplexed, not the
	// long-lived daemon: if this OMP process crashes, its socket closes and the
	// daemon immediately releases its sessions.
	get leasePid(): number | undefined {
		return this.fallbackProcess ? this.fallbackProcess.pid : process.pid;
	}

	get pid(): number | undefined {
		return this.fallbackProcess?.pid ?? this.connectedDaemonPid;
	}

	get upstreamPid(): number | undefined {
		return this.fallbackProcess?.pid ?? this.connectedUpstreamPid;
	}

	get stderrTail(): string {
		return this.fallbackProcess ? this.fallbackProcess.stderrTail : redactTail(this.stderr);
	}

	get ignoredStdoutNoiseLines(): number {
		return this.fallbackProcess ? this.fallbackProcess.ignoredStdoutNoiseLines : this.ignoredStdoutNoise;
	}

	recordCompatibilityNoise(): void {
		if (this.fallbackProcess) this.fallbackProcess.recordCompatibilityNoise();
		else this.ignoredStdoutNoise += 1;
	}

	onStderrLine(listener: (line: string) => void): () => void {
		this.stderrListeners.add(listener);
		this.attachFallbackStderr(listener);
		return () => {
			this.stderrListeners.delete(listener);
			this.fallbackStderrUnsubs.get(listener)?.();
			this.fallbackStderrUnsubs.delete(listener);
		};
	}

	private attachFallbackStderr(listener: (line: string) => void): void {
		if (!this.fallbackProcess || this.fallbackStderrUnsubs.has(listener)) return;
		const unsubscribe = this.fallbackProcess.onStderrLine?.(listener);
		if (unsubscribe) this.fallbackStderrUnsubs.set(listener, unsubscribe);
	}

	get alive(): boolean {
		return this.fallbackProcess ? this.fallbackProcess.alive : !this.settled;
	}

	async close(): Promise<void> {
		this.closing ??= this.closeOnce();
		return this.closing;
	}

	private async closeOnce(): Promise<void> {
		this.closedByCaller = true;
		this.connectAbort.abort();
		this.pendingWrites = [];
		if (this.fallbackProcess) {
			const writer = this.fallbackWriter;
			this.fallbackWriter = undefined;
			if (writer) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						writer.close().catch(() => undefined),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, 1_000);
							timer.unref?.();
						}),
					]);
				} finally {
					if (timer) clearTimeout(timer);
					try { writer.releaseLock(); } catch {}
				}
			}
			await this.fallbackProcess.close();
			this.closeInput();
			this.finish(0, null, this.fallbackProcess.stderrTail);
			return;
		}
		if (this.socket && !this.socket.destroyed) {
			this.socket.destroy();
		}
		this.closeInput();
		this.finish(0, null, this.stderr);
	}

	private async connect(): Promise<void> {
		try {
			const { connected } = await ensureDaemonConnected(this.options, this.daemonOptions, this.connectAbort.signal);
			if (this.closedByCaller || this.settled) {
				connected.socket.destroy();
				this.closeInput();
				this.finish(0, null, this.stderr);
				return;
			}
			this.socket = connected.socket;
			this.connectedDaemonPid = connected.daemonPid;
			this.connectedUpstreamPid = connected.upstreamPid;

			const handleLine = (line: string) => {
				if (line.startsWith(SHARED_DAEMON_STDERR_PREFIX)) {
					try {
						const parsed: unknown = JSON.parse(line.slice(SHARED_DAEMON_STDERR_PREFIX.length));
						if (typeof parsed === "string") {
							for (const listener of [...this.stderrListeners]) listener(parsed);
						}
					} catch {}
					return;
				}
				if (this.inputClosed || this.settled) return;
				try {
					this.inputController.enqueue(this.encoder.encode(`${line}\n`));
				} catch {
					this.inputClosed = true;
				}
			};
			connected.attachLineHandler(handleLine, () => {
				this.stderr = "Shared ACP daemon frame exceeded limit";
				connected.socket.destroy();
			});
			for (const line of connected.initialLines.splice(0)) handleLine(line);

			connected.socket.on("error", (error) => {
				if (!this.closedByCaller) {
					this.stderr = `Shared ACP daemon socket error: ${error.message}`;
				}
			});
			connected.socket.on("close", () => {
				this.closeInput();
				this.finish(this.closedByCaller ? 0 : 1, null, this.stderr);
			});
			if (connected.socket.destroyed) {
				this.closeInput();
				this.finish(this.closedByCaller ? 0 : 1, null, this.stderr);
				return;
			}

			for (const chunk of this.pendingWrites.splice(0)) {
				if (connected.socket.destroyed || !connected.socket.writable) break;
				connected.socket.write(chunk);
			}
			if (this.outputClosed && !connected.socket.destroyed) {
				connected.socket.end();
			}
		} catch (error) {
			if (this.closedByCaller || this.settled) {
				this.closeInput();
				this.finish(0, null, this.stderr);
				return;
			}
			const detail = error instanceof Error ? error.message : String(error);
			if (this.daemonOptions.fallbackToDirect !== false) {
				this.startDirectFallback(detail);
				return;
			}
			this.stderr = detail;
			this.closeInput();
			this.finish(1, null, detail);
		}
	}

	private startDirectFallback(reason: string): void {
		try {
			const direct = new AntigravityProcess(this.options);
			this.fallbackProcess = direct;
			for (const listener of this.stderrListeners) this.attachFallbackStderr(listener);
			const writer = direct.output.getWriter();
			this.fallbackWriter = writer;
			for (const chunk of this.pendingWrites.splice(0)) {
				void writer.write(chunk).catch(() => undefined);
			}
			if (this.outputClosed) {
				void writer.close().catch(() => undefined);
			}
			const reader = direct.input.getReader();
			void (async () => {
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						if (this.inputClosed || this.settled) break;
						this.inputController.enqueue(value);
					}
				} catch {
					// Exit promise reports direct process termination.
				} finally {
					this.closeInput();
				}
			})();
			void direct.exited.then((exit) => {
				this.closeInput();
				this.finish(exit.code, exit.signal, exit.stderrTail);
			});
		} catch (fallbackError) {
			const detail = `${reason}; direct fallback failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`;
			this.stderr = detail;
			this.closeInput();
			this.finish(1, null, detail);
		}
	}

	private closeInput(): void {
		if (this.inputClosed) return;
		this.inputClosed = true;
		try { this.inputController.close(); } catch { /* Already closed or errored. */ }
	}

	private finish(code: number | null, signal: NodeJS.Signals | null, stderrTail: string): void {
		if (this.settled) return;
		this.settled = true;
		this.resolveExit({ code, signal, stderrTail: redactTail(stderrTail) });
	}
}
