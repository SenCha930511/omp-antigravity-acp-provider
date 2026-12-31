import { createHash } from "node:crypto";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { PendingDeliveryProof, SavedBranchCheckpoint } from "../../session-store.ts";
import { parseRelayCallId, TOOL_RELAY_CONTROL_NAME } from "../../tool-relay-protocol.mjs";
import type { TransferBlock } from "../prompt.ts";
import { NON_AUDIO_PLACEHOLDER, NON_VIDEO_PLACEHOLDER, type MediaSupport } from "../media.ts";
import { projectedMcpName } from "./relay.ts";
import type { RelayInvocation, RelayOutcome } from "./relay.ts";

export interface DeliveryBoundary {
  readonly promptLive: boolean;
  readonly reusable: boolean;
  readonly prefixIntact: boolean;
  readonly newUserRequest: boolean;
  readonly arriving: ReadonlySet<string>;
  readonly images: boolean;
  readonly media?: MediaSupport;
}

export interface DeliveryEntry {
  readonly callId: string;
  readonly toolName: string;
  readonly result: CallToolResult;
}

type DeliveryCheckpoint = Pick<SavedBranchCheckpoint,
  "acpSessionId" | "messageCount" | "historyFingerprint" | "ompPendingDeliveries">;
type ConvertResult = (message: ToolResultMessage) => CallToolResult;

// Hash the ordered content used for delivery, not SDK metadata or property order.
// Length prefixes avoid serializing a second copy of potentially large images.
function resultFingerprint(result: CallToolResult): string {
  const hash = createHash("sha256").update(result.isError ? "error" : "ok");
  for (const block of result.content) {
    if (block.type === "text") hash.update(`t${block.text.length}:`).update(block.text);
    else if (block.type === "image") {
      hash.update(`i${block.mimeType.length}:`).update(block.mimeType).update(`${block.data.length}:`).update(block.data);
    } else if (block.type === "audio") {
      hash.update(`a${block.mimeType.length}:`).update(block.mimeType).update(`${block.data.length}:`).update(block.data);
    } else if (block.type === "resource" && "blob" in block.resource) {
      const mimeType = block.resource.mimeType ?? "";
      hash.update(`r${block.resource.uri.length}:`).update(block.resource.uri)
        .update(`${mimeType.length}:`).update(mimeType)
        .update(`${block.resource.blob.length}:`).update(block.resource.blob);
    }
  }
  return hash.digest("hex");
}

export function pendingDeliveryProofs(entries: readonly DeliveryEntry[]): PendingDeliveryProof[] | undefined {
  if (!entries.length) return undefined;
  return entries.map(({ callId, toolName, result }) => ({ callId, toolName, resultFingerprint: resultFingerprint(result) }));
}

function pruned(message: ToolResultMessage): boolean {
  return Number.isFinite(Reflect.get(message, "prunedAt"));
}

function restoreFromHistory(proofs: readonly PendingDeliveryProof[], messageCount: number,
  context: Context, convert: ConvertResult): DeliveryEntry[] | undefined {
  const pending = new Map<string, { proof: PendingDeliveryProof; batch?: number; result?: CallToolResult }>();
  for (const proof of proofs) pending.set(proof.callId, { proof });
  let batch = -1;
  for (const [index, message] of context.messages.entries()) {
    if (message.role === "system") continue;
    if (message.role === "assistant") {
      batch = index;
      for (const block of message.content) {
        if (block.type !== "toolCall") continue;
        const entry = pending.get(block.id);
        if (!entry) continue;
        // A still-unabsorbed tool boundary can begin exactly at messageCount.
        if (index > messageCount || entry.batch !== undefined || entry.proof.toolName !== block.name) return undefined;
        entry.batch = batch;
      }
    } else if (message.role === "toolResult") {
      const entry = pending.get(message.toolCallId);
      if (!entry) continue;
      if (entry.batch !== batch || entry.result || entry.proof.toolName !== message.toolName || pruned(message)) return undefined;
      const result = convert(message);
      if (resultFingerprint(result) !== entry.proof.resultFingerprint) return undefined;
      entry.result = result;
    } else {
      batch = -1;
    }
  }
  const entries: DeliveryEntry[] = [];
  for (const { proof, result } of pending.values()) {
    if (!result) return undefined;
    entries.push({ callId: proof.callId, toolName: proof.toolName, result });
  }
  return entries;
}

