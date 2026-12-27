#!/usr/bin/env node

import { spawn } from "node:child_process";

// SSL_CERT_FILE is resolved by AntigravityProcess.applyDefaultTlsEnvironment
// before this supervisor is spawned; the supervisor passes its environment
// through to the agent unchanged.

const forwarded = process.argv.slice(2);
const genericCommand = forwarded[0] === "--command";
if (genericCommand) forwarded.shift();
const [entryOrCommand, ...forwardedArgs] = forwarded;
if (!entryOrCommand) {
	process.stderr.write("Antigravity ACP supervisor: missing agent command\n");
	process.exit(64);
}
const agentCommand = genericCommand ? entryOrCommand : process.execPath;
const agentArgs = genericCommand ? forwardedArgs : [entryOrCommand, ...forwardedArgs];

const parentPid = process.ppid;
const windowsBatch = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(agentCommand);
// cmd.exe takes this command line verbatim. Quoting every argument keeps the
// whitespace and metacharacters of a profile path literal, and the batch's %*
// forwards the quotes untouched. Quotes, percent signs and newlines cannot be
// made safe that way, and the wrapper's custom-agent branch expands `!`, so
// refuse them instead of launching agy against a different path.
const batchUnsafe = process.env.OMP_ACP_AGENT ? /["%!\r\n]/u : /["%\r\n]/u;
if (windowsBatch && (batchUnsafe.test(agentCommand) || agentArgs.some((arg) => batchUnsafe.test(arg)))) {
	process.stderr.write("Antigravity ACP supervisor: Windows batch paths and arguments may not contain quotes, percent signs, or newlines\n");
	process.exit(64);
}
const agent = windowsBatch
	? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/e:on", "/v:off", "/c", `call "${agentCommand}"`, ...agentArgs.map((arg) => `"${arg}"`)], {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		windowsVerbatimArguments: true,
		detached: false,
		env: process.env,
	})
	: spawn(agentCommand, agentArgs, {
		stdio: ["pipe", "pipe", "pipe"],
		shell: false,
		windowsHide: true,
		// Give Antigravity and every tool it starts a group separate from the watchdog.
		detached: process.platform !== "win32",
		env: process.env,
	});

// PyInstaller's onefile bootloader removes its %TEMP%\_MEI* directory only
// after a clean exit, and NTFS cleanup of a large runtime takes seconds. On
// Windows the graceful path is stdin EOF, so the forced kill waits longer.
const AGENT_GRACE_MS = process.platform === "win32" ? 10_000 : 750;

let shuttingDown = false;
let shutdownExitCode;
let hardKillTimer;

agent.stdin.on("error", () => {});
process.stdout.on("error", () => shutdown("ACP stdout failed", 0));
process.stderr.on("error", () => shutdown("ACP stderr failed", 0));

const stdoutDone = new Promise((resolve) => {
	agent.stdout.once("end", resolve);
	agent.stdout.once("close", resolve);
	agent.stdout.once("error", resolve);
});
const stderrDone = new Promise((resolve) => {
	agent.stderr.once("end", resolve);
	agent.stderr.once("close", resolve);
	agent.stderr.once("error", resolve);
});

process.stdin.pipe(agent.stdin);
agent.stdout.pipe(process.stdout);
agent.stderr.pipe(process.stderr);

const parentWatch = setInterval(() => {
	try {
		process.kill(parentPid, 0);
	} catch {
		shutdown("parent exited", 0);
	}
}, 500);
parentWatch.unref();

process.stdin.once("end", () => shutdown("ACP stdin closed", 0));
process.stdin.once("error", () => shutdown("ACP stdin failed", 1));
process.once("SIGTERM", () => shutdown("SIGTERM", 0));
process.once("SIGINT", () => shutdown("SIGINT", 0));
process.once("SIGHUP", () => shutdown("SIGHUP", 0));

agent.once("error", (error) => {
	process.stderr.write(`Antigravity ACP supervisor: ${error.message}\n`);
	shutdown("agent spawn failed", 1);
});
agent.once("exit", (code, signal) => {
	clearInterval(parentWatch);
	if (hardKillTimer) clearTimeout(hardKillTimer);
	process.stdin.unpipe(agent.stdin);
	process.stdin.destroy();
	if (!shuttingDown && signal) process.stderr.write(`Antigravity ACP agent exited on ${signal}\n`);
	const exitCode = code ?? (signal ? 1 : 0);
	const finalExitCode = shuttingDown && shutdownExitCode === 0 ? 0 : exitCode;
	// Wait briefly for piped stdout/stderr to finish draining before ending
	// forwarded stdout, so trailing RPC frames and crash diagnostics survive.
	const drain = Promise.race([
		Promise.allSettled([stdoutDone, stderrDone]),
		new Promise((resolve) => {
			const timer = setTimeout(resolve, 250);
			timer.unref();
		}),
	]);
	// The agent can exit while tool subprocesses keep its process group alive.
	// Kill the remaining group before closing the supervisor, otherwise those
	// children are reparented and survive logout/shutdown.
	void Promise.allSettled([drain, signalAgent("SIGKILL")]).finally(() => {
		if (process.stdout.destroyed || !process.stdout.writable) {
			process.exit(finalExitCode);
			return;
		}
		// End forwarded stdout so the parent SDK closes immediately, then exit even
		// though the original parent may still hold its pipe descriptors open.
		process.stdout.end(() => process.exit(finalExitCode));
	});
});

function shutdown(_reason, exitCode) {
	if (shuttingDown) return;
	shuttingDown = true;
	shutdownExitCode = exitCode;
	clearInterval(parentWatch);
	process.exitCode = exitCode;
	try {
		process.stdin.unpipe(agent.stdin);
		agent.stdin.end();
	} catch {
		// Agent input already closed.
	}
	if (!agent.pid) {
		process.exit(exitCode);
		return;
	}
	signalAgent("SIGTERM");
	hardKillTimer = setTimeout(() => {
		void signalAgent("SIGKILL").finally(() => process.exit(exitCode));
	}, AGENT_GRACE_MS);
	// This timer must remain referenced: the watchdog owns killing the detached
	// agent process group before it is allowed to exit.
}

function signalAgent(signal) {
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
					try { agent.kill(signal); } catch { /* The tree is already gone. */ }
					finish();
				});
				killer.once("exit", finish);
				// Never let a stuck taskkill hold the supervisor forever.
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
