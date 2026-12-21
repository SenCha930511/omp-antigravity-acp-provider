import fs from "node:fs";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import path from "node:path";
import { Readable, Writable } from "node:stream";

import { resolveAntigravityAcpLaunch } from "./acp/antigravity.ts";
import { redactTail } from "./acp/errors.ts";
import { applyAcpProxyEnvironment } from "./acp/proxy.ts";
import { applyCredentialStorageEnvironment, type CredentialStorageOptions } from "./acp/credential-storage.ts";
import { BoundedStderrTail } from "./acp/stderr-tail.ts";
import { runtimeAssetPath } from "./asset.ts";
const STDERR_LIMIT = 16 * 1024;
// Longer than supervisor.mjs's 750 ms agent-tree escalation window.
const KILL_GRACE_MS = 1_500;
// Covers supervisor.mjs's Windows agent grace plus the onefile bootloader's
// %TEMP% cleanup. Windows taskkill without /F cannot signal a console child.
const WINDOWS_KILL_GRACE_MS = 15_000;
let nextGeneration = 1;

export function allocateProcessGeneration(): number {
	return nextGeneration++;
}

export interface AntigravityProcessOptions {
	cwd: string;
	/** Direct Node entry for fixtures; spawned through the supervisor. */
	entryPath?: string;
	/** Direct executable for fixtures: bypasses the supervisor entirely. */
	command?: string;
	args?: string[];
	/** A resolved launch target (the launch plan's spawn command). It is always
	 * spawned through the supervisor so process-tree teardown, Windows batch
	 * wrappers and Node resolution stay owned by this module. */
	launch?: AntigravityLaunchCommand;
	env?: NodeJS.ProcessEnv;
	/** Effective request credential for shared-daemon isolation (never the secret). */
	sharedDaemonCredential?: string;
	accountGeminiHome?: string;
	/** Overrides the credential-storage resolution seams (keychain probe and
	 * token path) in tests; production callers leave this unset. */
	credentialStorage?: Omit<CredentialStorageOptions, "env">;
}

export interface AntigravityLaunchCommand {
	command: string;
	args?: readonly string[];
}

export interface ProcessExit {
	code: number | null;
	signal: NodeJS.Signals | null;
	stderrTail: string;
}

export interface AntigravityTransport {
	readonly generation: number;
	readonly input: ReadableStream<Uint8Array>;
	readonly output: WritableStream<Uint8Array>;
	readonly exited: Promise<ProcessExit>;
	readonly pid: number | undefined;
	readonly leasePid?: number | undefined;
	readonly shared?: boolean;
	readonly stderrTail: string;
	readonly ignoredStdoutNoiseLines: number;
	readonly alive: boolean;
	recordCompatibilityNoise(): void;
	onStderrLine?(listener: (line: string) => void): () => void;
	close(): Promise<void>;
}

export function resolveSupervisorEntry(): string {
	return runtimeAssetPath("src/acp/supervisor.mjs");
}

export interface ResolvedProcessSpawn {
	command: string;
	args: string[];
}

/**
 * The exact spawn invocation for these options. A resolved launch target and a
 * bare entry always go through the owned supervisor, which owns the process
 * group, the Windows batch wrapper and node resolution. `command` stays a
 * fixture-only direct spawn. Kept pure so tests can assert the supervisor
 * contract without starting a process.
 */
export function resolveProcessSpawn(options: AntigravityProcessOptions): ResolvedProcessSpawn {
	if (options.command) return { command: options.command, args: [...(options.args ?? [])] };
	const nodeBinary = resolveNodeBinary(options.env?.NODE, options.env ?? process.env);
	const launch = options.launch
		? { command: options.launch.command, args: [...(options.launch.args ?? [])] }
		: options.entryPath
			? { command: nodeBinary, args: [options.entryPath, ...(options.args ?? [])] }
			: resolveAntigravityAcpLaunch();
	return { command: nodeBinary, args: [resolveSupervisorEntry(), "--command", launch.command, ...launch.args] };
}

export function resolveAntigravityAcpLaunchCommand(): { command: string; args: string[] } {
	const launch = resolveAntigravityAcpLaunch();
	return { command: launch.command, args: [...launch.args] };
}

export function resolveAntigravityAcpEntry(): string {
	// Kept as a compatibility export for diagnostics; the provider now targets
	// Google Antigravity's ACP server rather than the retired Gemini CLI client.
	return resolveAntigravityAcpLaunch().command;
}