interface RetainedResults {
  readonly contextCount: number;
  readonly contextFingerprint: string;
  readonly entries: readonly DeliveryEntry[];
}

export class RetainedDelivery {
  private readonly branches = new Map<string, Map<string, RetainedResults & { generation: number }>>();
  // A nonpersistent transport failure has no branch directory. Only its direct
  // retry may inherit these results, never a candidate selected from disk.
  private readonly retries = new Map<string, RetainedResults>();

  retain(routingId: string, checkpoint: DeliveryCheckpoint, generation: number, entries: readonly DeliveryEntry[]): void {
    if (!entries.length) return this.release(routingId, checkpoint.acpSessionId);
    let route = this.branches.get(routingId);
    if (!route) this.branches.set(routingId, route = new Map());
    route.set(checkpoint.acpSessionId, {
      generation, contextCount: checkpoint.messageCount, contextFingerprint: checkpoint.historyFingerprint, entries,
    });
  }

  // Looking at a candidate is not a transfer: the original may still be needed
  // after a failed publication. Only release it after the hand-off is committed.
  restore(routingId: string, checkpoint: DeliveryCheckpoint, generation: number,
    context: Context, convert: ConvertResult): readonly DeliveryEntry[] | undefined {
    const proofs = checkpoint.ompPendingDeliveries;
    const retained = this.branches.get(routingId)?.get(checkpoint.acpSessionId);
    if (retained && retained.generation === generation && retained.contextCount === checkpoint.messageCount &&
        retained.contextFingerprint === checkpoint.historyFingerprint) {
      const { entries } = retained;
      // An undispatched failure may leave the previous checkpoint unchanged.
      if (!proofs || (proofs.length === entries.length && proofs.every((proof, index) => {
        const entry = entries[index]!;
        return proof.callId === entry.callId && proof.toolName === entry.toolName &&
          proof.resultFingerprint === resultFingerprint(entry.result);
      }))) return entries;
    }
    return proofs ? restoreFromHistory(proofs, checkpoint.messageCount, context, convert) : [];
  }

  release(routingId: string, acpSessionId: string): void {
    const route = this.branches.get(routingId);
    if (route?.delete(acpSessionId) && !route.size) this.branches.delete(routingId);
  }

  retainRetry(routingId: string, contextCount: number, contextFingerprint: string, entries: readonly DeliveryEntry[]): void {
    if (entries.length) this.retries.set(routingId, { contextCount, contextFingerprint, entries });
  }

  takeRetry(routingId: string, context: Context, fingerprint: (messages: Context["messages"]) => string): readonly DeliveryEntry[] | undefined {
    const retry = this.retries.get(routingId);
    if (!retry) return undefined;
    this.retries.delete(routingId);
    if (context.messages.length < retry.contextCount ||
        fingerprint(context.messages.slice(0, retry.contextCount)) !== retry.contextFingerprint) return undefined;
    return retry.entries;
  }

  clear(): void {
    this.branches.clear();
    this.retries.clear();
  }
}

export interface DeliveryBatch {
  readonly id: number;
  readonly entries: readonly DeliveryEntry[];
  readonly blocks: readonly TransferBlock[];
}

export interface DeliveryDrop {
  readonly callId: string;
  readonly reason: string;
}

export interface DeliveryDecision {
  readonly batch?: DeliveryBatch;
  readonly deferred: readonly string[];
  readonly dropped: readonly DeliveryDrop[];
}

export interface RelayReader {
  inspect(callId: string): RelayOutcome;
}

type ObligationState = "open" | "claimed" | "delivered";

interface Obligation {
  readonly callId: string;
  readonly toolName: string;
  state: ObligationState;
  batchId?: number;
  // Kept so a binding replacement can hand a settled result to its successor.
  result?: CallToolResult;
}

export function hasUndeliveredRelay(delivery: Pick<RelayDelivery, "open">, callIds: Iterable<string>): boolean {
  const open = new Set(delivery.open());
  for (const callId of callIds) if (open.has(callId)) return true;
  return false;
}

