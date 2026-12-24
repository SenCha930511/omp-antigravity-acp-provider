import fs from "node:fs";
import afs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { lock } from "proper-lockfile";
import { releaseAfter } from "./lock-release.ts";
import { resolveAntigravityAcpDirectory } from "./runtime/acp/antigravity.ts";
import { isMissingFileError, writeJsonAtomic } from "./fs-atomic.ts";
import { AcpSessionStore, registerSessionStoreCleanup, type BranchMapping } from "./session-store.ts";
import { sourceRoot, sourceId, findSources, type OmpSessionSource, type OmpSourceScan } from "./omp-session-source.ts";
export type CleanupMode = "off" | "conservative" | "timeout" | "balanced";
export interface CleanupPolicy { mode: CleanupMode; idleDays: number; maxSessions?: number; maxBytes?: number; orphanGraceDays?: number; recoveryDays?: number; batchSize?: number }
const DEFAULT: CleanupPolicy = { mode: "conservative", idleDays: 7 };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
interface Lease { token: string; pid: number; serverPid: number }
interface Record {
  id: string;
  owned: boolean;
  lastUsed: number;
  leases: Lease[];
  retiredFor?: string;
  replaced?: boolean;
  disposableAt?: number;
  disposableFor?: string;
  confirmedAt?: number;
  orphanedAt?: number;
  ompSource?: OmpSessionSource;
  sourceOwner?: string;
  sourceDeleted?: boolean;
}
interface Registry { version: 1; sessions: Record[] }
const tails = new Map<string, Promise<unknown>>();
function validate(p: CleanupPolicy): CleanupPolicy {
  if (!p || !["off", "conservative", "timeout", "balanced"].includes(p.mode) || !Number.isFinite(p.idleDays) || p.idleDays < 1 / 24 || p.idleDays > 3650) throw new Error("Cleanup requires off|conservative|timeout|balanced and idleDays between 1/24 and 3650");
  for (const k of ["maxSessions", "maxBytes", "batchSize"] as const) if (p[k] !== undefined && (!Number.isSafeInteger(p[k]) || p[k]! < (k === "batchSize" ? 1 : 0) || (k === "batchSize" && p[k]! > 100))) throw new Error(`Invalid cleanup ${k}`);
  if (p.orphanGraceDays !== undefined && (!Number.isFinite(p.orphanGraceDays) || p.orphanGraceDays < 1 / 24 || p.orphanGraceDays > 3650)) throw new Error("Invalid orphanGraceDays");
  if (p.recoveryDays !== undefined && (!Number.isFinite(p.recoveryDays) || p.recoveryDays < 1 / 24 || p.recoveryDays > 3650)) throw new Error("Invalid recoveryDays");
  return { mode: p.mode, idleDays: p.idleDays, ...Object.fromEntries(["maxSessions", "maxBytes", "orphanGraceDays", "recoveryDays", "batchSize"].filter(k => p[k as keyof CleanupPolicy] !== undefined).map(k => [k, p[k as keyof CleanupPolicy]])) };
}
export function loadCleanupPolicy(file: string): CleanupPolicy { try { return validate(JSON.parse(fs.readFileSync(file, "utf8"))); } catch (e) { if (isMissingFileError(e)) return { ...DEFAULT }; throw e; } }
export function saveCleanupPolicy(file: string, p: CleanupPolicy) { writeJsonAtomic(file, validate(p), false); }
function live(pid: number) { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } }
const group = (key: string) => createHash("sha256").update(key).digest("hex");

