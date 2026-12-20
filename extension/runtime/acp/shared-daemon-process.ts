import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { isPidAlive } from "./shared-daemon-protocol.ts";

const execute = promisify(execFile);
const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const powershell = path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
const START_ID_TIMEOUT_MS = 8_000;

/** A start ID is stable across exec and reparenting. null means a zombie;
 * undefined means the OS could not establish identity, not proof of exit. */
export async function processStartId(pid: number): Promise<string | null | undefined> {
	if (process.platform === "win32") return (await processStartIds([pid])).get(pid);
	try {
		if (process.platform === "linux") {
			// comm can contain spaces and ')'. Field 22 is ticks since boot.
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (fields[0] === "Z") return null;
			const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			return boot && fields[19] ? `${boot}:${fields[19]}` : undefined;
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

/** Windows pays a PowerShell cold start per query, so resolve every identity
 * in one invocation. Missing or unparseable pids stay absent from the map. */
export async function processStartIds(pids: readonly number[]): Promise<Map<number, string | null | undefined>> {
	const identities = new Map<number, string | null | undefined>();
	if (pids.length === 0) return identities;
	if (process.platform !== "win32") {
		await Promise.all(pids.map(async (pid) => {
			identities.set(pid, await processStartId(pid));
		}));
		return identities;
	}
	const validPids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
	if (validPids.length === 0) return identities;
	try {
		const { stdout } = await execute(powershell, [
			"-NoProfile", "-NonInteractive", "-Command",
			`Get-Process -Id ${validPids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { try { "$($_.Id) $($_.StartTime.ToFileTimeUtc())" } catch { } }`,
		], { windowsHide: true, timeout: START_ID_TIMEOUT_MS });
		for (const line of stdout.split(/\r?\n/u)) {
			const match = /^(\d+)\s+(\d+)$/u.exec(line.trim());
			if (match) identities.set(Number(match[1]), match[2]);
		}
	} catch {}
	return identities;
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
