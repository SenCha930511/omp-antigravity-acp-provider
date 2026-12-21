import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { TierConnection } from "./runtime.mjs";

export interface WarmRoleEntry {
  connection: TierConnection;
  cwd: string;
  credentialKey: string;
  generation?: number;
}

// A successful put transfers cwd ownership to the pool; take transfers it back.
export interface WarmRolePool {
  generation(): number;
  take(credentialKey: string, expectedGeneration?: number): WarmRoleEntry | undefined;
  put(entry: WarmRoleEntry): boolean;
  invalidate(): void;
  drain(timeoutMs?: number): Promise<void>;
  readonly size: number;
}

interface WarmRoleSlot {
  entry: WarmRoleEntry;
  idleTimer?: NodeJS.Timeout;
}

export function createWarmRolePool(options: {
  maxSlots?: number;
  ttlMs: number;
  enabled: () => boolean;
  disposed: () => boolean;
  onCloseConnection?: (connection: TierConnection) => Promise<void>;
}): WarmRolePool {
  const maxSlots = options.maxSlots ?? 2;
  if (!Number.isSafeInteger(maxSlots) || maxSlots < 1) throw new RangeError("Warm role pool requires a positive integer slot limit.");
  let currentGeneration = 0;
  const idle: WarmRoleSlot[] = [];
  const closings = new Set<Promise<void>>();
  const exitWatched = new WeakSet<object>();

  function remove(slot: WarmRoleSlot): boolean {
    const index = idle.indexOf(slot);
    if (index === -1) return false;
    idle.splice(index, 1);
    clearTimeout(slot.idleTimer);
    return true;
  }

  function cleanUp({ connection, cwd }: WarmRoleEntry, alreadyExited = false): void {
    const closing = Promise.resolve().then(async () => {
      try {
        if (!alreadyExited) {
          if (options.onCloseConnection) await options.onCloseConnection(connection);
          else await connection.close();
        }
      } catch { /* Still remove the connection workspace if close fails. */ }
      await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    });
    closings.add(closing);
    void closing.then(() => { closings.delete(closing); });
  }

  function watchExit(connection: TierConnection): void {
    const exited = connection.process?.exited;
    if (!exited || exitWatched.has(connection)) return;
    exitWatched.add(connection);
    void exited.finally(() => {
      // The process can exit after checkout. Only idle workspaces belong to us.
      const slot = idle.find(slot => slot.entry.connection === connection);
      if (slot && remove(slot)) cleanUp(slot.entry, true);
    }).catch(() => undefined);
  }

  function invalidate(): void {
    currentGeneration += 1;
    for (const slot of idle.splice(0)) {
      clearTimeout(slot.idleTimer);
      cleanUp(slot.entry);
    }
  }

  return {
    generation: () => currentGeneration,
    get size() { return idle.length; },
    take(credentialKey, expectedGeneration) {
      if (expectedGeneration !== undefined && expectedGeneration !== currentGeneration) return;
      for (let index = idle.length - 1; index >= 0; index--) {
        const slot = idle[index];
        if (slot.entry.credentialKey !== credentialKey) continue;
        remove(slot);
        if (slot.entry.connection.process?.alive === false) cleanUp(slot.entry);
        else return slot.entry;
      }
    },
    put(entry) {
      if (!options.enabled() || options.disposed() || idle.length >= maxSlots || entry.connection.process?.alive === false) return false;
      if (entry.generation !== undefined && entry.generation !== currentGeneration) return false;
      if (idle.some(slot => slot.entry.connection === entry.connection)) return false;
      const slot: WarmRoleSlot = { entry };
      idle.push(slot);
      if (options.ttlMs > 0) {
        slot.idleTimer = setTimeout(() => {
          if (remove(slot)) cleanUp(entry);
        }, options.ttlMs);
        slot.idleTimer.unref?.();
      }
      watchExit(entry.connection);
      return true;
    },
    invalidate,
    async drain(timeoutMs = 5_000) {
      invalidate();
      if (!closings.size || timeoutMs <= 0) return;
      const timer = new AbortController();
      const deadline = delay(timeoutMs, false, { signal: timer.signal, ref: false });
      try {
        while (closings.size) {
          if (!await Promise.race([Promise.allSettled([...closings]).then(() => true), deadline])) break;
        }
      } finally { timer.abort(); }
    },
  };
}
