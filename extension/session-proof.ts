import { createHash } from "node:crypto";
import type { TurnAnchor } from "./runtime/history-boundary.ts";
import type { ImageHistoryCheckpoint } from "./runtime/image-history.ts";
import {
  MAX_ASSISTANT_THINKING_BLOCKS, MAX_ASSISTANT_TOOL_CALLS, MAX_PRUNED_HISTORY_RECORDS, type PrunedHistoryRecord,
} from "./runtime/pruned-history.ts";
import type { SavedBranchHistory } from "./session-store.ts";

type ImageRecord = ImageHistoryCheckpoint["records"][number];
type Slots<T> = { from: number; record: T }[][];
interface SavedProofData { pruned: Slots<PrunedHistoryRecord>; images: Slots<ImageRecord> }
interface SavedProofRef { version: number; prunedDigest?: string; imageDigest?: string }
type StoredAnchor = Omit<TurnAnchor, "pruned" | "images"> & { proof?: SavedProofRef };
type StoredHistory = Omit<SavedBranchHistory, "pruned" | "images" | "anchors"> & {
  anchors: readonly StoredAnchor[]; proof?: SavedProofRef; proofs?: SavedProofData;
};

export function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function validPruned(record: PrunedHistoryRecord): boolean {
  if (!record || !digest(record.digest) || typeof record.role !== "string") return false;
  const { tool, assistant } = record;
  if (tool === undefined && assistant === undefined) return Object.keys(record).length === 2;
  if (assistant !== undefined) {
    if (record.role !== "assistant" || tool !== undefined || Object.keys(record).length !== 3) return false;
    if (!assistant || typeof assistant !== "object" || Array.isArray(assistant) ||
        Object.keys(assistant).length !== 3 || !digest(assistant.shape) ||
        !Array.isArray(assistant.calls) || assistant.calls.length > MAX_ASSISTANT_TOOL_CALLS ||
        !Array.isArray(assistant.thinking) || assistant.thinking.length > MAX_ASSISTANT_THINKING_BLOCKS ||
        !assistant.thinking.every(entry => !!entry && typeof entry === "object" && !Array.isArray(entry) &&
          Object.keys(entry).length === 2 && Number.isSafeInteger(entry.position) && entry.position >= 0 &&
          digest(entry.digest))) return false;
    return assistant.calls.every(call => !!call && typeof call === "object" && !Array.isArray(call) &&
      Object.keys(call).length === 2 && digest(call.digest) && digest(call.shell));
  }
  return Object.keys(record).length === 3 && (record.role === "toolResult" && !!tool && Object.keys(tool).length === 3 && typeof tool.toolCallId === "string" &&
    !!tool.toolCallId && typeof tool.toolName === "string" && !!tool.toolName && typeof tool.isError === "boolean");
}

function validImage(record: ImageRecord): boolean {
  if (!record || !digest(record.digest)) return false;
  const slots = record.images;
  if (slots === undefined) return Object.keys(record).length === 1;
  if (Object.keys(record).length !== 2 || !slots || Object.keys(slots).length !== (slots.priorOmitted === undefined ? 6 : 8) ||
      !Array.isArray(slots.positions) || !Array.isArray(slots.ordinals) || !Array.isArray(slots.digests) ||
      !slots.positions.length || slots.positions.length > 256 || slots.digests.length !== slots.positions.length ||
      slots.ordinals.length !== slots.positions.length || !digest(slots.stripped) || !digest(slots.emptied) || !digest(slots.marked)) return false;
  if (slots.priorOmitted !== undefined && (!Number.isSafeInteger(slots.priorOmitted) || slots.priorOmitted < 1 || !digest(slots.baseStripped))) return false;
  return slots.positions.every((position, i) => Number.isSafeInteger(position) && position >= 0 && position < 8192 &&
    (i === 0 || position > slots.positions[i - 1]) && slots.ordinals[i] === position - i && digest(slots.digests[i]));
}

// A fixed field order makes object insertion order immaterial. Each slot is
// serialized once, even when shared by every checkpoint of a long branch.
const fields = ["digest", "role", "tool", "toolCallId", "toolName", "isError", "images", "positions", "digests",
  "ordinals", "stripped", "emptied", "marked", "priorOmitted", "baseStripped",
  "assistant", "shape", "calls", "shell", "thinking", "position"];
class ProofSequence<T extends object> {
  private readonly encoded = new WeakMap<T, string>();
  private readonly prefix: string[] = [];
  private hash = createHash("sha256");
  constructor(private readonly slots: Slots<T>, private readonly valid: (record: T) => boolean) {}

