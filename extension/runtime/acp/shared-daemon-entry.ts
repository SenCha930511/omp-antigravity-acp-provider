#!/usr/bin/env node

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { redactTail } from "./errors.ts";
import { BoundedStderrTail } from "./stderr-tail.ts";
import { AcpMuxServer } from "./shared-daemon-mux.ts";
import { processStartIds, signalProcessTree } from "./shared-daemon-process.ts";
import {
	BoundedLineSplitter,
	DEFAULT_SHARED_DAEMON_IDLE_MS,
	isPidAlive,
	MAX_CLIENT_BACKPRESSURE_BYTES,
	MAX_DAEMON_FRAME_BYTES,
	MAX_DAEMON_HANDSHAKE_BYTES,
	MAX_PENDING_HANDSHAKES,
	removeDaemonSocket,
	resolveDaemonDir,
	resolveDaemonErrorPath,
	resolveDaemonMetadataPath,
	resolveDaemonSocketPath,
	SHARED_DAEMON_PROTOCOL_VERSION,
	SHARED_DAEMON_SHUTDOWN_GRACE_MS,
	SHARED_DAEMON_STDERR_LINE_MAX_BYTES,
	timingSafeTokenEqual,
	type SharedDaemonMetadata,
	type SharedDaemonStatus,
} from "./shared-daemon-protocol.ts";

const STDERR_LIMIT = 16 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5_000;

interface ParsedArgs {
	versionOnly: boolean;
	stateDir: string;
	key: string;
	idleMs: number;
	cwd: string;
	command: string;
	commandArgs: string[];
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
	if (argv.includes("--version")) {
		return { versionOnly: true, stateDir: "", key: "", idleMs: 0, cwd: process.cwd(), command: "", commandArgs: [] };
	}
	let stateDir = "";
	let key = "";
	let idleMs = DEFAULT_SHARED_DAEMON_IDLE_MS;
	let cwd = process.cwd();
	let sep = -1;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		if (arg === "--") {
			sep = i;
			break;
		}
		const next = argv[i + 1];
		if (arg === "--state-dir" && next) {
			stateDir = next;
			i += 1;
		} else if (arg === "--key" && next) {
			key = next;
			i += 1;
		} else if (arg === "--idle-ms" && next !== undefined) {
			idleMs = Number(next);
			i += 1;
		} else if (arg === "--cwd" && next) {
			cwd = next;
			i += 1;
		} else {
			throw new Error(`Unknown or incomplete option: ${arg}`);
		}
	}
	if (!stateDir || !key || !/^[a-f0-9]{16,64}$/u.test(key)) {
		throw new Error("Missing or invalid --state-dir / --key");
	}
	if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 2_147_483_647) {
		throw new Error("Invalid --idle-ms");
	}
	const rest = sep === -1 ? [] : argv.slice(sep + 1);
	const [command, ...commandArgs] = rest;
	if (!command) {
		throw new Error("Missing upstream command after --");
	}
	return { versionOnly: false, stateDir, key, idleMs, cwd, command, commandArgs };
}

function spawnUpstreamAgent(
	command: string,
	args: readonly string[],
	cwd: string,
): ChildProcessWithoutNullStreams {
	const windowsBatch = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(command);
	// cmd.exe takes this command line verbatim. Quoting every argument keeps the
	// whitespace and metacharacters of a profile path literal, and the batch's %*
	// forwards the quotes untouched. Quotes, percent signs and newlines cannot be
	// made safe that way, and the wrapper's custom-agent branch expands `!`, so
	// refuse them instead of launching agy against a different path.
	const batchUnsafe = process.env.OMP_ACP_AGENT ? /["%!\r\n]/u : /["%\r\n]/u;
	if (windowsBatch && (batchUnsafe.test(command) || args.some((arg) => batchUnsafe.test(arg)))) {
		throw new Error("Windows batch paths and arguments may not contain quotes, percent signs, or newlines");
	}
	if (windowsBatch) {
		return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/e:on", "/v:off", "/c", `call "${command}"`, ...args.map((arg) => `"${arg}"`)], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			windowsVerbatimArguments: true,
			detached: false,
			env: process.env,
		});
	}
	return spawn(command, [...args], {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
		shell: false,
		windowsHide: true,
		detached: process.platform !== "win32",
		env: process.env,
	});
}

