import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const INSTALL_LOCK_TIMEOUT_MS = 45 * 60_000;
const LOCK_POLL_MS = 250;
const LOCK_STALE_MS = INSTALL_LOCK_TIMEOUT_MS + 5 * 60_000;
const LOCK_OWNER_FILE = "owner.json";
const LOCK_TAKEOVER_CLAIM = ".stale-takeover";
const LOCK_CLAIM_STALE_MS = 1_000;

interface LockOwner {
	pid: number;
	createdAt: number;
	token: string;
}

interface LockRecord {
	pid?: unknown;
	createdAt?: unknown;
	token?: unknown;
}

function readLockRecord(file: string): LockRecord | undefined {
	try {
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		return value as LockRecord;
	} catch {
		return undefined;
	}
}

function validLockOwner(record: LockRecord | undefined): record is LockOwner {
	return (
		typeof record?.pid === "number" && Number.isInteger(record.pid) && record.pid > 0 &&
		typeof record.createdAt === "number" && typeof record.token === "string"
	);
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to another user. Only
		// ESRCH proves it is gone; unknown errors must not steal a live lock.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export function isStaleLock(lock: string): boolean {
	const record = readLockRecord(path.join(lock, LOCK_OWNER_FILE));
	if (record) {
		if (typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
			// A live PID never expires by age, even if its timestamp is old.
			return !processIsAlive(record.pid);
		}
		if (typeof record.createdAt !== "number") return true;
		return Date.now() - record.createdAt > LOCK_STALE_MS;
	}
	try {
		return Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
	} catch {
		return true;
	}
}

function readTakeoverClaim(claim: string): LockOwner | undefined {
	const record = readLockRecord(claim);
	return validLockOwner(record) ? record : undefined;
}

function ownsTakeoverClaim(lock: string, ownerToken: string): boolean {
	return readTakeoverClaim(path.join(lock, LOCK_TAKEOVER_CLAIM))?.token === ownerToken;
}

function releaseTakeoverClaim(lock: string, ownerToken: string): void {
	if (!ownsTakeoverClaim(lock, ownerToken)) return;
	try {
		fs.rmSync(path.join(lock, LOCK_TAKEOVER_CLAIM), { force: true });
	} catch {
		// The lock or claim is already gone.
	}
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
	if (left.dev !== right.dev || left.ino !== right.ino) return false;
	if (left.ino !== 0) return true;
	return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

// A claim left by a crashed taker must not block recovery forever. Rename the
// observed claim to a unique quarantine path, then verify that the moved file
// is the same one we inspected. If another taker won the race, put its claim
// back instead of deleting it.
function recoverStaleTakeoverClaim(lock: string): boolean {
	const claim = path.join(lock, LOCK_TAKEOVER_CLAIM);
	let observed: fs.Stats;
	try {
		observed = fs.lstatSync(claim);
	} catch {
		return true;
	}
	const record = observed.isFile() ? readLockRecord(claim) : undefined;
	if (record && typeof record.pid === "number" && Number.isInteger(record.pid) && record.pid > 0) {
		if (processIsAlive(record.pid)) return false;
	} else if (Date.now() - observed.mtimeMs <= LOCK_CLAIM_STALE_MS) {
		// A concurrent taker may still be writing its claim.
		return false;
	}
	const quarantine = path.join(lock, `.stale-takeover-${process.pid}-${randomUUID()}`);
	try {
		fs.renameSync(claim, quarantine);
	} catch {
		return false;
	}
	let moved: fs.Stats;
	try {
		moved = fs.lstatSync(quarantine);
	} catch {
		return true;
	}
	if (!sameFile(observed, moved)) {
		try {
			fs.linkSync(quarantine, claim);
			fs.rmSync(quarantine, { force: true });
		} catch {
			// Leave the quarantined claim; its owner will fail closed.
		}
		return false;
	}
	fs.rmSync(quarantine, { recursive: true, force: true });
	return true;
}

export function tryClaimStaleLock(lock: string, ownerToken: string): boolean {
	const claim = path.join(lock, LOCK_TAKEOVER_CLAIM);
	const record: LockOwner = { pid: process.pid, createdAt: Date.now(), token: ownerToken };
	for (;;) {
		try {
			fs.writeFileSync(claim, JSON.stringify(record), { flag: "wx", mode: 0o600 });
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return false;
			if (code !== "EEXIST") throw error;
		}
		const existing = readLockRecord(claim);
		if (existing?.token === ownerToken && existing.pid === process.pid) return true;
		if (!recoverStaleTakeoverClaim(lock)) return false;
	}
}

export async function withInstallLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = path.join(root, ".update-lock");
	const ownerToken = randomUUID();
	const deadline = Date.now() + INSTALL_LOCK_TIMEOUT_MS;
	for (;;) {
		let created = false;
		try {
			fs.mkdirSync(lock, { mode: 0o700 });
			created = true;
			fs.writeFileSync(path.join(lock, LOCK_OWNER_FILE), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: ownerToken }), {
				mode: 0o600,
			});
			break;
		} catch (error) {
			if (created) {
				try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* Best effort. */ }
				throw error;
			}
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (isStaleLock(lock) && tryClaimStaleLock(lock, ownerToken)) {
				if (ownsTakeoverClaim(lock, ownerToken) && isStaleLock(lock)) {
					try {
						fs.rmSync(lock, { recursive: true, force: true });
					} catch (error) {
						releaseTakeoverClaim(lock, ownerToken);
						throw error;
					}
					continue;
				}
				releaseTakeoverClaim(lock, ownerToken);
			}
			if (Date.now() >= deadline) throw new Error("Timed out waiting for another ACP runtime update");
			await delay(LOCK_POLL_MS);
		}
	}
	try {
		return await operation();
	} finally {
		// A stale-lock takeover may have replaced this directory while the
		// operation was running. Never remove the new owner's lock.
		try {
			if (readLockRecord(path.join(lock, LOCK_OWNER_FILE))?.token === ownerToken) {
				fs.rmSync(lock, { recursive: true, force: true });
			}
		} catch {
			// The lock is already gone or owned by someone else.
		}
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}