  private serialize(record: T): string | undefined {
    let encoded = this.encoded.get(record);
    if (!encoded) {
      if (!this.valid(record)) return undefined;
      encoded = JSON.stringify(record, fields);
      this.encoded.set(record, encoded);
    }
    return encoded;
  }

  private checksum(sequence: string[]): string {
    if (sequence.length < this.prefix.length || this.prefix.some((value, index) => value !== sequence[index])) {
      this.hash = createHash("sha256");
      this.prefix.length = 0;
    }
    for (let i = this.prefix.length; i < sequence.length; i++) {
      this.hash.update(sequence[i]).update("\n");
      this.prefix.push(sequence[i]);
    }
    return this.hash.copy().digest("hex");
  }

  append(records: readonly T[], count: number, version: number): string {
    if (records.length !== count || count > MAX_PRUNED_HISTORY_RECORDS) throw new Error("Invalid ACP history proof length");
    const sequence: string[] = [];
    for (const [index, record] of records.entries()) {
      const encoded = this.serialize(record);
      if (!encoded) throw new Error("Invalid ACP history proof record");
      const slot = this.slots[index] ??= [];
      const last = slot.at(-1);
      if (!last || this.serialize(last.record) !== encoded) slot.push({ from: version, record });
      sequence.push(encoded);
    }
    return this.checksum(sequence);
  }

  restore(count: number, version: number, expected?: string): T[] | undefined {
    if (!digest(expected) || !Number.isSafeInteger(version) || version < 1 || count > MAX_PRUNED_HISTORY_RECORDS ||
        !Array.isArray(this.slots) || this.slots.length < count) return undefined;
    const records: T[] = [], sequence: string[] = [];
    for (let i = 0; i < count; i++) {
      const slot = this.slots[i];
      if (!Array.isArray(slot)) return undefined;
      let selected: T | undefined;
      let from = 0;
      for (const entry of slot) {
        if (!entry || !Number.isSafeInteger(entry.from) || entry.from <= from) return undefined;
        if (entry.from > version) break;
        selected = entry.record;
        from = entry.from;
      }
      if (!selected) return undefined;
      const encoded = this.serialize(selected);
      if (!encoded) return undefined;
      sequence.push(encoded);
      records.push(selected);
    }
    return this.checksum(sequence) === expected ? records : undefined;
  }
}

// Rebuilding from the retained boundaries also collects every unreachable
// version. An earlier anchor never depends on the current checkpoint's slots.
export function encodeHistory(history: SavedBranchHistory, count: number): StoredHistory {
  const proofs: SavedProofData = { pruned: [], images: [] };
  const pruning = new ProofSequence(proofs.pruned, validPruned);
  const layouts = new ProofSequence(proofs.images, validImage);
  let version = 0;
  function reference({ pruned, images }: Pick<TurnAnchor, "pruned" | "images">, n: number) {
    if (!pruned && !images) return;
    const proof: SavedProofRef = { version: ++version };
    if (pruned) proof.prunedDigest = pruning.append(pruned.records, n, version);
    if (images) {
      if (images.records.reduce((sum, record) => sum + (record.images?.positions.length ?? 0), 0) > 256) {
        throw new Error("Too many images in ACP history proof");
      }
      proof.imageDigest = layouts.append(images.records, n, version);
    }
    return { proof };
  }
  const { pruned, images, anchors, ...rest } = history;
  const stored = anchors.map(({ pruned, images, ...anchor }) => ({ ...anchor, ...reference({ pruned, images }, anchor.messageCount) }));
  return { ...rest, anchors: stored, ...reference({ pruned, images }, count), ...(version ? { proofs } : {}) };
}

export function decodeHistory(history: StoredHistory, count: number): SavedBranchHistory {
  const { proof, proofs, anchors, ...rest } = history;
  if (!proofs && !proof && !anchors.some(anchor => anchor.proof)) return history;
  const pruning = new ProofSequence(proofs?.pruned ?? [], validPruned);
  const layouts = new ProofSequence(proofs?.images ?? [], validImage);
  function recover(ref: SavedProofRef | undefined, n: number) {
    if (!ref) return;
    const pruned = pruning.restore(n, ref.version, ref.prunedDigest);
    const images = layouts.restore(n, ref.version, ref.imageDigest);
    return {
      ...(pruned && { pruned: {
        records: pruned,
        hasToolResults: pruned.some(record => record.role === "toolResult"),
        hasAssistantRewrites: pruned.some(record => record.assistant !== undefined),
      } }),
      ...(images && images.reduce((sum, record) => sum + (record.images?.positions.length ?? 0), 0) <= 256 && { images: { records: images } }),
    };
  }
  const restored = anchors.map(({ proof, ...anchor }) => ({ ...anchor, ...recover(proof, anchor.messageCount) }));
  return { ...rest, anchors: restored, ...recover(proof, count) };
}