const DEFAULT_MAX_ENVELOPE_BYTES = 96_000;

export function relayNoticeCallId(result: CallToolResult): string | undefined {
  if (result.isError) return undefined;
  const text = result.content
    .filter(block => block.type === "text")
    .map(block => block.type === "text" ? block.text : "")
    .join("");
  if (!text.startsWith("Tool still running.") || !text.includes(`Call ${TOOL_RELAY_CONTROL_NAME} with `)) return undefined;
  return parseRelayCallId(text);
}

export class RelayDelivery {
  private readonly obligations = new Map<string, Obligation>();
  private nextBatch = 1;

  constructor(
    private readonly relay: RelayReader,
    private readonly maxEnvelopeBytes = DEFAULT_MAX_ENVELOPE_BYTES,
  ) {}

  observe(invocation: RelayInvocation, noticeCallId: string | undefined): void {
    if (noticeCallId === undefined || noticeCallId !== invocation.id) return;
    if (this.obligations.has(invocation.id)) return;
    this.obligations.set(invocation.id, {
      callId: invocation.id,
      toolName: invocation.name,
      state: "open",
    });
  }

  consume(callId: string, result?: CallToolResult): void {
    if (result && relayNoticeCallId(result) === callId) return;
    const obligation = this.obligations.get(callId);
    if (!obligation || obligation.state === "delivered") return;
    if (obligation.result) {
      obligation.state = "delivered";
      return;
    }
    const outcome = this.relay.inspect(callId);
    if (outcome.kind === "settled") obligation.state = "delivered";
  }

  toolName(callId: string): string | undefined {
    return this.obligations.get(callId)?.toolName;
  }

  matchesArrival(message: ToolResultMessage, convert: ConvertResult): boolean {
    const obligation = this.obligations.get(message.toolCallId);
    if (!obligation || obligation.state !== "open" || obligation.toolName !== message.toolName || pruned(message)) return false;
    const result = this.settledResult(obligation);
    return result !== undefined && resultFingerprint(result) === resultFingerprint(convert(message));
  }

  decide(boundary: DeliveryBoundary): DeliveryDecision {
    const dropped: DeliveryDrop[] = [];
    const deferred: string[] = [];
    const entries: DeliveryEntry[] = [];
    if (!boundary.reusable || !boundary.prefixIntact) {
      for (const obligation of this.obligations.values()) {
        if (obligation.state !== "open") continue;
        this.obligations.delete(obligation.callId);
        dropped.push({ callId: obligation.callId, reason: boundary.reusable ? "prefix-changed" : "binding-replaced" });
      }
      return { deferred, dropped };
    }
    for (const obligation of this.obligations.values()) {
      if (obligation.state !== "open") continue;
      const outcome = obligation.result
        ? { kind: "settled" as const, state: obligation.result.isError ? "failed" as const : "fulfilled" as const, result: obligation.result }
        : this.relay.inspect(obligation.callId);
      if (outcome.kind === "unknown" || outcome.kind === "expired" || outcome.kind === "cancelled") {
        this.obligations.delete(obligation.callId);
        dropped.push({ callId: obligation.callId, reason: `relay-${outcome.kind}` });
        continue;
      }
      if (outcome.kind === "outstanding") {
        deferred.push(obligation.callId);
        continue;
      }
      if (boundary.promptLive) {
        deferred.push(obligation.callId);
        continue;
      }
      obligation.result = outcome.result;
      entries.push({ callId: obligation.callId, toolName: obligation.toolName, result: outcome.result });
    }
    if (entries.length === 0) return { deferred, dropped };
    const id = this.nextBatch++;
    for (const entry of entries) {
      const obligation = this.obligations.get(entry.callId);
      if (obligation) {
        obligation.state = "claimed";
        obligation.batchId = id;
      }
    }
    const flavor = boundary.newUserRequest ? "preface" : "continuation";
    // Delta results share the dispatch claim, but never need a second envelope.
    const envelopes = boundary.arriving.size ? entries.filter(entry => !boundary.arriving.has(entry.callId)) : entries;
    return {
      batch: {
        id,
        entries,
        blocks: !envelopes.length ? [] : toolResultEnvelope(envelopes, flavor, {
          images: boundary.images,
          media: boundary.media,
          maxBytes: this.maxEnvelopeBytes,
        }),
      },
      deferred,
      dropped,
    };
  }

