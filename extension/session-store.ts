import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { check, lock } from "proper-lockfile";
import { decodeHistory, digest, encodeHistory } from "./session-proof.ts";
import type { TurnAnchor } from "./runtime/history-boundary.ts";
import type { ImageHistoryCheckpoint } from "./runtime/image-history.ts";
import type { PrunedHistoryCheckpoint } from "./runtime/pruned-history.ts";
import { releaseAfter } from "./lock-release.ts";
import { resolvePiAgentDir } from "./runtime/config.ts";
import { isCompactionSummaryRoutingId } from "./runtime/routing.ts";
import { isCanonicalForkMessageId } from "./tool-routing.ts";

export const SESSION_STORE_TTL_MS = 30 * 24 * 60 * 60_000;
const SESSION_STORE_CAPACITY = 256;
const PARKED_CAPACITY = 4;
const ANCHOR_CAPACITY = 32;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export interface SavedForkBase {
  readonly messageCount: number;
  readonly historyFingerprint: string;
  readonly conversationFingerprint: string;
  readonly expectedAssistantFingerprint: string;
  readonly expectedAssistantNormalized: string;
  readonly acpModelId: string;
}

export type SavedForkEvidence =
  | { readonly kind: "completed"; readonly messageId: string }
  | { readonly kind: "cancelled-base"; readonly messageId: string; readonly base: SavedForkBase };

export interface PendingDeliveryProof {
  readonly callId: string;
  readonly toolName: string;
  readonly resultFingerprint: string;
}

export interface SavedBranchCheckpoint {
  ompForkUnconfirmed?: true;
  ompPendingDeliveries?: readonly PendingDeliveryProof[];
  acpSessionId: string; acpModelId: string;
  messageCount: number; historyFingerprint: string; lastActive: number;
  expectedAssistantFingerprint?: string;
  ompExpectedAssistantNormalized?: string;
  ompInstructionsFingerprint?: string;
  ompConversationFingerprint?: string;
  ompCancelledCheckpoint?: boolean; ompCancelledHadOutput?: boolean;
  ompCheckpointVersion?: 1 | 2; ompInFlight?: boolean; ompExpectedAssistantHasOutput?: boolean;
}

export interface SavedSessionRecord extends SavedBranchCheckpoint {
  piSessionId: string;
  cwd: string;
  ompForkEvidence?: SavedForkEvidence;
  ompDirectory?: SavedDirectory;
}

export interface SavedDirectory {
  readonly version: 1;
  readonly revision: string;
  readonly active: SavedBranchHistory;
  readonly parked: readonly SavedBranch[];
}

export interface SavedBranch extends SavedBranchCheckpoint {
  readonly history: SavedBranchHistory;
}

export interface SavedBranchHistory {
  readonly generation: number;
  readonly lastUsed: number;
  readonly unavailable?: true;
  readonly boundaryId?: string;
  readonly anchors: readonly TurnAnchor[];
  readonly pruned?: PrunedHistoryCheckpoint;
  readonly images?: ImageHistoryCheckpoint;
  readonly legacy?: SavedForkEvidence;
}

export interface BranchMapping {
  readonly piSessionId: string;
  readonly acpSessionId: string;
  readonly revision: string;
  readonly generation: number;
  readonly active: boolean;
  readonly protected?: boolean;
  readonly ambiguous?: true;
}

type DirectoryRecord = SavedSessionRecord & { ompDirectory: SavedDirectory };
type CommitResult = "committed" | "conflict" | "not-retained";
interface Proposal {
  expectedRevision: string | undefined;
  snapshot?: SavedSessionRecord;
  conflict?: boolean;
}
const proposals = new WeakMap<SavedSessionRecord, Proposal>();