export function resolveNodeBinary(
	explicit?: string,
	env: NodeJS.ProcessEnv = process.env,
	isExecutable: (filePath: string) => boolean = isExecutableFile,
): string {
	// An override may be a wrapper with any filename; use the same environment
	// that will be passed to the supervisor when resolving it.
	const override = explicit || env.NODE;
	if (override) return override;
	const candidate = process.execPath;
	const base = (candidate.split(/[\\/]/).pop() ?? "").toLowerCase();
	// A standalone Pi binary is not a Node interpreter, but Node itself can be
	// named nodejs (not just node), particularly in Nix environments.
	if (/^node(?:js)?(?:\.exe|\.cmd|\.bat)?$/.test(base)) return candidate;
	for (const directory of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
		// Only use absolute PATH entries: the supervisor may spawn with a
		// different cwd than the caller used to resolve this executable.
		if (!path.isAbsolute(directory)) continue;
		for (const name of process.platform === "win32" ? ["node.exe", "nodejs.exe"] : ["node", "nodejs"]) {
			const binary = path.join(directory, name);
			if (isExecutable(binary)) return binary;
		}
	}
	throw new Error(
		"Node.js is required to launch the Antigravity ACP supervisor; install node or set NODE to its executable path.",
	);
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function isReadableRegularFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.R_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export const DEFAULT_CA_BUNDLE_PATHS = [
	"/etc/ssl/certs/ca-bundle.crt",
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/ca-bundle.pem",
	"/etc/ssl/cert.pem",
];

export function resolveDefaultSslCertFile(
	env: NodeJS.ProcessEnv = process.env,
	isReadableFile: (filePath: string) => boolean = isReadableRegularFile,
): string | undefined {
	if (env.SSL_CERT_FILE && isReadableFile(env.SSL_CERT_FILE)) return env.SSL_CERT_FILE;
	if (env.NIX_SSL_CERT_FILE && isReadableFile(env.NIX_SSL_CERT_FILE)) return env.NIX_SSL_CERT_FILE;
	for (const candidate of DEFAULT_CA_BUNDLE_PATHS) {
		if (isReadableFile(candidate)) return candidate;
	}
	return undefined;
}

export function applyDefaultTlsEnvironment(
	baseEnv: NodeJS.ProcessEnv = process.env,
	isReadableFile: (filePath: string) => boolean = isReadableRegularFile,
): NodeJS.ProcessEnv {
	const env = { ...baseEnv };
	if (!env.SSL_CERT_FILE) {
		const certFile = resolveDefaultSslCertFile(env, isReadableFile);
		if (certFile) env.SSL_CERT_FILE = certFile;
	}
	return env;
}

export class AntigravityProcess implements AntigravityTransport {
	readonly generation = allocateProcessGeneration();
	readonly child: ChildProcessWithoutNullStreams;
	readonly input: ReadableStream<Uint8Array>;
	readonly output: WritableStream<Uint8Array>;
	readonly exited: Promise<ProcessExit>;
	private readonly stderr = new BoundedStderrTail(STDERR_LIMIT);
	private readonly stderrListeners = new Set<(line: string) => void>();
	private stderrLineBuffer = "";
	private ignoredStdoutNoise = 0;
	private settled = false;
	private closing?: Promise<void>;

	constructor(options: AntigravityProcessOptions) {
		const { command, args } = resolveProcessSpawn(options);
		let resolveExit!: (exit: ProcessExit) => void;
		this.exited = new Promise((resolve) => {
			resolveExit = resolve;
		});

		const baseEnv = applyCredentialStorageEnvironment(
			applyDefaultTlsEnvironment(applyAcpProxyEnvironment(options.env ?? process.env)),
			options.credentialStorage ?? {},
		);
		const env: NodeJS.ProcessEnv = options.accountGeminiHome
			? {
					...baseEnv,
					GEMINI_HOME: options.accountGeminiHome,
					AGY_ACP_FORCE_FILE_STORAGE: "1",
					SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
				}
			: baseEnv;
		if (env.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) {
			env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
		}
		const child = spawn(command, args, {
			cwd: path.resolve(options.cwd),
			env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
		});
		this.child = child;
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.stderr.push(chunk);
			if (this.stderrListeners.size > 0) this.pushStderrLines(chunk);
		});
		child.once("error", (cause) => {
			this.flushStderrLine();
			this.finish(resolveExit, null, null, `spawn failed: ${cause.message}`);
		});
		child.once("exit", (code, signal) => {
			this.flushStderrLine();
			this.finish(resolveExit, code, signal, this.stderr.text);
		});

		this.input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
		this.output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
	}

	get pid(): number | undefined {
		return this.child.pid;
	}

	get stderrTail(): string {
		return redactTail(this.stderr.text);
	}

	get ignoredStdoutNoiseLines(): number {
		return this.ignoredStdoutNoise;
	}

	recordCompatibilityNoise(): void {
		this.ignoredStdoutNoise += 1;
	}

	onStderrLine(listener: (line: string) => void): () => void {
		this.stderrListeners.add(listener);
		return () => {
			this.stderrListeners.delete(listener);
			if (this.stderrListeners.size === 0) this.stderrLineBuffer = "";
		};
	}

	private pushStderrLines(chunk: string): void {
		let combined = this.stderrLineBuffer + chunk;
		let offset = 0;
		for (;;) {
			const newline = combined.indexOf("\n", offset);
			if (newline === -1) break;
			let line = combined.slice(offset, newline);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			for (const listener of [...this.stderrListeners]) listener(line);
			offset = newline + 1;
		}
		const rest = combined.slice(offset);
		this.stderrLineBuffer = rest.length > STDERR_LIMIT ? rest.slice(-STDERR_LIMIT) : rest;
	}

	private flushStderrLine(): void {
		if (!this.stderrLineBuffer) return;
		const line = this.stderrLineBuffer.endsWith("\r") ? this.stderrLineBuffer.slice(0, -1) : this.stderrLineBuffer;
		this.stderrLineBuffer = "";
		if (!line) return;
		for (const listener of [...this.stderrListeners]) listener(line);
	}

	get alive(): boolean {
		// child.killed only records that kill() was called; it does not mean the
		// process has exited. Keep it alive until exit/error settles.
		return !this.settled && this.child.exitCode === null;
	}

	async close(): Promise<void> {
		this.closing ??= this.closeOnce();
		return this.closing;
	}

	private async closeOnce(): Promise<void> {
		if (!this.alive) return;
		// ACP ends a session when stdin closes, and PyInstaller's onefile
		// bootloader removes its %TEMP%\_MEI* directory only after that clean
		// exit. Windows taskkill without /F cannot deliver a close to a
		// windowless console child, so the EOF is the graceful signal there.
		this.endInput();
		this.signal("SIGTERM");
		const graceMs = process.platform === "win32" ? WINDOWS_KILL_GRACE_MS : KILL_GRACE_MS;
		const exited = await Promise.race([
			this.exited.then(() => true),
			delay(graceMs).then(() => false),
		]);
		if (!exited && this.alive) {
			this.signal("SIGKILL");
			await Promise.race([
				this.exited.then(() => true),
				delay(KILL_GRACE_MS).then(() => false),
			]);
		}
	}

	// End the ACP input through the Web adapter, not the raw pipe. The adapter
	// enters its closing state first, so a later SDK write is rejected there
	// instead of reaching Node after stdin.end().
	private endInput(): void {
		if (!this.alive) return;
		try {
			const writer = this.output.getWriter();
			void writer.close().catch(() => undefined).finally(() => writer.releaseLock());
		} catch {
			// A concurrent ACP frame holds the lock for the length of one write.
			const timer = setTimeout(() => this.endInput(), 25);
			timer.unref?.();
		}
	}

	private signal(signal: NodeJS.Signals): void {
		try {
			if (process.platform === "win32" && this.child.pid) {
				const args = ["/PID", String(this.child.pid), "/T"];
				if (signal === "SIGKILL") args.push("/F");
				const killer = spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
				killer.on("error", () => {
					try { this.child.kill(signal); } catch { /* The tree is already gone. */ }
				});
				return;
			}
			if (this.child.pid) process.kill(-this.child.pid, signal);
			else this.child.kill(signal);
		} catch {
			// ESRCH means the process tree is already gone.
		}
	}

	private finish(
		resolve: (exit: ProcessExit) => void,
		code: number | null,
		signal: NodeJS.Signals | null,
		stderrTail: string,
	): void {
		if (this.settled) return;
		this.settled = true;
		resolve({ code, signal, stderrTail: redactTail(stderrTail) });
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

