#!/usr/bin/env node

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { redactTail } from "./errors.ts";
import { AcpMuxServer } from "./shared-daemon-mux.ts";
import {
	BoundedLineSplitter,
	DEFAULT_SHARED_DAEMON_IDLE_MS,
	MAX_CLIENT_BACKPRESSURE_BYTES,
	MAX_DAEMON_FRAME_BYTES,
	resolveDaemonDir,
	resolveDaemonErrorPath,
	resolveDaemonMetadataPath,
	resolveDaemonSocketPath,
	SHARED_DAEMON_PROTOCOL_VERSION,
	timingSafeTokenEqual,
	type SharedDaemonMetadata,
	type SharedDaemonStatus,
} from "./shared-daemon-protocol.ts";

const STDERR_LIMIT = 16 * 1024;
const SHUTDOWN_GRACE_MS = 750;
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
	if (windowsBatch) {
		return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `call "${command}"`, ...args], {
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

function signalProcessTree(agent: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): Promise<void> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			resolve();
		};
		try {
			if (process.platform === "win32" && agent.pid) {
				const args = ["/PID", String(agent.pid), "/T"];
				if (signal === "SIGKILL") args.push("/F");
				const killer = spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
				killer.once("error", () => {
					try { agent.kill(signal); } catch { /* Process tree already exited. */ }
					finish();
				});
				killer.once("exit", finish);
				const timer = setTimeout(finish, 500);
				timer.unref();
				return;
			}
			if (agent.pid) process.kill(-agent.pid, signal);
			else agent.kill(signal);
		} catch {
			// ESRCH means the process tree is already gone.
		}
		finish();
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
	const useUnix = process.platform !== "win32";
	const socketPath = useUnix ? resolveDaemonSocketPath(parsed.stateDir, parsed.key) : undefined;
	const token = randomBytes(32).toString("hex");
	const commandLabel = path.basename(parsed.command);

	fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
	try { fs.rmSync(errorPath, { force: true }); } catch { /* Ignore missing file. */ }

	let stderr = "";
	let ready = false;
	let shuttingDown = false;
	let upstreamExited = false;
	let hardKillTimer: NodeJS.Timeout | undefined;
	let server: net.Server | undefined;

	const agent = spawnUpstreamAgent(parsed.command, parsed.commandArgs, parsed.cwd);
	agent.stdin.on("error", () => { /* Ignore EPIPE during teardown. */ });
	agent.stderr.setEncoding("utf8");
	agent.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-STDERR_LIMIT);
	});

	const mux = new AcpMuxServer({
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
			stderr = `${stderr}\nUpstream ACP frame exceeded ${MAX_DAEMON_FRAME_BYTES} bytes`.slice(-STDERR_LIMIT);
			shutdown(1);
		},
	);
	agent.stdout.on("data", (chunk: Buffer) => upstreamSplitter.push(chunk));
	agent.stdout.on("end", () => upstreamSplitter.flush());

	const cleanupFiles = (): void => {
		try {
			const raw = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as { pid?: unknown; token?: unknown };
			if (raw.pid === process.pid && raw.token === token) {
				fs.rmSync(metadataPath, { force: true });
			}
		} catch {
			// Metadata already replaced or removed.
		}
		if (socketPath) {
			try { fs.rmSync(socketPath, { force: true }); } catch { /* Already removed. */ }
		}
	};

	const shutdown = (exitCode: number): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		process.exitCode = exitCode;
		cleanupFiles();
		try { server?.close(); } catch { /* Already closed. */ }
		mux.shutdown();
		if (upstreamExited) {
			void signalProcessTree(agent, "SIGKILL").finally(() => process.exit(exitCode));
			return;
		}
		try { agent.stdin.end(); } catch { /* Already ended. */ }
		void signalProcessTree(agent, "SIGTERM");
		hardKillTimer = setTimeout(() => {
			void signalProcessTree(agent, "SIGKILL").finally(() => process.exit(exitCode));
		}, SHUTDOWN_GRACE_MS);
	};

	agent.once("error", (error) => {
		upstreamExited = true;
		const detail = `spawn failed: ${error.message}${stderr ? `\n${stderr}` : ""}`;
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
			writeStartupError(errorPath, `Upstream ACP server exited during startup with ${status}${stderr ? `: ${stderr}` : ""}`);
		}
		cleanupFiles();
		try { server?.close(); } catch { /* Already closed. */ }
		mux.shutdown();
		void signalProcessTree(agent, "SIGKILL").finally(() => process.exit(exitCode));
	});

	process.once("SIGTERM", () => shutdown(0));
	process.once("SIGINT", () => shutdown(0));
	process.once("SIGHUP", () => shutdown(0));

	if (socketPath) {
		fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
		try { fs.rmSync(socketPath, { force: true }); } catch { /* Ignore missing stale socket. */ }
	}

	server = net.createServer((socket) => {
		if (shuttingDown) {
			socket.destroy();
			return;
		}
		socket.setNoDelay?.(true);

		let authenticated = false;
		let clientId = -1;
		const handshakeTimer = setTimeout(() => {
			if (!authenticated) socket.destroy();
		}, HANDSHAKE_TIMEOUT_MS);
		handshakeTimer.unref();

		const disconnect = () => {
			clearTimeout(handshakeTimer);
			if (clientId !== -1) {
				const id = clientId;
				clientId = -1;
				mux.disconnectClient(id);
			}
		};

		const splitter = new BoundedLineSplitter(
			MAX_DAEMON_FRAME_BYTES,
			(line) => {
				if (shuttingDown) return;
				if (!authenticated) {
					clearTimeout(handshakeTimer);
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
							transport: useUnix ? "unix" : "tcp",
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
						socket.end(reply, () => shutdown(0));
						setImmediate(() => shutdown(0));
						return;
					}
					if (control !== undefined) {
						socket.end(`${JSON.stringify({ ok: false, error: "unknown control command" })}\n`);
						return;
					}

					authenticated = true;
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
					});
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
		let metadata: SharedDaemonMetadata;
		if (useUnix && socketPath) {
			metadata = {
				version: SHARED_DAEMON_PROTOCOL_VERSION,
				key: parsed.key,
				pid: process.pid,
				...(agent.pid === undefined ? {} : { upstreamPid: agent.pid }),
				transport: "unix",
				socketPath,
				token,
				startedAt: new Date().toISOString(),
				idleTimeoutMs: parsed.idleMs,
				commandLabel,
			};
		} else {
			const address = server!.address();
			if (!address || typeof address === "string") {
				writeStartupError(errorPath, "Failed to resolve loopback TCP port");
				shutdown(1);
				return;
			}
			metadata = {
				version: SHARED_DAEMON_PROTOCOL_VERSION,
				key: parsed.key,
				pid: process.pid,
				...(agent.pid === undefined ? {} : { upstreamPid: agent.pid }),
				transport: "tcp",
				host: "127.0.0.1",
				port: address.port,
				token,
				startedAt: new Date().toISOString(),
				idleTimeoutMs: parsed.idleMs,
				commandLabel,
			};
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

void main();