function revision(row: SavedSessionRecord): string {
  return row.ompDirectory?.revision ?? createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

function logicalDirectory(row: SavedSessionRecord): SavedDirectory {
  return row.ompDirectory ?? {
    version: 1, revision: revision(row), parked: [],
    active: { generation: 0, lastUsed: row.lastActive, anchors: [], ...(row.ompForkEvidence && { legacy: row.ompForkEvidence }) },
  };
}

export function nextDirectory(previous: SavedSessionRecord | undefined, checkpoint: SavedSessionRecord,
  history?: Partial<SavedBranchHistory>): DirectoryRecord {
  if (previous && previous.piSessionId !== checkpoint.piSessionId) throw new Error("Cannot transfer an ACP branch between routes");
  const directory = previous && logicalDirectory(previous);
  const prior = previous?.cwd === checkpoint.cwd ? directory : undefined;
  const same = previous?.acpSessionId === checkpoint.acpSessionId;
  const parkedSource = same ? undefined : prior?.parked.find(b => b.acpSessionId === checkpoint.acpSessionId);
  const existing = same ? previous : parkedSource;
  const source = same ? prior?.active : parkedSource?.history;
  const unchanged = existing && existing.messageCount === checkpoint.messageCount &&
    existing.historyFingerprint === checkpoint.historyFingerprint;
  let parked = prior?.parked ?? [];
  if (prior && previous && !same) {
    parked = parked.filter(b => b.acpSessionId !== checkpoint.acpSessionId);
    if ((!prior.active.unavailable && !previous.ompInFlight) || previous.ompPendingDeliveries?.length) {
      const { piSessionId, cwd, ompDirectory, ompForkEvidence, ...old } = previous;
      parked = [...parked, { ...old, history: prior.active }];
    }
  }
  const anchors = history?.anchors ?? source?.anchors ?? [];
  const { ompForkEvidence, ...head } = checkpoint;
  const active: SavedBranchHistory = {
    generation: source?.generation ?? 0, lastUsed: checkpoint.lastActive,
    ...(source?.unavailable && { unavailable: true }),
    ...(unchanged && source?.boundaryId && { boundaryId: source.boundaryId }),
    ...(unchanged && source?.pruned && { pruned: source.pruned }),
    ...(unchanged && source?.images && { images: source.images }),
    ...(ompForkEvidence && { legacy: ompForkEvidence }), ...history,
    anchors: anchors.length > ANCHOR_CAPACITY ? anchors.slice(-ANCHOR_CAPACITY) : anchors,
  };
  const next: DirectoryRecord = { ...head, ompDirectory: { version: 1, revision: randomUUID(), active, parked } };
  proposals.set(next, { expectedRevision: directory?.revision });
  return next;
}

export function invalidateHistory(history: SavedBranchHistory): SavedBranchHistory {
  const { legacy, ...retained } = history;
  return { ...retained, generation: history.generation + 1, anchors: [] };
}

export function invalidateBranch(record: SavedSessionRecord, acpSessionId: string): DirectoryRecord | undefined {
  const directory = logicalDirectory(record);
  const current = record.acpSessionId === acpSessionId;
  if (!current && !directory.parked.some(b => b.acpSessionId === acpSessionId)) return;
  const { ompForkEvidence, ...head } = record;
  const next: DirectoryRecord = { ...head, ompDirectory: {
    version: 1, revision: randomUUID(),
    active: current ? invalidateHistory(directory.active) : directory.active,
    parked: current ? directory.parked : directory.parked.map(b =>
      b.acpSessionId === acpSessionId ? { ...b, history: invalidateHistory(b.history) } : b),
  } };
  proposals.set(next, { expectedRevision: directory.revision });
  return next;
}

function validForkFields(row: SavedSessionRecord): boolean {
  const evidence = row.ompForkEvidence;
  if (evidence === undefined && row.ompForkUnconfirmed === undefined) return true;
  if (!row.ompCheckpointVersion || isCompactionSummaryRoutingId(row.piSessionId) ||
      (row.ompForkUnconfirmed !== undefined && row.ompForkUnconfirmed !== true)) return false;
  if (evidence === undefined) return true;
  if (!evidence || row.ompInFlight !== false || !isCanonicalForkMessageId(evidence.messageId)) return false;
  if (evidence.kind === "completed") {
    return Object.keys(evidence).length === 2 && !row.ompCancelledCheckpoint && row.ompExpectedAssistantHasOutput === true &&
      row.messageCount > 0 && row.acpModelId.trim() !== "" && digest(row.historyFingerprint) &&
      digest(row.ompConversationFingerprint) && digest(row.expectedAssistantFingerprint) && digest(row.ompExpectedAssistantNormalized);
  }
  if (evidence.kind !== "cancelled-base" || Object.keys(evidence).length !== 3 ||
      row.ompCancelledCheckpoint !== true || row.ompCancelledHadOutput !== false || row.ompExpectedAssistantHasOutput !== false) return false;
  const base = evidence.base;
  return !!base && Object.keys(base).length === 6 && base.messageCount === row.messageCount - 2 && base.messageCount > 0 &&
    typeof base.acpModelId === "string" && base.acpModelId.trim() !== "" && digest(base.historyFingerprint) &&
    digest(base.conversationFingerprint) && digest(base.expectedAssistantFingerprint) && digest(base.expectedAssistantNormalized);
}

function validCheckpoint(row: SavedBranchCheckpoint): boolean {
  if (!row || typeof row !== "object" || typeof row.acpSessionId !== "string" || !row.acpSessionId ||
      typeof row.acpModelId !== "string" || typeof row.historyFingerprint !== "string" ||
      !Number.isSafeInteger(row.messageCount) || row.messageCount < 0 || !Number.isFinite(row.lastActive)) return false;
  if (![row.expectedAssistantFingerprint, row.ompExpectedAssistantNormalized, row.ompInstructionsFingerprint,
    row.ompConversationFingerprint].every(value => value === undefined || typeof value === "string")) return false;
  if (![row.ompInFlight, row.ompExpectedAssistantHasOutput, row.ompCancelledCheckpoint, row.ompCancelledHadOutput]
    .every(value => value === undefined || typeof value === "boolean")) return false;
  if (row.ompCheckpointVersion !== undefined && row.ompCheckpointVersion !== 1 && row.ompCheckpointVersion !== 2) return false;
  const pending = row.ompPendingDeliveries;
  if (pending === undefined) return true;
  return Array.isArray(pending) && pending.every(entry => entry && Object.keys(entry).length === 3 &&
    typeof entry.callId === "string" && !!entry.callId && typeof entry.toolName === "string" && !!entry.toolName &&
    digest(entry.resultFingerprint)) && new Set(pending.map(entry => entry.callId)).size === pending.length;
}

function validHistory(history: SavedBranchHistory, row: SavedBranchCheckpoint, owner: SavedSessionRecord): boolean {
  if (!history || !Number.isSafeInteger(history.generation) || history.generation < 0 || !Number.isFinite(history.lastUsed) ||
      (history.unavailable !== undefined && history.unavailable !== true) || history.images !== undefined || history.pruned !== undefined ||
      (history.boundaryId !== undefined && (typeof history.boundaryId !== "string" || !UUID.test(history.boundaryId))) ||
      !Array.isArray(history.anchors) || history.anchors.length > ANCHOR_CAPACITY) return false;
  if (!validForkFields({ ...row, piSessionId: owner.piSessionId, cwd: owner.cwd, ompForkEvidence: history.legacy })) return false;
  return history.anchors.every(anchor => anchor && isCanonicalForkMessageId(anchor.messageId) &&
    Number.isSafeInteger(anchor.messageCount) && anchor.messageCount > 0 && typeof anchor.acpModelId === "string" &&
    !!anchor.acpModelId.trim() && digest(anchor.historyFingerprint) && digest(anchor.conversationFingerprint) &&
    digest(anchor.expectedAssistantFingerprint) && digest(anchor.expectedAssistantNormalized) &&
    (anchor.instructionsFingerprint === undefined || digest(anchor.instructionsFingerprint)) &&
    (anchor.boundaryId === undefined || (typeof anchor.boundaryId === "string" && UUID.test(anchor.boundaryId))) &&
    anchor.pruned === undefined && anchor.images === undefined);
}

function validRecord(row: SavedSessionRecord): boolean {
  if (!validCheckpoint(row) || typeof row.piSessionId !== "string" || typeof row.cwd !== "string") return false;
  const dir = row.ompDirectory;
  if (dir === undefined) return validForkFields(row);
  return !!dir && dir.version === 1 && typeof dir.revision === "string" && UUID.test(dir.revision) &&
    !isCompactionSummaryRoutingId(row.piSessionId) && row.ompForkEvidence === undefined &&
    validHistory(dir.active, row, row) && Array.isArray(dir.parked) && dir.parked.length <= PARKED_CAPACITY &&
    dir.parked.every(branch => validCheckpoint(branch) && validHistory(branch.history, branch, row));
}

function mapHistory(row: SavedSessionRecord, transform: (history: SavedBranchHistory, count: number) => SavedBranchHistory): SavedSessionRecord {
  const dir = row.ompDirectory;
  if (!dir) return row;
  const { ompForkEvidence, ...head } = row;
  return { ...head, ompDirectory: { ...dir, active: transform(dir.active, row.messageCount),
    parked: dir.parked.map(b => ({ ...b, history: transform(b.history, b.messageCount) })) } };
}

function members(row: SavedSessionRecord): readonly SavedBranchCheckpoint[] {
  return row.ompDirectory?.parked.length ? [row, ...row.ompDirectory.parked] : [row];
}

// Ambiguous entries remain visible to cleanup as protection, never as authority.
function ambiguousRoutes(rows: readonly SavedSessionRecord[]): Set<string> {
  const seen = new Set<string>(), ambiguous = new Set<string>(), owners = new Map<string, string>();
  for (const row of rows) {
    const id = row.piSessionId;
    if (seen.has(id)) ambiguous.add(id);
    seen.add(id);
    for (const branch of members(row)) {
      const key = branch.acpSessionId.toLowerCase();
      const prior = owners.get(key);
      if (prior !== undefined) { ambiguous.add(prior); ambiguous.add(id); }
      owners.set(key, id);
    }
  }
  return ambiguous;
}

function protectedBranch(row: SavedBranchCheckpoint): boolean {
  return !!(row.ompInFlight || row.ompPendingDeliveries?.length);
}

function mappings(rows: readonly SavedSessionRecord[]): BranchMapping[] {
  const ambiguous = ambiguousRoutes(rows);
  const result: BranchMapping[] = [];
  for (const row of rows) {
    const { piSessionId } = row;
    const dir = logicalDirectory(row);
    const add = (branch: SavedBranchCheckpoint, history: SavedBranchHistory, active: boolean) => result.push({
      piSessionId, acpSessionId: branch.acpSessionId, revision: dir.revision, generation: history.generation, active,
      ...(protectedBranch(branch) && { protected: true }), ...(ambiguous.has(piSessionId) && { ambiguous: true as const }),
    });
    add(row, dir.active, true);
    for (const branch of dir.parked) add(branch, branch.history, false);
  }
  return result;
}

function expired(history: SavedBranchHistory): boolean {
  return Date.now() - history.lastUsed > SESSION_STORE_TTL_MS;
}

export interface SessionStoreCleanupSink {
  withProtectedSessions?<T>(action: (ids: ReadonlySet<string>) => Promise<T>): Promise<T>;
  noteStoreRetired(key: string, id: string): void;
  noteStoreDiscarded(id: string): void;
  flushStoreNotes?(): Promise<void>;
}

export interface SessionStoreMutationObserver {
  onRemoved(piSessionId: string): void;
  onCleared(): void;
}

const tails = new Map<string, Promise<unknown>>();
const cleanupSinks = new Map<string, SessionStoreCleanupSink>();
const mutationObservers = new Map<string, Set<SessionStoreMutationObserver>>();

export function registerSessionStoreMutationObserver(stateDir: string, observer: SessionStoreMutationObserver): () => void {
  const key = path.resolve(stateDir);
  let observers = mutationObservers.get(key);
  if (!observers) mutationObservers.set(key, observers = new Set());
  observers.add(observer);
  return () => {
    if (mutationObservers.get(key) !== observers) return;
    observers.delete(observer);
    if (!observers.size) mutationObservers.delete(key);
  };
}

export function registerSessionStoreCleanup(stateDir: string, sink: SessionStoreCleanupSink): void {
  cleanupSinks.set(path.resolve(stateDir), sink);
}

// Serialize instances in this process, then merge under the same cross-process
// lock used by older releases. Callers must await writes at checkpoint boundaries.
export class AcpSessionStore {
  readonly file: string;
  get stateDir(): string { return path.dirname(this.file); }
  constructor(file = path.join(resolvePiAgentDir(), "antigravity-acp-provider", "sessions.json")) {
    this.file = path.resolve(file);
  }
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = (tails.get(this.file) ?? Promise.resolve()).catch(() => {}).then(work);
    tails.set(this.file, result);
    void result.finally(() => { if (tails.get(this.file) === result) tails.delete(this.file); }).catch(() => {});
    return result;
  }
  async flush(): Promise<void> { await tails.get(this.file); }
  // Hold ownership across restoration, prompts and warm idle reuse. The
  // registry write lock alone cannot prevent two processes restoring one ID.
  private leaseFile(id: string): string {
    return path.join(this.stateDir, "session-leases", createHash("sha256").update(id).digest("hex"));
  }
  async acquireSessionLease(id: string, compromised: () => void): Promise<() => Promise<void>> {
    const target = this.leaseFile(id);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      const release = await lock(target, { realpath: false, stale: 30_000, retries: 0, onCompromised: compromised });
      let done: Promise<void> | undefined;
      return () => done ??= release();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOCKED") throw new Error("This OMP session is already open in another ACP runtime. Close the other OMP session and retry.");
      throw error;
    }
  }
  private sink(): SessionStoreCleanupSink | undefined {
    return cleanupSinks.get(path.dirname(this.file));
  }
  private notifyRemoved(id: string): void {
    const observers = mutationObservers.get(path.dirname(this.file));
    if (!observers) return;
    for (const observer of observers) observer.onRemoved(id);
  }

  private lookup(id: string, migrate: boolean): Promise<SavedSessionRecord | undefined> {
    return this.enqueue(async () => {
      const rows = await this.read();
      const row = rows.find(value => value.piSessionId === id);
      if (!row || ambiguousRoutes(rows).has(id)) return;
      if (!row.ompDirectory && (!migrate || isCompactionSummaryRoutingId(id))) {
        if (Date.now() - row.lastActive <= SESSION_STORE_TTL_MS) return row;
        this.notifyRemoved(id);
        return;
      }
      const dir = logicalDirectory(row);
      if (!migrate && (dir.active.unavailable || expired(dir.active))) {
        if (expired(dir.active)) this.notifyRemoved(id);
        return;
      }
      const logical = mapHistory({ ...row, ompDirectory: dir }, (history, count) => {
        const decoded = decodeHistory(history, count);
        return expired(history) ? { ...decoded, unavailable: true } : decoded;
      });
      if (!migrate && dir.active.legacy) logical.ompForkEvidence = dir.active.legacy;
      return logical;
    });
  }
  get(id: string): Promise<SavedSessionRecord | undefined> { return this.lookup(id, false); }
  readDirectory(id: string): Promise<SavedSessionRecord | undefined> { return this.lookup(id, true); }
  list(): Promise<SavedSessionRecord[]> {
    return this.enqueue(async () => (await this.read()).map(row => mapHistory(row, decodeHistory)));
  }
  listMappings(): Promise<readonly BranchMapping[]> {
    return this.enqueue(async () => mappings(await this.read()));
  }

  async commitDirectory(id: string, expectedRevision: string | undefined, next: SavedSessionRecord | undefined): Promise<CommitResult> {
    if (!next) {
      return this.update(async () => {
        const rows = await this.read();
        const row = rows.find(value => value.piSessionId === id);
        if (!row || revision(row) !== expectedRevision || ambiguousRoutes(rows).has(id)) return "conflict";
        await this.write(rows.filter(value => value !== row));
        this.notifyRemoved(id);
        this.retireMissing(row);
        return "committed";
      });
    }
    if (next.piSessionId !== id || !next.ompDirectory || next.ompDirectory.revision === expectedRevision) {
      throw new Error("Invalid ACP directory proposal");
    }
    // Preserve the save interception point without relying on wrappers to pass
    // any new positional arguments through. Concurrent attempts are isolated.
    const snapshot = { ...next };
    if (snapshot.ompDirectory?.active.legacy) snapshot.ompForkEvidence = snapshot.ompDirectory.active.legacy;
    const proposal: Proposal = { expectedRevision, snapshot: structuredClone(mapHistory(next, encodeHistory)) };
    proposals.set(snapshot, proposal);
    if (!await this.save(snapshot)) return proposal.conflict ? "conflict" : "not-retained";
    if (snapshot.ompDirectory!.parked.length !== next.ompDirectory.parked.length) next.ompDirectory = snapshot.ompDirectory;
    return "committed";
  }

  private retireMissing(previous: SavedSessionRecord, current?: SavedSessionRecord): void {
    const sink = this.sink();
    if (!sink) return;
    const kept = current ? members(current) : [];
    for (const branch of members(previous)) {
      if (!kept.some(b => b.acpSessionId === branch.acpSessionId)) sink.noteStoreRetired(`sid:${previous.piSessionId}`, branch.acpSessionId);
    }
  }

  // Only operations that actually need eviction consult the cleanup ledger.
  // Never wait on that ledger while in the mapping queue or holding its lock.
  async save(record: SavedSessionRecord): Promise<boolean> {
    const proposal = proposals.get(record);
    if (record.ompDirectory && !proposal) throw new Error("A directory update requires its expected ACP revision");
    const captured = proposal?.snapshot ?? structuredClone(mapHistory(record, encodeHistory));
    const id = captured.piSessionId;
    const sink = this.sink();
    const attempt = (protectedIds?: ReadonlySet<string>) => this.update(async (): Promise<boolean | "protect"> => {
      const rows = await this.read();
      const previous = rows.find(row => row.piSessionId === id);
      const ambiguous = ambiguousRoutes(rows);
      if (proposal && (ambiguous.has(id) || proposal.expectedRevision !== (previous && revision(previous)))) {
        proposal.conflict = true;
        return false;
      }
      if (!proposal && (ambiguous.has(id) || previous?.ompDirectory)) throw new Error("Refusing to overwrite an ambiguous or versioned ACP mapping");
      const records = rows.filter(row => row.piSessionId !== id);
      if (ambiguousRoutes([...records, captured]).has(id)) {
        throw new Error("ACP session is already mapped to another OMP session; refusing to share conversation state");
      }
      const dir = captured.ompDirectory;
      if (previous && dir && proposal) {
        // A newer directory read cannot bless a delayed terminal callback from
        // a generation invalidated while the request was in flight.
        for (const branch of members(previous)) {
          const source = branch.acpSessionId;
          const oldGeneration = source === previous.acpSessionId ? previous.ompDirectory?.active.generation :
            previous.ompDirectory?.parked.find(b => b.acpSessionId === source)?.history.generation;
          const parked = dir.parked.find(b => b.acpSessionId === source);
          const target = source === captured.acpSessionId ? dir.active : parked?.history;
          if (target && target.generation < (oldGeneration ?? 0)) {
            proposal.conflict = true;
            return false;
          }
          if (branch.ompPendingDeliveries?.length && source !== captured.acpSessionId && !parked?.ompPendingDeliveries?.length) return false;
        }
      }
      const trim = dir && (dir.parked.length > PARKED_CAPACITY || dir.parked.some(b => expired(b.history)));
      if (!protectedIds && sink?.withProtectedSessions && (trim || records.length >= SESSION_STORE_CAPACITY)) return "protect";
      const pinned = (branch: SavedBranchCheckpoint) => protectedBranch(branch) || protectedIds?.has(branch.acpSessionId);
      if (trim) {
        const parked = dir.parked.filter(b => !expired(b.history) || pinned(b));
        while (parked.length > PARKED_CAPACITY) {
          let victim: SavedBranch | undefined;
          for (const b of parked) {
            if (!pinned(b) && (!victim || b.history.lastUsed < victim.history.lastUsed)) victim = b;
          }
          if (!victim) return false;
          parked.splice(parked.indexOf(victim), 1);
        }
        captured.ompDirectory = { ...dir, parked };
      }
      if (!validRecord(captured)) throw new Error("Invalid or unsupported ACP session registry record; refusing to overwrite it");
      const evicted: SavedSessionRecord[] = [];
      records.push(captured);
      if (records.length > SESSION_STORE_CAPACITY) {
        records.sort((a, b) => Number(isCompactionSummaryRoutingId(a.piSessionId)) -
          Number(isCompactionSummaryRoutingId(b.piSessionId)) || b.lastActive - a.lastActive);
        for (let i = records.length - 1; records.length > SESSION_STORE_CAPACITY && i >= 0; i--) {
          const candidate = records[i];
          if (candidate === captured) {
            if (!proposal) this.notifyRemoved(id);
            return false;
          }
          if (ambiguous.has(candidate.piSessionId) || members(candidate).some(pinned) ||
              await check(this.leaseFile(candidate.piSessionId), { realpath: false, stale: 30_000 })) continue;
          evicted.push(...records.splice(i, 1));
        }
        if (records.length > SESSION_STORE_CAPACITY) return false;
      } else records.sort((a, b) => b.lastActive - a.lastActive);
      await this.write(records);
      if (trim && record.ompDirectory) {
        const retained = captured.ompDirectory!.parked;
        record.ompDirectory = { ...record.ompDirectory, parked: record.ompDirectory.parked.filter(b =>
          retained.some(r => r.acpSessionId === b.acpSessionId)) };
      }
      if (previous) {
        if (previous.acpSessionId !== captured.acpSessionId ||
            (previous.ompDirectory?.active.generation ?? 0) !== (dir?.active.generation ?? 0) ||
            previous.ompDirectory?.active.unavailable !== dir?.active.unavailable) this.notifyRemoved(id);
        this.retireMissing(previous, captured);
      }
      for (const old of evicted) {
        this.notifyRemoved(old.piSessionId);
        for (const b of members(old)) sink?.noteStoreDiscarded(b.acpSessionId);
      }
      return true;
    });
    let result = await attempt();
    if (result === "protect") result = await sink!.withProtectedSessions!(attempt);
    if (result === true) void sink?.flushStoreNotes?.().catch(() => { /* Retried by a later transaction. */ });
    return result === true;
  }

  remove(id: string): Promise<void> {
    return this.update(async () => {
      const rows = await this.read();
      if (ambiguousRoutes(rows).has(id)) throw new Error("Refusing to remove an ambiguous ACP mapping");
      const old = rows.find(row => row.piSessionId === id);
      if (old) {
        await this.write(rows.filter(row => row !== old));
        this.retireMissing(old);
      }
      this.notifyRemoved(id);
    });
  }

  clearForkEvidenceIfMatches(id: string, acpSessionId: string): Promise<boolean> {
    return this.update(async () => {
      const rows = await this.read();
      const index = rows.findIndex(row => row.piSessionId === id);
      if (index < 0 || ambiguousRoutes(rows).has(id)) return false;
      const next = invalidateBranch(mapHistory(rows[index], decodeHistory), acpSessionId);
      if (!next) return false;
      rows[index] = mapHistory(next, encodeHistory);
      await this.write(rows);
      if (next.acpSessionId === acpSessionId) this.notifyRemoved(id);
      return true;
    });
  }

  removeIfMatches(id: string, acpSessionId: string): Promise<boolean> {
    return this.update(async () => {
      const rows = await this.read();
      const index = rows.findIndex(row => row.piSessionId === id);
      if (index < 0 || ambiguousRoutes(rows).has(id)) return false;
      const row = rows[index];
      const dir = row.ompDirectory;
      const active = row.acpSessionId === acpSessionId;
      if (!active) {
        if (!dir || !dir.parked.some(b => b.acpSessionId === acpSessionId)) return false;
        row.ompDirectory = { ...dir, revision: randomUUID(), parked: dir.parked.filter(b => b.acpSessionId !== acpSessionId) };
      } else if (dir?.parked.length) {
        // An unsafe head must not erase its siblings or promote one of them.
        const invalidated = invalidateHistory(decodeHistory(dir.active, row.messageCount));
        row.ompDirectory = { ...dir, revision: randomUUID(), active: encodeHistory({ ...invalidated, unavailable: true }, row.messageCount) };
      } else rows.splice(index, 1);
      await this.write(rows);
      if (active) this.notifyRemoved(id);
      return true;
    });
  }

  removeMappings(requested: readonly BranchMapping[]): Promise<void> {
    const targets = new Map(requested.map(m => [m.acpSessionId, { ...m }]));
    return this.update(async () => {
      const rows = await this.read();
      const matches = new Set<string>();
      for (const current of mappings(rows)) {
        const target = targets.get(current.acpSessionId);
        if (target && !target.ambiguous && !current.ambiguous && current.piSessionId === target.piSessionId &&
            current.revision === target.revision && current.generation === target.generation && current.active === target.active) {
          matches.add(current.acpSessionId);
        }
      }
      const removed = new Set<string>();
      let changed = false;
      for (const row of rows) {
        const id = row.piSessionId;
        if (!members(row).some(b => matches.has(b.acpSessionId)) ||
            await check(this.leaseFile(id), { realpath: false, stale: 30_000 })) continue;
        const dir = row.ompDirectory;
        const parked = dir?.parked.filter(b => !matches.has(b.acpSessionId));
        if (!parked?.length && matches.has(row.acpSessionId)) {
          removed.add(id);
          changed = true;
        } else if (dir && parked && parked.length !== dir.parked.length) {
          row.ompDirectory = { ...dir, revision: randomUUID(), parked };
          changed = true;
        }
      }
      if (!changed) return;
      await this.write(rows.filter(row => !removed.has(row.piSessionId)));
      for (const id of removed) this.notifyRemoved(id);
    });
  }

  async clear(): Promise<void> {
    await this.update(async () => {
      const existing = await this.read();
      if (ambiguousRoutes(existing).size) throw new Error("Refusing to clear ambiguous ACP mappings");
      await fs.rm(this.file, { force: true });
      const observers = mutationObservers.get(this.stateDir);
      if (observers) for (const observer of observers) observer.onCleared();
      const sink = this.sink();
      if (sink) for (const row of existing) for (const branch of members(row)) sink.noteStoreDiscarded(branch.acpSessionId);
    });
    await this.sink()?.flushStoreNotes?.();
  }
  private update<T>(work: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const deadline = Date.now() + 5000;
      let compromised: Error | undefined;
      let release: (() => Promise<void>) | undefined;
      for (;;) {
        try {
          release = await lock(this.file, { realpath: false, stale: 30_000, retries: 0,
            onCompromised: (error: Error) => { compromised = error; } });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) throw error;
          await delay(10);
        }
      }
      let primaryFailed = false;
      try {
        if (compromised) throw compromised;
        const result = await work();
        if (compromised) throw compromised;
        return result;
      } catch (error) {
        primaryFailed = true;
        throw error;
      } finally {
        await releaseAfter(release!, primaryFailed, compromised);
      }
    });
  }
  private async read(): Promise<SavedSessionRecord[]> {
    let raw: string;
    try { raw = await fs.readFile(this.file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      throw new Error("Invalid ACP session registry; refusing to overwrite it");
    }
    if (!Array.isArray(parsed)) throw new Error("Invalid ACP session registry; refusing to overwrite it");
    if (!parsed.every(validRecord)) throw new Error("Invalid or unsupported ACP session registry record; refusing to overwrite it");
    return parsed;
  }
  private async write(records: SavedSessionRecord[]): Promise<void> {
    if (!records.length) { await fs.rm(this.file, { force: true }); return; }
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(records) + "\n", { mode: 0o600, flag: "wx" });
      await fs.rename(temporary, this.file);
    } finally { await fs.rm(temporary, { force: true }); }
  }
}