// Ownership, mapped sessions and live leases are protected independently of
// quota. Keep the cross-process lease lock during asynchronous file deletion.
export class SessionCleanup {
  readonly policyPath: string;
  private readonly registryPath: string;
  private readonly sessionStore: AcpSessionStore;
  private timer?: NodeJS.Timeout;
  private nextBatch?: NodeJS.Timeout;
  private collecting?: Promise<number>;
  private readonly touched = new Map<string, number>();
  private readonly lastTouchPersisted = new Map<string, number>();
  private readonly storeRetired = new Map<string, string>();
  private readonly storeDiscarded = new Map<string, number>();
  private readonly intents: Array<(r: Registry) => void | Promise<void>> = [];
  // Lock-wait budget clock, kept separate from the constructor's policy
  // clock: advancing retention time must never spend a lock budget, and
  // advancing a lock budget must never age out sessions.
  private acquireRetry: { now: () => number; sleep: (ms: number) => Promise<void> } = {
    now: Date.now,
    sleep: ms => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); }),
  };
  private report = { owned: 0, active: 0, mapped: 0, unmapped: 0, ownedBytes: 0, overBudget: false, removed: 0, removedMapped: 0, reclaimedBytes: 0, retainedForRecovery: 0, failures: 0, deferred: 0 };
  constructor(private readonly stateDir: string, readonly acpDir = resolveAntigravityAcpDirectory(), private readonly now = Date.now, private readonly isLive = live) {
    this.policyPath = path.join(stateDir, "cleanup.json");
    this.sessionStore = new AcpSessionStore(path.join(stateDir, "sessions.json"));
    this.registryPath = path.join(stateDir, `cleanup-sessions-${createHash("sha256").update(path.resolve(acpDir)).digest("hex").slice(0, 16)}.json`);
    registerSessionStoreCleanup(stateDir, this);
  }
  configure(mode: CleanupMode, idleDays?: number) {
    const policy = loadCleanupPolicy(this.policyPath);
    saveCleanupPolicy(this.policyPath, { ...policy, mode, idleDays: idleDays ?? (mode === "balanced" ? 7 : policy.idleDays),
      ...(mode === "balanced" ? { maxSessions: policy.maxSessions ?? 50, maxBytes: policy.maxBytes ?? 512 * 1024 * 1024,
        orphanGraceDays: policy.orphanGraceDays ?? 1, recoveryDays: policy.recoveryDays ?? 1 } : {}) });
  }
  budget(maxSessions: number, maxBytes: number) { saveCleanupPolicy(this.policyPath, { ...loadCleanupPolicy(this.policyPath), maxSessions, maxBytes }); }
  async trackSource(id: string, file: string) {
    // A managed root independent of cwd also covers OMP named profiles.
    const root = path.resolve(this.stateDir, "..", "sessions");
    const relative = path.relative(root, file);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || !file.endsWith(".jsonl")) return;
    const stat = await sourceRoot(root);
    let current = root;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      if ((await afs.lstat(current)).isSymbolicLink()) throw new Error("Symlinked OMP session path");
    }
    const headerId = await sourceId(file);
    if (!headerId) return;
    const rotated = id !== headerId;
    const resolvedFile = path.resolve(file);
    let released = false;
    await this.transaction(async registry => {
      const mappings = await this.sessionStore.listMappings();
      const mappedAcpIds = new Set(mappings.filter(m => !m.ambiguous && m.piSessionId === id).map(m => m.acpSessionId));
      if (!mappedAcpIds.size) return;
      const oldIds = rotated ? new Set(mappings.filter(m => !m.ambiguous && m.piSessionId === headerId).map(m => m.acpSessionId)) : undefined;
      for (const record of registry.sessions) {
        if (!record.owned) continue;
        if (mappedAcpIds.has(record.id)) {
          record.ompSource = { id: headerId, file: resolvedFile, root, device: stat.dev, inode: stat.ino };
          record.sourceOwner = group(id);
          delete record.sourceDeleted;
        } else if (oldIds?.has(record.id) && record.ompSource?.file === resolvedFile && record.ompSource.id === headerId) {
          record.disposableAt ??= this.now();
          record.disposableFor = group(headerId);
          released = true;
        }
      }
    });
    if (released) await this.transaction((registry, assertLocked) => this.unmapReleased(registry, assertLocked));
  }
  status() { return { ...loadCleanupPolicy(this.policyPath), ...this.report, warning: this.report.overBudget ? "Soft budget exceeded; active and recently used sessions remain protected" : undefined, pendingLifecycleUpdates: this.intents.length, file: this.policyPath, scope: "adapter-owned local ACP data" }; }
  start() { if (this.timer) return; void this.collect(); this.timer = setInterval(() => { void this.collect(); }, 15 * 60_000); this.timer.unref(); }
  async stop() { clearInterval(this.timer); clearTimeout(this.nextBatch); this.timer = undefined; this.nextBatch = undefined; await this.flushStoreNotes(); await this.collecting; await tails.get(this.registryPath)?.catch(() => {}); }
  private transaction<T>(action: (r: Registry, assertLocked: () => void) => T | Promise<T>): Promise<T> {
    const pending = (tails.get(this.registryPath) ?? Promise.resolve()).catch(() => {}).then(async () => {
      await afs.mkdir(path.dirname(this.registryPath), { recursive: true, mode: 0o700 });
      let compromised: Error | undefined;
      const assertLocked = () => { if (compromised) throw compromised; };
      const release = await lock(this.registryPath, { realpath: false, stale: 600_000, retries: 0,
        onCompromised: (error: Error) => { compromised = error; } });
      let primaryFailed = false;
      try {
        assertLocked();
        let r: Registry = { version: 1, sessions: [] };
        try { r = JSON.parse(await afs.readFile(this.registryPath, "utf8")); } catch (e) { if (!isMissingFileError(e)) throw e; }
        if (r.version !== 1 || !Array.isArray(r.sessions) || !r.sessions.every(v => UUID.test(v.id) && typeof v.owned === "boolean" && Number.isFinite(v.lastUsed) && Array.isArray(v.leases) &&
          (v.replaced === undefined || typeof v.replaced === "boolean") && (v.orphanedAt === undefined || Number.isFinite(v.orphanedAt)) && (v.retiredFor === undefined || /^[a-f0-9]{64}$/.test(v.retiredFor)) &&
          (v.disposableAt === undefined || Number.isFinite(v.disposableAt)) && (v.confirmedAt === undefined || Number.isFinite(v.confirmedAt)) &&
          (v.disposableFor === undefined || (typeof v.disposableFor === "string" && /^[a-f0-9]{64}$/.test(v.disposableFor) && Number.isFinite(v.disposableAt))) &&
          (v.sourceOwner === undefined || (typeof v.sourceOwner === "string" && /^[a-f0-9]{64}$/.test(v.sourceOwner))) &&
          (v.sourceDeleted === undefined || typeof v.sourceDeleted === "boolean") &&
          (v.ompSource === undefined || (typeof v.ompSource.id === "string" && typeof v.ompSource.file === "string" && typeof v.ompSource.root === "string" && Number.isFinite(v.ompSource.device) && Number.isFinite(v.ompSource.inode) && (v.ompSource.missingSince === undefined || Number.isFinite(v.ompSource.missingSince)))) &&
          v.leases.every(l => typeof l.token === "string" && Number.isSafeInteger(l.pid) && l.pid > 0 && Number.isSafeInteger(l.serverPid) && l.serverPid > 0))) throw new Error("Invalid ACP cleanup registry; refusing deletion");
        if (new Set(r.sessions.map(v => v.id.toLowerCase())).size !== r.sessions.length) throw new Error("Duplicate ACP cleanup ownership; refusing deletion");
        const transactionRetirements = new Map(this.storeRetired);
        const transactionDiscards = new Map(this.storeDiscarded);
        const applyStoreNotes = () => {
          for (const [id, keyGroup] of transactionRetirements) {
            const v = r.sessions.find(s => s.id === id);
            if (v?.owned && v.retiredFor === undefined && !v.replaced) {
              v.retiredFor = keyGroup;
              v.replaced = false;
            }
          }
          for (const [id, at] of transactionDiscards) {
            const v = r.sessions.find(s => s.id === id);
            if (v?.owned) {
              v.replaced = true;
              v.confirmedAt ??= at;
              v.disposableAt ??= at;
            }
          }
        };
        applyStoreNotes();
        const actions = this.intents.slice();
        for (const apply of actions) await apply(r);
        const appliedTouched = new Map<string, number>();
        for (const v of r.sessions) {
          const at = this.touched.get(v.id);
          if (at !== undefined) {
            v.lastUsed = Math.max(v.lastUsed, at);
            appliedTouched.set(v.id, at);
          }
        }
        assertLocked();
        const result = await action(r, assertLocked);
        applyStoreNotes();
        assertLocked();
        await this.writeRegistry(r);
        this.intents.splice(0, actions.length);
        for (const [id, keyGroup] of transactionRetirements) {
          if (this.storeRetired.get(id) === keyGroup) this.storeRetired.delete(id);
        }
        for (const [id, at] of transactionDiscards) {
          if (this.storeDiscarded.get(id) === at) this.storeDiscarded.delete(id);
        }
        const retained = new Set(r.sessions.map(v => v.id));
        for (const [id, at] of appliedTouched) {
          if (retained.has(id)) {
            const prev = this.lastTouchPersisted.get(id);
            if (prev === undefined || at > prev) this.lastTouchPersisted.set(id, at);
          }
        }
        for (const id of this.touched.keys()) {
          if (!retained.has(id)) {
            this.touched.delete(id);
            this.lastTouchPersisted.delete(id);
          }
        }
        for (const id of this.lastTouchPersisted.keys()) {
          if (!retained.has(id)) this.lastTouchPersisted.delete(id);
        }
        assertLocked();
        return result;
      } catch (error) {
        primaryFailed = true;
        throw error;
      } finally {
        await releaseAfter(release, primaryFailed, compromised);
      }
    });
    tails.set(this.registryPath, pending);
    void pending.finally(() => { if (tails.get(this.registryPath) === pending) tails.delete(this.registryPath); }).catch(() => {});
    return pending;
  }
  private async writeRegistry(registry: Registry) {
    const tmp = this.registryPath + "." + randomUUID() + ".tmp";
    try {
      await afs.writeFile(tmp, JSON.stringify(registry), { mode: 0o600, flag: "wx" });
      await afs.rename(tmp, this.registryPath);
    } finally { await afs.rm(tmp, { force: true }); }
  }
  async acquire(id: string, owned: boolean, serverPid: number, lockWaitMs = 0): Promise<string> {
    if (!UUID.test(id) || !Number.isSafeInteger(serverPid) || serverPid <= 0) throw new Error("Invalid ACP cleanup lease");
    let persistedAt = 0;
    const action = (r: Registry): string => {
      let v = r.sessions.find(v => v.id === id);
      if (!v) { v = { id, owned, lastUsed: this.now(), leases: [] }; r.sessions.push(v); }
      if (v.disposableFor) throw new Error("ACP session was finally released; reconstruct a new session from OMP history");
      const token = randomUUID(); v.leases.push({ token, pid: process.pid, serverPid }); v.lastUsed = this.now(); delete v.orphanedAt;
      persistedAt = v.lastUsed;
      this.touched.set(id, v.lastUsed); return token;
    };
    // Only the recovery path passes a budget; every other caller keeps the
    // raw ELOCKED identity and fails fast instead of queueing behind contention.
    const deadline = this.acquireRetry.now() + lockWaitMs;
    for (;;) {
      try {
        const token = await this.transaction(action);
        const prev = this.lastTouchPersisted.get(id);
        if (prev === undefined || persistedAt > prev) this.lastTouchPersisted.set(id, persistedAt);
        return token;
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || lockWaitMs <= 0) throw error;
        if (this.acquireRetry.now() >= deadline) throw new Error("Timed out acquiring the ACP cleanup lease", { cause: error });
        await this.acquireRetry.sleep(10);
      }
    }
  }
  // Capacity changes hold the cleanup lock across the conditional mapping
  // write. Acquire this before entering the mapping store's write queue.
  withProtectedSessions<T>(action: (ids: ReadonlySet<string>) => Promise<T>): Promise<T> {
    return this.transaction(registry => {
      const ids = new Set<string>();
      for (const record of registry.sessions) {
        if (record.leases.some(l => this.isLive(l.pid) || this.isLive(l.serverPid))) ids.add(record.id);
      }
      return action(ids);
    });
  }

  private async intent(action: (r: Registry) => void | Promise<void>) {
    if (this.intents.length >= 1024) throw new Error("Lifecycle retry queue full; preserving files");
    this.intents.push(action); try { await this.transaction(() => {}); } catch (e) { this.report.failures++; throw e; }
  }
  async release(token: string, background = false) { await this.intent(r => { for (const v of r.sessions) v.leases = v.leases.filter(l => l.token !== token); }); if (background) { void this.collect(); return 0; } return this.collect(); }
  async touch(id: string) {
    const now = this.now();
    this.touched.set(id, now);
    const persisted = this.lastTouchPersisted.get(id);
    if (persisted !== undefined && now - persisted < 60_000) return;
    await this.transaction(() => {});
  }
  noteStoreRetired(key: string, id: string) { this.storeRetired.set(id, group(key)); }
  noteStoreDiscarded(id: string) { this.storeDiscarded.set(id, this.now()); }
  async flushStoreNotes() {
    if (!this.storeRetired.size && !this.storeDiscarded.size) return;
    await this.transaction(() => {}).catch(() => {});
  }
  retire(key: string, id: string) { return this.intent(r => { const v = r.sessions.find(v => v.id === id); if (v?.owned) { v.retiredFor = group(key); v.replaced = false; delete v.confirmedAt; } }); }
  async confirm(key: string, replacement: string, background = false) {
    const owner = group(key);
    let confirmed = false;
    await this.intent(async registry => {
      let mapped: Set<string> | undefined;
      for (const record of registry.sessions) {
        if (record.id === replacement || record.retiredFor !== owner || record.replaced) continue;
        mapped ??= new Set((await this.sessionStore.listMappings()).map(m => m.acpSessionId));
        if (mapped.has(record.id)) continue;
        confirmed = true;
        record.replaced = true;
        record.confirmedAt ??= this.now();
      }
    });
    if (background) {
      if (confirmed || this.report.deferred > 0) void this.collect();
      return 0;
    }
    return this.collect();
  }
  async discard(id: string, background = false) {
    let changed = false;
    await this.intent(r => {
      const v = r.sessions.find(v => v.id === id);
      if (v?.owned) {
        changed = true;
        v.replaced = true;
        v.confirmedAt ??= this.now();
        v.disposableAt ??= this.now();
      }
    });
    if (background) {
      if (changed || this.report.deferred > 0) void this.collect();
      return 0;
    }
    return this.collect();
  }
  // OMP explicitly releases one-shot routing IDs after their final request.
  // Never infer disposability from an ID suffix or a generic runtime shutdown.
  async releaseSession(id: string) {
    const released = (await this.sessionStore.listMappings()).filter(m => m.piSessionId === id);
    if (!released.length || released.some(m => m.ambiguous)) return;
    await this.intent(registry => {
      for (const mapping of released) {
        const record = registry.sessions.find(v => v.owned && v.id === mapping.acpSessionId);
        if (!record) continue;
        // Persist the recovery marker before unmapping: after a crash either
        // a mapping still protects it, or the marker authorizes later cleanup.
        record.disposableAt ??= this.now();
        record.disposableFor = group(id);
      }
    });
    await this.transaction((registry, assertLocked) => this.unmapReleased(registry, assertLocked));
    void this.collect();
  }
  private async unmapReleased(registry: Registry, assertLocked: () => void) {
    const mappings = await this.sessionStore.listMappings();
    const disposable = new Map<string, string>();
    for (const record of registry.sessions) {
      if (record.owned && record.disposableFor && !record.leases.some(l => this.isLive(l.pid) || this.isLive(l.serverPid))) {
        disposable.set(record.id, record.disposableFor);
      }
    }
    const released = mappings.filter(m => !m.ambiguous && disposable.get(m.acpSessionId) === group(m.piSessionId));
    if (!released.length) return;
    assertLocked();
    // A contended release can be replayed by this very sweep. Commit those
    // intents before the second file changes, even if the sweep later fails.
    if (this.intents.length) await this.writeRegistry(registry);
    await this.sessionStore.removeMappings(released);
  }
  collect(): Promise<number> {
    if (this.collecting) return this.collecting;
    const pending = this.collectOnce().catch(() => { this.report.failures++; return 0; }); this.collecting = pending;
    void pending.finally(() => {
      if (this.collecting === pending) this.collecting = undefined;
      if (this.timer && this.report.deferred > 0 && !this.nextBatch) {
        this.nextBatch = setTimeout(() => { this.nextBatch = undefined; void this.collect(); }, 1000); this.nextBatch.unref();
      }
    }); return pending;
  }
  // The session tree can be large, so measure it before the registry lock to
  // keep lease acquisition responsive. The unlocked snapshot only selects
  // owned UUIDs to measure; the validated registry inside the transaction
  // still authorizes every retention and deletion decision.
  private async measureSizes(): Promise<ReadonlyMap<string, number | null>> {
    const sizes = new Map<string, number | null>();
    let snapshot: unknown;
    try { snapshot = JSON.parse(await afs.readFile(this.registryPath, "utf8")); } catch { return sizes; }
    if (typeof snapshot !== "object" || snapshot === null || !("sessions" in snapshot) || !Array.isArray(snapshot.sessions)) return sizes;
    const items: unknown[] = snapshot.sessions;
    const ids: string[] = [];
    for (const item of items) {
      if (typeof item !== "object" || item === null || !("id" in item) || !("owned" in item)) continue;
      if (item.owned !== true || typeof item.id !== "string" || !UUID.test(item.id)) continue;
      ids.push(item.id);
    }
    if (!ids.length) return sizes;
    let dirs: { conversations: string; brain: string };
    try { dirs = await this.verifyRoot(); } catch {
      // A failed root is a known failure for every record selected here; an
      // empty map would walk the same tree again under the lock after repair.
      for (const id of ids) sizes.set(id, null);
      return sizes;
    }
    for (const id of ids) {
      try {
        let size = 0;
        for (const target of this.targets(id, dirs)) size += await this.inspect(target);
        sizes.set(id, size);
      } catch { sizes.set(id, null); }
    }
    return sizes;
  }
  private async collectOnce() {
    const policy = loadCleanupPolicy(this.policyPath);
    const sizes = await this.measureSizes();
    return this.transaction(async (registry, assertLocked) => {
      // Use the same complete validation as checkpoint restoration. An array
      // alone cannot prove that a damaged mapping no longer protects data.
      // Durable final-release evidence also repairs a crash between registry
      // persistence and conditional mapping removal, including in off mode.
      if (registry.sessions.some(v => v.disposableFor)) await this.unmapReleased(registry, assertLocked);
      const mappings = await this.sessionStore.listMappings();
      const mapped = new Map(mappings.map(m => [m.acpSessionId, m]));
      const report = { owned: 0, active: 0, mapped: 0, unmapped: 0, ownedBytes: 0, overBudget: false, removed: 0, removedMapped: 0, reclaimedBytes: 0, retainedForRecovery: 0, failures: this.report.failures, deferred: 0 };
      let dirs: { conversations: string; brain: string } | undefined;
      const owned = [];
      const sourceScans = new Map<string, Promise<OmpSourceScan>>();
      for (const v of registry.sessions) {
        v.leases = v.leases.filter(l => this.isLive(l.pid) || this.isLive(l.serverPid)); if (!v.owned) continue;
        if (policy.mode !== "off" && v.ompSource && !v.leases.length) {
          // Re-prove eligibility even when the mapping was removed before a
          // crash, or a previous deletion batch left this record pending.
          delete v.sourceDeleted;
          try {
            const source = v.ompSource, root = path.resolve(this.stateDir, "..", "sessions");
            const relative = path.relative(root, source.file);
            if (source.root !== root || !relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error("Invalid source scope");
            const stat = await sourceRoot(root);
            if (stat.dev !== source.device || stat.ino !== source.inode) throw new Error("OMP storage changed; preserving session");
            let missing = false;
            try { await afs.lstat(source.file); } catch (e) { if (!isMissingFileError(e)) throw e; missing = true; }
            if (!missing) { delete source.missingSince; }
            else {
              if (!sourceScans.has(root)) sourceScans.set(root, findSources(root));
              const scan = await sourceScans.get(root)!;
              const moved = scan.sources.get(source.id);
              if (moved) { source.file = moved; delete source.missingSince; }
              else if (scan.complete) {
                if (source.missingSince === undefined) source.missingSince = this.now();
                else if (this.now() - source.missingSince >= 60000) {
                  const finalRoot = await sourceRoot(root);
                  if (finalRoot.dev !== source.device || finalRoot.ino !== source.inode) throw new Error("OMP storage changed during scan");
                  let restored = false;
                  try { await afs.lstat(source.file); restored = true; delete source.missingSince; }
                  catch (e) { if (!isMissingFileError(e)) throw e; }
                  const mapping = mapped.get(v.id);
                  if (!restored && (!mapping || (v.sourceOwner ?? group(source.id)) === group(mapping.piSessionId))) {
                    v.sourceDeleted = true;
                  }
                }
              }
            }
          } catch { report.failures++; }
        }
        report.owned++; if (v.leases.length) report.active++;
        if (mapped.has(v.id)) { report.mapped++; delete v.orphanedAt; } else { report.unmapped++; v.orphanedAt ??= this.now(); }
        const measured = sizes.get(v.id);
        let size = 0;
        // null means the unlocked measurement already failed: one failure, no
        // bytes. undefined means this session registered after the prepass, so
        // keep the in-lock traversal that yields exact bytes for it.
        if (measured === null) report.failures++;
        else if (measured === undefined) {
          try { dirs ??= await this.verifyRoot(); for (const target of this.targets(v.id, dirs)) size += await this.inspect(target); } catch { report.failures++; }
        } else size = measured;
        report.ownedBytes += size; owned.push({ v, size });
      }
      const over = (count: number, bytes: number) =>
        Boolean((policy.maxSessions && count > policy.maxSessions) || (policy.maxBytes && bytes > policy.maxBytes));
      const batch: { v: Record; size: number; mapping?: BranchMapping }[] = [];
      let plannedBytes = 0;
      // Prefer removing parked members before the active head so a small
      // batch can make progress without ever promoting a parked branch.
      if (policy.mode !== "off") for (const { v, size } of owned.sort((a, b) =>
        Number(mapped.get(a.v.id)?.active ?? false) - Number(mapped.get(b.v.id)?.active ?? false) || a.v.lastUsed - b.v.lastUsed)) {
        if (v.leases.length) continue;
        const mapping = mapped.get(v.id);
        if (mapping?.ambiguous || mapping?.protected) continue;
        const isMapped = !!mapping;
        // Balanced mode may retire a still-mapped conversation once it has been
        // idle for the full window; the next turn rebuilds it from OMP history.
        // Every other mode, and every shorter idle period, preserves mappings.
        const mappedExpired = isMapped && policy.mode === "balanced" && this.now() - v.lastUsed >= policy.idleDays * 86_400_000;
        if (isMapped && !mappedExpired && !v.sourceDeleted) continue;
        const recoverable = v.replaced || v.disposableAt !== undefined;
        // Legacy replacement records start their recovery window on the first
        // balanced sweep. Pressure never bypasses that minimum retention.
        if (policy.mode === "balanced" && v.replaced) v.confirmedAt ??= this.now();
        const recovering = policy.mode === "balanced" && recoverable && this.now() - Math.max(v.confirmedAt ?? 0, v.disposableAt ?? 0, v.lastUsed) < (policy.recoveryDays ?? 1) * 86_400_000;
        if (recovering && !v.sourceDeleted) { report.retainedForRecovery++; continue; }
        const timeout = policy.mode === "timeout" || policy.mode === "balanced";
        const idleSince = policy.mode === "balanced" ? Math.max(v.lastUsed, v.orphanedAt ?? 0) : v.lastUsed;
        const expired = timeout && (this.now() - idleSince >= policy.idleDays * 86_400_000 ||
          (over(report.owned - batch.length, report.ownedBytes - plannedBytes) && v.orphanedAt !== undefined &&
            this.now() - v.orphanedAt >= (policy.orphanGraceDays ?? 1) * 86_400_000));
        // Explicitly retired unmapped sessions whose confirmation chain was broken
        // (e.g. mode change or /fresh before a follow-up turn) are reclaimed after
        // orphanGraceDays (in timeout/balanced) or idleDays (in conservative).
        const retiredOrphanExpired = !isMapped && v.retiredFor !== undefined && v.orphanedAt !== undefined &&
          this.now() - Math.max(v.lastUsed, v.orphanedAt) >= (timeout ? (policy.orphanGraceDays ?? 1) : policy.idleDays) * 86_400_000;
        if (!recoverable && !v.sourceDeleted && !expired && !mappedExpired && !retiredOrphanExpired) continue;
        if (batch.length >= (policy.batchSize ?? 8)) { report.deferred++; continue; }
        batch.push({ v, size, mapping });
        plannedBytes += size;
      }
      // Remove siblings from one directory under the same revision. If a
      // concurrent publish wins, the store leaves that route untouched.
      const removals = batch.flatMap(item => item.mapping ? [item.mapping] : []);
      if (removals.length) await this.sessionStore.removeMappings(removals);
      const remaining = batch.length ? new Set((await this.sessionStore.listMappings()).map(m => m.acpSessionId)) : undefined;
      for (const { v, size, mapping } of batch) {
        if (remaining?.has(v.id)) continue;
        try {
          dirs ??= await this.verifyRoot(); const targets = this.targets(v.id, dirs);
          for (const target of targets) await this.inspect(target);
          for (const target of targets) await afs.rm(target, { recursive: true, force: true });
          registry.sessions = registry.sessions.filter(r => r !== v); this.touched.delete(v.id); this.lastTouchPersisted.delete(v.id);
          report.removed++; report.owned--; report.ownedBytes -= size; report.reclaimedBytes += size;
          if (mapping) { report.mapped--; report.removedMapped++; } else report.unmapped--;
        } catch { report.failures++; }
      }
      registry.sessions = registry.sessions.filter(v => v.owned || v.leases.length);
      report.overBudget = over(report.owned, report.ownedBytes);
      this.report = report;
      return report.removed;
    });
  }
  private targets(id: string, d: { conversations: string; brain: string }) { return [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"].map(s => path.join(d.conversations, id + s)).concat(path.join(d.brain, id)); }
  private async verifyRoot() {
    const root = path.resolve(this.acpDir); if (await afs.realpath(root) !== root) throw new Error("Symlinked ACP root");
    const dirs = { conversations: path.join(root, "conversations"), brain: path.join(root, "brain") };
    for (const d of Object.values(dirs)) try { if (await afs.realpath(d) !== d) throw new Error("Symlinked cleanup directory"); } catch (e) { if (!isMissingFileError(e)) throw e; }
    return dirs;
  }
  private async inspect(file: string): Promise<number> {
    let s: import("node:fs").Stats; try { s = await afs.lstat(file); } catch (e) { if (isMissingFileError(e)) return 0; throw e; }
    if (s.isSymbolicLink() || (!s.isDirectory() && !s.isFile())) throw new Error("Unsafe cleanup target");
    if (!s.isDirectory()) return s.size;
    let size = 0; for (const f of await afs.readdir(file)) size += await this.inspect(path.join(file, f)); return size;
  }
}
