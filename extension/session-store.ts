import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import { releaseAfter } from "./lock-release.ts";
import { resolvePiAgentDir } from "./runtime/config.ts";
import { isCompactionSummaryRoutingId } from "./runtime/routing.ts";
import { isCanonicalForkMessageId } from "./tool-routing.ts";

export const SESSION_STORE_TTL_MS = 30 * 24 * 60 * 60_000;
const SESSION_STORE_CAPACITY = 256;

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

export interface SavedSessionRecord {
  ompForkEvidence?: SavedForkEvidence;
  ompForkUnconfirmed?: true;
  piSessionId: string; acpSessionId: string; acpModelId: string; cwd: string;
  messageCount: number; historyFingerprint: string; lastActive: number;
  expectedAssistantFingerprint?: string;
  ompExpectedAssistantNormalized?: string;
  ompInstructionsFingerprint?: string;
  ompConversationFingerprint?: string;
  ompCancelledCheckpoint?: boolean; ompCancelledHadOutput?: boolean;
  ompCheckpointVersion?: 1 | 2; ompInFlight?: boolean; ompExpectedAssistantHasOutput?: boolean;
}

function digest(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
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

export interface SessionStoreCleanupSink {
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
  async acquireSessionLease(id: string, compromised: () => void): Promise<() => Promise<void>> {
    const directory = path.join(path.dirname(this.file), "session-leases");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, createHash("sha256").update(id).digest("hex"));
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

  get(id: string): Promise<SavedSessionRecord | undefined> {
    return this.enqueue(async () => {
      const records = await this.read();
      let record: SavedSessionRecord | undefined;
      let matches = 0;
      for (const candidate of records) {
        if (candidate.piSessionId !== id) continue;
        if (++matches > 1) return undefined;
        record = candidate;
      }
      if (!record) return undefined;
      // A duplicated/cross-linked mapping proves no exclusive conversation
      // ownership. Reconstruct from OMP instead of picking an arbitrary row.
      for (const other of records) {
        if (other !== record && other.acpSessionId === record.acpSessionId) return undefined;
      }
      if (Date.now() - record.lastActive <= SESSION_STORE_TTL_MS) return record;
      this.notifyRemoved(id);
      const sink = this.sink();
      if (sink) {
        sink.noteStoreRetired(`sid:${record.piSessionId}`, record.acpSessionId);
        void sink.flushStoreNotes?.();
      }
      return undefined;
    });
  }
  list(): Promise<SavedSessionRecord[]> { return this.enqueue(() => this.read()); }
  save(record: SavedSessionRecord): Promise<boolean> {
    const captured = { ...record };
    const evidence = record.ompForkEvidence;
    if (evidence) captured.ompForkEvidence = evidence.kind === "completed" ? { ...evidence } : { ...evidence, base: { ...evidence.base } };
    let flushNotes = false;
    let retained = false;
    return this.update(async () => {
      const existing = await this.read();
      if (existing.some(value => value.piSessionId !== captured.piSessionId && value.acpSessionId === captured.acpSessionId)) {
        throw new Error("ACP session is already mapped to another OMP session; refusing to share conversation state");
      }
      const replaced: SavedSessionRecord[] = [], records: SavedSessionRecord[] = [];
      for (const previous of existing) {
        if (previous.piSessionId === captured.piSessionId) replaced.push(previous);
        else records.push(previous);
      }
      records.push(captured);
      if (records.length > SESSION_STORE_CAPACITY) {
        // Preserve foreground recovery before keeping temporary summary mappings.
        records.sort((a, b) => Number(isCompactionSummaryRoutingId(a.piSessionId)) -
          Number(isCompactionSummaryRoutingId(b.piSessionId)) || b.lastActive - a.lastActive);
      } else {
        records.sort((a, b) => b.lastActive - a.lastActive);
      }
      const evicted = records.splice(SESSION_STORE_CAPACITY);
      retained = !evicted.includes(captured);
      await this.write(records);
      for (const old of replaced) {
        if (old.acpSessionId !== captured.acpSessionId) this.notifyRemoved(old.piSessionId);
      }
      for (const old of evicted) this.notifyRemoved(old.piSessionId);
      const sink = this.sink();
      if (sink) {
        for (const old of replaced) {
          if (old.acpSessionId === captured.acpSessionId) continue;
          sink.noteStoreRetired(`sid:${old.piSessionId}`, old.acpSessionId);
          flushNotes = true;
        }
        for (const old of evicted) sink.noteStoreDiscarded(old.acpSessionId);
        flushNotes ||= evicted.length > 0;
      }
    }).then(() => {
      if (flushNotes) {
        // Do not await the cleanup ledger here: save() may be called from a
        // cleanup transaction that is itself waiting for the mapping store.
        void this.sink()?.flushStoreNotes?.().catch(() => { /* Retried by a later transaction. */ });
      }
      return retained;
    });
  }
  remove(id: string): Promise<void> {
    return this.update(async () => {
      await this.write((await this.read()).filter(record => record.piSessionId !== id));
      this.notifyRemoved(id);
    });
  }
  // Only undo our own pre-dispatch marker, not a replacement mapping or a
  // newer checkpoint. No prompt reached ACP, so all other boundary fields
  // still describe the child at publication.
  restoreUndispatchedFork(id: string, acpSessionId: string, started: number, completedModel: string,
    evidence: SavedForkEvidence | undefined): Promise<void> {
    return this.update(async () => {
      const records = await this.read();
      const row = records.find(record => record.piSessionId === id && record.acpSessionId === acpSessionId);
      if (!row?.ompForkUnconfirmed || !row.ompInFlight || row.lastActive !== started) return;
      row.ompInFlight = false;
      row.acpModelId = completedModel;
      row.ompForkEvidence = evidence;
      await this.write(records);
    });
  }
  // A compaction can arrive while a checkpoint write is waiting for the lock.
  // Remove only the anchor on the still-owned row, never republish a stale one.
  async clearForkEvidenceIfMatches(id: string, acpSessionId: string): Promise<boolean> {
    let retained = false;
    await this.update(async () => {
      const records = await this.read();
      const row = records.find(record => record.piSessionId === id && record.acpSessionId === acpSessionId);
      if (!row) return;
      retained = true;
      if (!row.ompForkEvidence) return;
      delete row.ompForkEvidence;
      await this.write(records);
    });
    return retained;
  }
  removeIfMatches(id: string, acpSessionId: string): Promise<boolean> {
    let removed = false;
    return this.update(async () => {
      const records = await this.read();
      const keep: SavedSessionRecord[] = [], retired: SavedSessionRecord[] = [];
      for (const record of records) {
        (record.piSessionId === id && record.acpSessionId === acpSessionId ? retired : keep).push(record);
      }
      if (retired.length) {
        await this.write(keep);
        removed = true;
        this.notifyRemoved(id);
      }
    }).then(() => removed);
  }
  clear(): Promise<void> {
    let flushNotes = false;
    return this.update(async () => {
      // An unreadable registry is not an empty one. Deleting it would lose
      // every session mapping and the cleanup evidence needed to recover.
      const existing = await this.read();
      await fs.rm(this.file, { force: true });
      const observers = mutationObservers.get(path.dirname(this.file));
      if (observers) for (const observer of observers) observer.onCleared();
      const sink = this.sink();
      if (sink) {
        for (const record of existing) sink.noteStoreDiscarded(record.acpSessionId);
        flushNotes = true;
      }
    }).then(async () => {
      if (flushNotes) await this.sink()?.flushStoreNotes?.();
    });
  }
  private update(work: () => Promise<void>): Promise<void> {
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
        await work();
        if (compromised) throw compromised;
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
    const valid = (record: unknown): record is SavedSessionRecord => record !== null && typeof record === "object" &&
      ["piSessionId", "acpSessionId", "acpModelId", "cwd", "historyFingerprint"].every(key => typeof Reflect.get(record, key) === "string") &&
      Number.isSafeInteger(Reflect.get(record, "messageCount")) && Number(Reflect.get(record, "messageCount")) >= 0 && Number.isFinite(Reflect.get(record, "lastActive")) &&
      (Reflect.get(record, "expectedAssistantFingerprint") === undefined || typeof Reflect.get(record, "expectedAssistantFingerprint") === "string") &&
      ["ompExpectedAssistantNormalized", "ompInstructionsFingerprint", "ompConversationFingerprint"].every(key =>
        Reflect.get(record, key) === undefined || typeof Reflect.get(record, key) === "string") &&
      (Reflect.get(record, "ompCheckpointVersion") === undefined || Reflect.get(record, "ompCheckpointVersion") === 1 || Reflect.get(record, "ompCheckpointVersion") === 2) &&
      ["ompInFlight", "ompExpectedAssistantHasOutput", "ompCancelledCheckpoint", "ompCancelledHadOutput"].every(key =>
        Reflect.get(record, key) === undefined || typeof Reflect.get(record, key) === "boolean") &&
      validForkFields(record as SavedSessionRecord);
    if (!parsed.every(valid)) throw new Error("Invalid or unsupported ACP session registry record; refusing to overwrite it");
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