function writeMetadataAtomic(file: string, metadata: SharedDaemonMetadata): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(metadata)}\n`, { encoding: "utf8", mode: 0o600 });
		try { fs.chmodSync(tmp, 0o600); } catch { /* Windows has no POSIX mode bits. */ }
		fs.renameSync(tmp, file);
	} finally {
		try { fs.rmSync(tmp, { force: true }); } catch { /* Ignore cleanup failure. */ }
	}
}

function writeStartupError(errFile: string, detail: string): void {
	try {
		fs.mkdirSync(path.dirname(errFile), { recursive: true, mode: 0o700 });
		fs.writeFileSync(errFile, `${redactTail(detail).slice(-4096)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Best effort diagnostic.
	}
}

async function main(): Promise<void> {
	let parsed: ParsedArgs;
	try {
		parsed = parseCliArgs(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`Antigravity shared ACP daemon: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(64);
		return;
	}
	if (parsed.versionOnly) {
		process.stdout.write(`omp-antigravity-acp-shared-daemon v${SHARED_DAEMON_PROTOCOL_VERSION}\n`);
		process.exit(0);
		return;
	}

	const daemonDir = resolveDaemonDir(parsed.stateDir);
	const metadataPath = resolveDaemonMetadataPath(parsed.stateDir, parsed.key);
	const errorPath = resolveDaemonErrorPath(parsed.stateDir, parsed.key);
	const token = randomBytes(32).toString("hex");
	const commandLabel = path.basename(parsed.command);

	fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
	try { fs.rmSync(errorPath, { force: true }); } catch { /* Ignore missing file. */ }
	const socketPath = resolveDaemonSocketPath(parsed.stateDir, parsed.key);

	let mux: AcpMuxServer;
	const stderr = new BoundedStderrTail(STDERR_LIMIT, {
		onLine: (line) => mux?.broadcastStderrLine(truncateUtf8(line, SHARED_DAEMON_STDERR_LINE_MAX_BYTES)),
	});
	let ready = false;
	let shuttingDown = false;
	let shutdownExitCode: number | undefined;
	let upstreamExited = false;
	let hardKillTimer: NodeJS.Timeout | undefined;
	let server: net.Server | undefined;

	let agent: ChildProcessWithoutNullStreams;
	try {
		agent = spawnUpstreamAgent(parsed.command, parsed.commandArgs, parsed.cwd);
	} catch (error) {
		if (socketPath && path.dirname(socketPath) !== daemonDir) removeDaemonSocket(socketPath);
		writeStartupError(errorPath, error instanceof Error ? error.message : String(error));
		process.exit(64);
		return;
	}
	agent.stdin.on("error", () => { /* Ignore EPIPE during teardown. */ });
	agent.stderr.setEncoding("utf8");
	agent.stderr.on("data", (chunk: string) => {
		stderr.push(chunk);
	});

	const signalAgent = async (signal: "SIGTERM" | "SIGKILL"): Promise<void> => {
		if (!agent.pid) return;
		// The ChildProcess owns a live child. After reaping it, only sweep a
		// leaderless POSIX group; never pass a recycled PID to taskkill.
		if (upstreamExited && (process.platform === "win32" || isPidAlive(agent.pid))) return;
		await signalProcessTree(agent.pid, signal);
	};

	const finish = async (exitCode: number): Promise<void> => {
		// Keep the ownership record recoverable if the daemon dies mid-shutdown.
		await signalAgent("SIGKILL");
		try {
			const raw = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as { pid?: unknown; token?: unknown };
			if (raw.pid === process.pid && raw.token === token) {
				fs.rmSync(metadataPath, { force: true });
			}
		} catch {
			// Metadata already replaced or removed.
		}
		if (socketPath && path.dirname(socketPath) !== daemonDir) removeDaemonSocket(socketPath);
		process.exit(exitCode);
	};

	const shutdown = (exitCode: number): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		shutdownExitCode = exitCode;
		process.exitCode = exitCode;
		try { server?.close(); } catch { /* Already closed. */ }
		mux?.shutdown();
		if (upstreamExited) {
			void finish(exitCode);
			return;
		}
		try { agent.stdin.end(); } catch { /* Already ended. */ }
		void signalAgent("SIGTERM");
		// Only the child's exit confirms shutdown and releases its record.
		hardKillTimer = setTimeout(() => void signalAgent("SIGKILL"), SHARED_DAEMON_SHUTDOWN_GRACE_MS);
	};

	agent.once("error", (error) => {
		upstreamExited = true;
		const tail = stderr.text;
		const detail = `spawn failed: ${error.message}${tail ? `\n${tail}` : ""}`;
		if (!ready) writeStartupError(errorPath, detail);
		shutdown(1);
	});

	agent.once("exit", (code, signal) => {
		upstreamExited = true;
		if (hardKillTimer) {
			clearTimeout(hardKillTimer);
			hardKillTimer = undefined;
		}
		const exitCode = code ?? (signal ? 1 : 0);
		if (!ready && !shuttingDown) {
			const status = signal ? `signal ${signal}` : `code ${String(code)}`;
			const tail = stderr.text;
			writeStartupError(errorPath, `Upstream ACP server exited during startup with ${status}${tail ? `: ${tail}` : ""}`);
		}
		if (shuttingDown) void finish(shutdownExitCode ?? exitCode);
		else shutdown(exitCode);
	});

	process.once("SIGTERM", () => shutdown(0));
	process.once("SIGINT", () => shutdown(0));
	process.once("SIGHUP", () => shutdown(0));

	// Install exit/error handlers before probing. Don't spend the daemon's
	// idle timeout on OS queries (in particular, starting Windows PowerShell).
	const upstreamPid = agent.pid;
	if (!upstreamPid) return; // The spawn error handler reports the failure.
	const identities = await processStartIds([process.pid, upstreamPid]);
	if (shuttingDown || upstreamExited) return;
	const daemonStartId = identities.get(process.pid);
	const upstreamStartId = identities.get(upstreamPid);
	if (!daemonStartId || !upstreamStartId) {
		writeStartupError(errorPath, "Unable to establish shared daemon and upstream process identities");
		shutdown(1);
		return;
	}

	mux = new AcpMuxServer({
		idleTimeoutMs: parsed.idleMs,
		writeUpstream: (line) => {
			if (shuttingDown || upstreamExited || agent.stdin.destroyed || !agent.stdin.writable) return false;
			try {
				agent.stdin.write(`${line}\n`);
				return true;
			} catch {
				return false;
			}
		},
		onIdle: () => shutdown(0),
	});

	const upstreamSplitter = new BoundedLineSplitter(
		MAX_DAEMON_FRAME_BYTES,
		(line) => mux.handleUpstreamLine(line),
		() => {
			stderr.push(`\nUpstream ACP frame exceeded ${MAX_DAEMON_FRAME_BYTES} bytes\n`);
			shutdown(1);
		},
	);
	agent.stdout.on("data", (chunk: Buffer) => upstreamSplitter.push(chunk));
	agent.stdout.on("end", () => upstreamSplitter.flush());

	const pendingHandshakes = new Set<net.Socket>();
	server = net.createServer((socket) => {
		if (shuttingDown || pendingHandshakes.size >= MAX_PENDING_HANDSHAKES) {
			socket.destroy();
			return;
		}
		pendingHandshakes.add(socket);
		socket.setNoDelay?.(true);

		let authenticated = false;
		let clientId = -1;
		const handshakeTimer = setTimeout(() => {
			if (!authenticated) socket.destroy();
		}, HANDSHAKE_TIMEOUT_MS);
		handshakeTimer.unref();

		const releaseHandshake = () => {
			clearTimeout(handshakeTimer);
			pendingHandshakes.delete(socket);
		};
		const disconnect = () => {
			releaseHandshake();
			if (clientId !== -1) {
				const id = clientId;
				clientId = -1;
				mux.disconnectClient(id);
			}
		};

		const splitter = new BoundedLineSplitter(
			MAX_DAEMON_HANDSHAKE_BYTES,
			(line) => {
				if (shuttingDown || !socket.writable) return;
				if (!authenticated) {
					let hello: Record<string, unknown>;
					try {
						const parsedHello: unknown = JSON.parse(line);
						if (!parsedHello || typeof parsedHello !== "object" || Array.isArray(parsedHello)) {
							socket.end(`${JSON.stringify({ muxAuth: false, error: "invalid handshake" })}\n`);
							return;
						}
						hello = parsedHello as Record<string, unknown>;
					} catch {
						socket.end(`${JSON.stringify({ muxAuth: false, error: "invalid handshake" })}\n`);
						return;
					}
					if (hello.version !== SHARED_DAEMON_PROTOCOL_VERSION || !timingSafeTokenEqual(hello.muxAuth, token)) {
						socket.end(`${JSON.stringify({ muxAuth: false, error: "unauthorized" })}\n`);
						return;
					}
					const control = hello.muxControl;
					if (control === "status") {
						const stats = mux.stats();
						const status: SharedDaemonStatus = {
							version: SHARED_DAEMON_PROTOCOL_VERSION,
							key: parsed.key,
							pid: process.pid,
							...(agent.pid === undefined ? {} : { upstreamPid: agent.pid }),
							clients: stats.clients,
							sessions: stats.sessions,
							initialized: stats.initialized,
							uptimeSec: stats.uptimeSec,
							transport: socketPath ? "unix" : "tcp",
							commandLabel,
						};
						socket.end(`${JSON.stringify({ ok: true, status })}\n`);
						return;
					}
					if (control === "stop") {
						const reply = `${JSON.stringify({
							ok: true,
							stopping: true,
							pid: process.pid,
							...(agent.pid === undefined ? {} : { upstreamPid: agent.pid }),
						})}\n`;
						const fallback = setTimeout(() => shutdown(0), 100);
						fallback.unref();
						socket.end(reply, () => {
							clearTimeout(fallback);
							shutdown(0);
						});
						return;
					}
					if (control !== undefined) {
						socket.end(`${JSON.stringify({ ok: false, error: "unknown control command" })}\n`);
						return;
					}

					authenticated = true;
					releaseHandshake();
					// Change the limit in place: the first ACP request can already
					// follow the hello in this very same socket read.
					splitter.maxLineBytes = MAX_DAEMON_FRAME_BYTES;
					clientId = mux.attachClient({
						send: (outboundLine) => {
							if (socket.destroyed || !socket.writable) return false;
							if (socket.writableLength > MAX_CLIENT_BACKPRESSURE_BYTES) {
								socket.destroy();
								return false;
							}
							try {
								socket.write(`${outboundLine}\n`);
								return true;
							} catch {
								return false;
							}
						},
						close: () => {
							if (!socket.destroyed) socket.destroy();
						},
					}, { stderrSideChannel: hello.stderrSideChannel === true });
					if (clientId === -1) {
						socket.destroy();
						return;
					}
					socket.write(`${JSON.stringify({
						muxAuth: true,
						version: SHARED_DAEMON_PROTOCOL_VERSION,
						pid: process.pid,
						...(agent.pid === undefined ? {} : { upstreamPid: agent.pid }),
					})}\n`);
					return;
				}
				if (clientId !== -1) mux.handleClientLine(clientId, line);
			},
			() => {
				disconnect();
				socket.destroy();
			},
		);

		socket.on("data", (chunk: Buffer) => splitter.push(chunk));
		socket.on("end", () => {
			splitter.flush();
			disconnect();
		});
		socket.on("close", disconnect);
		socket.on("error", () => {
			disconnect();
			socket.destroy();
		});
	});

	server.once("error", (error) => {
		if (!ready) writeStartupError(errorPath, `Failed to bind shared daemon socket: ${error.message}`);
		shutdown(1);
	});

	const onListening = () => {
		if (shuttingDown || upstreamExited) return;
		if (socketPath) {
			try { fs.chmodSync(socketPath, 0o600); } catch { /* Best effort on platforms ignoring socket chmod. */ }
		}
		const common = {
			version: SHARED_DAEMON_PROTOCOL_VERSION,
			key: parsed.key,
			pid: process.pid,
			daemonStartId,
			upstreamPid,
			upstreamStartId,
			token,
			startedAt: new Date().toISOString(),
			idleTimeoutMs: parsed.idleMs,
			commandLabel,
		};
		let metadata: SharedDaemonMetadata;
		if (socketPath) {
			metadata = { ...common, transport: "unix", socketPath };
		} else {
			const address = server!.address();
			if (!address || typeof address === "string") {
				writeStartupError(errorPath, "Failed to resolve loopback TCP port");
				shutdown(1);
				return;
			}
			metadata = { ...common, transport: "tcp", host: "127.0.0.1", port: address.port };
		}
		try {
			writeMetadataAtomic(metadataPath, metadata);
			ready = true;
		} catch (error) {
			writeStartupError(errorPath, `Failed to write shared daemon metadata: ${error instanceof Error ? error.message : String(error)}`);
			shutdown(1);
		}
	};

	if (socketPath) {
		server.listen(socketPath, onListening);
	} else {
		server.listen(0, "127.0.0.1", onListening);
	}
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let used = 0;
	let end = 0;
	for (const ch of text) {
		const size = Buffer.byteLength(ch, "utf8");
		if (used + size > maxBytes) break;
		used += size;
		end += ch.length;
	}
	return text.slice(0, end);
}

void main();
