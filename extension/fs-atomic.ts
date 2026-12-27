import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function isMissingFileError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function writeFileAtomic(file: string, content: string | Buffer, mode = 0o600): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(directory, 0o700); } catch { /* Best effort on platforms without POSIX modes. */ }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { mode });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeJsonAtomic(file: string, value: unknown, pretty = true): void {
  const serialized = pretty ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`;
  writeFileAtomic(file, serialized, 0o600);
}

function clearStaleConfigLock(lockPath: string): boolean {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > 30_000) {
      fs.rmSync(lockPath, { force: true });
      return true;
    }
    let pid: unknown;
    try { pid = (JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown }).pid; } catch {}
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
    try { process.kill(pid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function withConfigLock<T>(configPath: string, action: () => T): T {
  const lockPath = `${configPath}.lock`;
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  let lockFd: number | undefined;
  try {
    lockFd = fs.openSync(lockPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && clearStaleConfigLock(lockPath)) {
      try { lockFd = fs.openSync(lockPath, "wx"); } catch (retryError) {
        throw new Error("Antigravity config is locked by another writer", { cause: retryError });
      }
    } else {
      throw new Error("Antigravity config is locked by another writer", { cause: error });
    }
  }
  try { fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
  try { return action(); } finally {
    if (lockFd !== undefined) {
      try { fs.closeSync(lockFd); } catch {}
      try { fs.rmSync(lockPath, { force: true }); } catch {}
    }
  }
}
