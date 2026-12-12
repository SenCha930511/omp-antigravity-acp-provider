import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { isPidAlive } from "./shared-daemon-protocol.ts";

const execute = promisify(execFile);
const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");

/** A start ID is stable across exec and reparenting. null means a zombie;
 * undefined means the OS could not establish identity, not proof of exit. */
export async function processStartId(pid: number): Promise<string | null | undefined> {
	try {
		if (process.platform === "linux") {
			// comm can contain spaces and ')'. Field 22 is ticks since boot.
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (fields[0] === "Z") return null;
			const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			return boot && fields[19] ? `${boot}:${fields[19]}` : undefined;
		}
		if (process.platform === "win32") {
			const { stdout } = await execute(path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe"), [
				"-NoProfile", "-NonInteractive", "-Command",
				`(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
			], { windowsHide: true, timeout: 5_000 });
			const start = stdout.trim();
			return /^\d+$/u.test(start) ? start : undefined;
		}
		// BSD/macOS ps reports a calendar time. Independent clients can have
		// different locales and time zones, so fix both for exact comparison.
		const { stdout } = await execute("/bin/ps", ["-p", String(pid), "-o", "state=", "-o", "lstart="], {
			env: { LC_ALL: "C", TZ: "UTC" }, timeout: 2_000,
		});
		const [state, ...start] = stdout.trim().split(/\s+/u);
		if (state?.startsWith("Z")) return null;
		return start.join(" ") || undefined;
	} catch {
		return undefined;
	}
}

export async function processOwnership(pid: number, expected: string | undefined): Promise<"owned" | "gone" | "unknown"> {
	if (!isPidAlive(pid)) return "gone";
	if (!expected) return "unknown";
	const actual = await processStartId(pid);
	if (actual === null || !isPidAlive(pid)) return "gone";
	if (!actual) return "unknown";
	return actual === expected ? "owned" : "gone";
}

/** Both POSIX roots are spawned detached. Never fall back to a bare PID:
 * either signal the entire group/tree or let the caller detect a survivor. */
export async function signalProcessTree(pid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
	if (pid <= 1 || pid === process.pid) return;
	try {
		if (process.platform === "win32") {
			const args = ["/PID", String(pid), "/T"];
			if (signal === "SIGKILL") args.push("/F");
			await execute(path.join(system32, "taskkill.exe"), args, { windowsHide: true, timeout: 1_000 });
		} else {
			process.kill(-pid, signal);
		}
	} catch {
		// The tree may have exited between verification and signalling.
	}
}