  commit(batch: DeliveryBatch): void {
    for (const entry of batch.entries) {
      const obligation = this.obligations.get(entry.callId);
      if (obligation?.state === "claimed" && obligation.batchId === batch.id) obligation.state = "delivered";
    }
  }

  abandon(batch: DeliveryBatch): void {
    for (const entry of batch.entries) {
      const obligation = this.obligations.get(entry.callId);
      if (obligation?.state !== "claimed" || obligation.batchId !== batch.id) continue;
      obligation.state = "open";
      obligation.batchId = undefined;
    }
  }

  private settledResult(obligation: Obligation): CallToolResult | undefined {
    if (obligation.result) return obligation.result;
    // A pre-dispatch failure can precede decide() claiming a completed result.
    const outcome = this.relay.inspect(obligation.callId);
    return outcome.kind === "settled" ? outcome.result : undefined;
  }

  settledOpen(): DeliveryEntry[] {
    const entries: DeliveryEntry[] = [];
    for (const obligation of this.obligations.values()) {
      if (obligation.state === "delivered") continue;
      const result = this.settledResult(obligation);
      if (!result) continue;
      entries.push({ callId: obligation.callId, toolName: obligation.toolName, result });
    }
    return entries;
  }

  adopt(entries: readonly DeliveryEntry[]): void {
    for (const entry of entries) {
      if (this.obligations.has(entry.callId)) continue;
      this.obligations.set(entry.callId, {
        callId: entry.callId,
        toolName: entry.toolName,
        state: "open",
        result: entry.result,
      });
    }
  }

  reset(): void {
    this.obligations.clear();
  }

  open(): readonly string[] {
    return [...this.obligations.values()].filter(item => item.state !== "delivered").map(item => item.callId);
  }
}

export function toolResultEnvelope(
  entries: readonly DeliveryEntry[],
  flavor: "continuation" | "preface",
  options: { readonly images: boolean; readonly media?: MediaSupport; readonly maxBytes: number },
): TransferBlock[] {
  const share = entries.length > 0 ? Math.max(1, Math.floor(options.maxBytes / entries.length)) : options.maxBytes;
  const blocks: TransferBlock[] = [];
  for (const entry of entries) {
    const full = resultText(entry.result);
    const text = truncateUtf8(full, share);
    const truncated = text !== full;
    blocks.push({
      type: "text",
      text: `<tool_result id="${entry.callId}" name="${projectedMcpName(entry.toolName)}"${entry.result.isError ? ' error="true"' : ""}>\n` +
        `${escapeClosingTag(text)}${truncated ? "\n[tool result truncated for delivery]" : ""}\n</tool_result>\n\n`,
    });
    for (const block of entry.result.content) {
      if (block.type === "image") {
        if (options.images) blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
        else blocks.push({ type: "text", text: `[image ${block.mimeType} omitted: this agent does not accept image input]` });
      } else if (block.type === "audio") {
        if (options.media?.audio) blocks.push({ type: "audio", data: block.data, mimeType: block.mimeType });
        else blocks.push({ type: "text", text: NON_AUDIO_PLACEHOLDER });
      } else if (block.type === "resource" && "blob" in block.resource) {
        if (options.media?.video) {
          blocks.push({ type: "resource", resource: { uri: block.resource.uri, mimeType: block.resource.mimeType ?? "application/octet-stream", blob: block.resource.blob } });
        } else {
          blocks.push({ type: "text", text: NON_VIDEO_PLACEHOLDER });
        }
      }
    }
  }
  if (flavor === "continuation") {
    blocks.push({ type: "text", text: "Continue the task with these tool results. These results are final for these call ids; do not call these tools again for them." });
  }
  return blocks;
}

function resultText(result: CallToolResult): string {
  return result.content
    .filter(block => block.type === "text")
    .map(block => block.type === "text" ? block.text : "")
    .join("\n");
}

function truncateUtf8(text: string, maxBytes: number): string {
  let output = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    output += character;
    bytes += size;
  }
  return output;
}

function escapeClosingTag(text: string): string {
  return text.replaceAll("</tool_result>", "<\\/tool_result>");
}
