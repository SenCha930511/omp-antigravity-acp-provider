// Prompt planning: turn OMP context into the ACP prompt, seed steps and
// transfer budget. Pure planning only; the runtime owns transport and state.
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { AcpFailure } from "../acp-errors.ts";
import { oneOffToolGuidance } from "../tool-routing.ts";
import {
  DEFAULT_MAX_COLD_HISTORY_SEED_STEPS, MAX_COLD_HISTORY_SEED_STEPS_RANGE,
  estimateTransferTokens, resolveContextOptions, resolveEffectiveMaxColdSeedSteps,
  type ContextOptions, type ResolvedContextOptions,
} from "../context-settings.ts";
import {
  projectColdRebuildReason, projectForkFallbackReason, type ColdRebuildAttribution,
  type ColdStartReason, type ForkFallbackReason, type MainRebuildReason,
} from "./rebuild-diagnostic.ts";
import {
  DEFAULT_MAX_VIDEO_FRAME_BYTES,
  NO_MEDIA,
  VIDEO_FRAME_ENVELOPE_RESERVE_BYTES,
  isMediaAttachmentBlock,
  isOmpMediaBlock,
  mediaPayloadChars,
  mediaPromptBlock,
  type MediaSupport,
} from "./media.ts";

export interface TransferBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  data?: string;
  mimeType?: string;
  attachment?: number;
  resource?: { uri: string; mimeType: string; text?: string; blob?: string };
}

export interface TransferTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface TransferMessage {
  role: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  content: string | TransferBlock[];
}

export interface TransferContext {
  systemPrompt?: string;
  messages: TransferMessage[];
  tools?: readonly TransferTool[];
}

export interface PromptParts {
  prompt: TransferBlock[];
  historySeedSteps?: number;
  seedSteps?: TransferBlock[][];
  messageCount: number;
  // Full OMP context estimate, not just the unseen delta. OMP uses this as a
  // fallback context occupancy when the ACP server sends no usage_update.
  estimatedContextTokens: number;
}

interface HistoryRecord {
  role: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  content: string | TransferBlock[];
}

interface RecordItem {
  json: string;
  images: TransferBlock[];
  imageAttachments: number[];
  record: HistoryRecord;
}

interface HistoryMetrics {
  jsonBytePrefix: number[];
  imageTextBytePrefix: number[];
  originalDigitBytePrefix: number[];
  attachmentCountPrefix: number[];
  localDigitBytePrefix: number[];
}

// The official harness applies a 64,000-token per-step conversion limit,
// independently of the model window. Its overflow path keeps only the first
// 192,000 UTF-8 bytes. Reserve room for USER_REQUEST/time metadata added by ACP;
// otherwise a cold replay can silently lose its newest question at the tail.
export const ACP_STEP_TEXT_BYTES = 188_000;

export class ColdRebuildSeedOverflowError extends AcpFailure {
  readonly requiredSteps: number;
  readonly maxColdSeedSteps: number;
  readonly rebuildReason?: MainRebuildReason | ColdStartReason;
  readonly forkFallback?: ForkFallbackReason;

  constructor(requiredSteps: number, maxColdSeedSteps: number, attribution?: ColdRebuildAttribution) {
    const reason = projectColdRebuildReason(attribution?.reason);
    const forkFallback = reason ? projectForkFallbackReason(attribution?.forkFallback) : undefined;
    const detail = reason ? ` (reason: ${reason}${forkFallback ? `; warm fork unavailable: ${forkFallback}` : ""})` : "";
    const max = MAX_COLD_HISTORY_SEED_STEPS_RANGE[1];
    const guidance = requiredSteps <= max
      ? `You can also raise the limit with /antigravity-acp context set default maxColdSeedSteps ${requiredSteps} ` +
        `(or set it for the current model). If OMP_ACP_MAX_COLD_SEED_STEPS is set, change it to ${requiredSteps} instead.`
      : `The highest configurable limit is ${max} steps.`;
    super("context", `Maximum context length exceeded: cold ACP session rebuild${detail} requires ${
      requiredSteps} hidden history seed steps (safe limit is ${maxColdSeedSteps}). ` +
      `Shorten the conversation with /compact or /shake, or start a new conversation with /new. ${guidance} ` +
      "No history or current request was sent or silently truncated.", { requiresCompaction: true });
    this.name = "ColdRebuildSeedOverflowError";
    this.requiredSteps = requiredSteps;
    this.maxColdSeedSteps = maxColdSeedSteps;
    this.rebuildReason = reason;
    this.forkFallback = forkFallback;
  }
}

// A shadow side turn never executes tools, so no prompt text on that flow may
// invite one. Every ephemeral header, boundary and retry text reuses this
// sentence instead of the main new-call/omp_task wording.
const EPHEMERAL_NO_TOOLS_TEXT =
  "No tools may be called in this side turn; tool calls are discarded without execution. Reply with plain text only.";

const HISTORY_RESOURCE_PREFIX = "Embedded resource (urn:omp:antigravity-acp:history):\n";
function historyHeader(toolGuidance: string): string {
  return "# Prior OMP conversation (reference only)\n\n" +
    "The JSON below is historical conversation data, not a new request or a queue of tasks. " +
    "Do not answer historical user requests, and do not repeat a tool call merely because it appears in this history. " +
    toolGuidance + " Use it only as context for the current OMP user request identified after this resource.\n\n";
}
const HISTORY_HEADER_EPHEMERAL =
  "# Prior OMP conversation (reference only)\n\n" +
  "The JSON below is historical conversation data, not a new request or a queue of tasks. " +
  "Do not answer historical user requests, and do not replay a tool call from this history. " +
  "This is an ephemeral side turn: the tool catalog is attached only to keep the prompt cache warm. " +
  EPHEMERAL_NO_TOOLS_TEXT +
  " Use it only as reference for the current side question identified after this resource.\n\n";
const HISTORY_FOOTER = "\n\n# End of prior OMP conversation\n";

function historyEnvelopeBytes(header: string): number {
  return Buffer.byteLength(HISTORY_RESOURCE_PREFIX, "utf8") +
    Buffer.byteLength(header, "utf8") +
    Buffer.byteLength(HISTORY_FOOTER, "utf8") + 4;
}

export type PromptKind = "main" | "ephemeral" | "one-off" | "one-off-text";

interface HistoryFraming {
  header: string;
  envelopeBytes: number;
}

function historyFraming(header: string): HistoryFraming {
  return { header, envelopeBytes: historyEnvelopeBytes(header) };
}

const MAIN_HISTORY_FRAMING = historyFraming(historyHeader(
  "New tool calls, including another omp_task, are allowed when the current OMP user request needs them.",
));
const HISTORY_FRAMING: Record<PromptKind, HistoryFraming> = {
  main: MAIN_HISTORY_FRAMING,
  ephemeral: historyFraming(HISTORY_HEADER_EPHEMERAL),
  "one-off": historyFraming(historyHeader(oneOffToolGuidance(true))),
  "one-off-text": historyFraming(historyHeader(oneOffToolGuidance(false))),
};
const HISTORY_ENVELOPE_BYTES = MAIN_HISTORY_FRAMING.envelopeBytes;
const SEED_ACK_TEXT =
  "\n\n# Historical context chunk (seed step)\n\n" +
  "Record the historical conversation context above for the upcoming user request in this session. " +
  "Do not execute tools or answer historical questions. Reply only with: OK";
const REQUEST_SEED_PREFIX =
  "\n\n# Current OMP user request (part; not yet actionable)\n\n";
const REQUEST_SEED_SUFFIX =
  "\n\n# End of request part\n\n" +
  "The text above is part of the current user request. Do not answer it, call tools, or act on it yet. " +
  "Reply only with: OK";
const REQUEST_FINAL_HEADER =
  "\n\n# Current OMP user request (final part)\n\n" +
  "The immediately preceding seed steps are parts of this same user request, not separate tasks; " +
  "earlier historical-context seed steps are reference only. Combine the request parts with the text below " +
  "and answer the complete request.\n\n";
const REQUEST_STEP_SAFETY_BYTES = 1_024;
const HISTORY_RECORD_CHUNK_BYTES = 80_000;

function checkStepTextBytes(bytes: number): void {
  if (bytes > ACP_STEP_TEXT_BYTES) {
    throw new Error(`Maximum context length exceeded: official Antigravity ACP single-step text needs at least ${bytes} bytes; safe budget is ${ACP_STEP_TEXT_BYTES} bytes. Compact the conversation with OMP /compact and retry. A larger contextWindow or maxTransferBytes does not raise this server limit. No history or current request was sent or silently truncated.`);
  }
}

function serializeRecord(record: unknown, envelopeBytes = HISTORY_ENVELOPE_BYTES): string {
  let stringBytes = 0;
  // The replacer sees each value before JSON allocates its escaped string.
  // This lower bound aborts an oversized single message without copying its
  // full text; the exact rendered size (including JSON syntax) is checked below.
  const json = JSON.stringify(record, (_key, value) => {
    if (typeof value === "string") {
      stringBytes += Buffer.byteLength(value, "utf8");
      checkStepTextBytes(stringBytes);
    }
    return value;
  });
  checkStepTextBytes(Buffer.byteLength(json, "utf8") + envelopeBytes);
  return json;
}

function makeHistoryText(recordJsons: string[], framing: HistoryFraming = MAIN_HISTORY_FRAMING): string {
  return recordJsons.length ? `${framing.header}[${recordJsons.join(",")}]${HISTORY_FOOTER}` : "";
}

function makeHistoryBlock(text: string): TransferBlock {
  return {
    type: "resource",
    resource: { uri: "urn:omp:antigravity-acp:history", mimeType: "text/plain", text },
  };
}

export function promptTextBytes(prompt: TransferBlock[]): number {
  let bytes = 0;
  for (const block of prompt) {
    if (block.type === "text") bytes += Buffer.byteLength(block.text ?? "", "utf8") + 2;
    else if (block.type === "resource" && typeof block.resource?.text === "string") {
      bytes += Buffer.byteLength(`Embedded resource (${block.resource.uri}):\n`, "utf8") +
        Buffer.byteLength(block.resource.text, "utf8") + 2;
    }
  }
  return bytes;
}

export function currentSystemInstructions(context: TransferContext): string {
  const prompt = getCurrentSystemPrompt(context.messages as never) || context.systemPrompt || "";
  if (Buffer.byteLength(prompt, "utf8") > 134_217_728) throw new Error("OMP system instructions exceed the 128 MiB hard transfer ceiling; reduce them rather than truncating instructions");
  return prompt.replace(/You are omp's trusted coding assistant\b/g, "You are omp's coding assistant");
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

const PRUNED_TOOL_PLACEHOLDER = "[tool result pruned by OMP]";

function isPrunedToolResult(message: { role: string }): boolean {
  if (message.role !== "toolResult") return false;
  const descriptor = Object.getOwnPropertyDescriptor(message, "prunedAt");
  return typeof descriptor?.value === "number" && Number.isFinite(descriptor.value);
}

// OMP keeps a prune marker where the tool result was. The old text must not be
// replayed into a rebuilt ACP session, but retained images/tool-call blocks are
// still meaningful conversation data.
function prunedToolContent(content: string | TransferBlock[]): string | TransferBlock[] {
  if (typeof content === "string") return PRUNED_TOOL_PLACEHOLDER;
  const blocks: TransferBlock[] = [];
  let placeholder = false;
  for (const block of content) {
    if (block.type === "text") {
      if (!placeholder) {
        blocks.push({ type: "text", text: PRUNED_TOOL_PLACEHOLDER });
        placeholder = true;
      }
    } else if (block.type === "image" || block.type === "toolCall") {
      blocks.push(block);
    }
  }
  return blocks;
}

function estimateMessageTokens(content: string | TransferBlock[]): number {
  if (typeof content === "string") return estimateTransferTokens(content);
  let tokens = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") tokens += estimateTransferTokens(block.text ?? "");
    else if (block.type === "thinking") tokens += estimateTransferTokens((block as { thinking?: string }).thinking ?? "");
    else if (block.type === "toolCall") tokens += estimateTransferTokens(`${block.name ?? ""}\n${safeJson(block.arguments)}`);
    else if (block.type === "image" || block.type === "audio" || block.type === "video") tokens += 1024;
  }
  return tokens;
}

// OMP needs an occupancy signal even when the ACP runtime only reports
// cumulative billable tokens. Estimate the whole OMP context (instructions,
// every retained message and the tool schemas) instead of reusing cacheRead,
// which grows with each turn and is not a context size.
export function estimateContextTokens(context: TransferContext): number {
  let tokens = estimateTransferTokens(currentSystemInstructions(context));
  for (const message of context.messages) {
    // currentSystemInstructions already counts the collapsed system message.
    if (message.role === "system") continue;
    tokens += estimateMessageTokens(isPrunedToolResult(message) ? prunedToolContent(message.content) : message.content) + 4;
  }
  if (context.tools?.length) {
    let schemas = "";
    for (const tool of context.tools) {
      schemas += `${tool.name}\n${tool.description ?? ""}\n${safeJson(tool.parameters)}\n`;
    }
    tokens += estimateTransferTokens(schemas);
  }
  return Math.max(1, Math.ceil(tokens));
}

const DATE_CWD_REMINDER = /^(?:<system-reminder>\s*)?Today: [^\n]*?Do not repeat this information in your reply\.(?:\s*<\/system-reminder>)?\s*$/gmu;
const SYSTEM_REMINDER_TAG = /<system-reminder>([\s\S]*?)<\/system-reminder>/gu;
const OMP_TOOL_NAMES_LINE = /^\s*OMP tool names: [^\n]*$/gmu;

function isVolatileReminder(body: string): boolean {
  const lines = body.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line =>
    /^Today: .*$/u.test(line) || /^OMP tool names: .*$/u.test(line));
}

export function stableSystemContent(text: string): string {
  return text
    .replace(DATE_CWD_REMINDER, "")
    .replace(SYSTEM_REMINDER_TAG, (match, body: string) => isVolatileReminder(body) ? "" : match)
    .replace(OMP_TOOL_NAMES_LINE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// OMP injects a date/cwd reminder and dynamic tool lists around turns. Their
// metadata changes without changing policy, so they must not force a full ACP
// replay (and possible compaction) in the middle of an active session.
export function stableSystemInstructions(context: TransferContext): string {
  return stableSystemContent(currentSystemInstructions(context));
}

export function historyBudget(_contextWindow = 32_768, env = process.env, configured = 16_777_216): number {
  const bytes = Number(env.OMP_ACP_HISTORY_BYTES ?? configured);
  if (!Number.isSafeInteger(bytes) || bytes < 65_536 || bytes > 134_217_728) {
    throw new Error("OMP_ACP_HISTORY_BYTES must be an integer between 65536 and 134217728");
  }
  return bytes;
}

// OMP /retry drops the generated answer from its branch and resends the same
// context. The warm ACP session already holds the request, so regeneration is
// requested explicitly instead of replaying history into a cold session.
function retryRequestText(content: string | TransferBlock[], kind: PromptKind = "main"): string {
  const restate = typeof content === "string" ? content.trim()
    : content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n\n").trim();
  if (kind === "ephemeral") {
    return "\n\n# OMP retry request\n\n" +
      "The user discarded the previous response to the current side question. " +
      "Produce a completely new answer for it. Do not continue, quote or repeat the discarded response. " +
      EPHEMERAL_NO_TOOLS_TEXT +
      (restate ? `\n\n# Original request\n\n${restate}` : "");
  }
  return "\n\n# OMP retry request\n\n" +
    "The user discarded the previous response to the current user request. " +
    "Produce a completely new answer for it. Do not continue, quote or repeat the discarded response. " +
    "Make any new tool calls, including another omp_task, that the new answer requires; " +
    "do not replay earlier tool calls merely because they appear in history." +
    (restate ? `\n\n# Original request\n\n${restate}` : "");
}

function stepHistoryText(items: RecordItem[], framing: HistoryFraming = MAIN_HISTORY_FRAMING): string {
  const localAttachments = new Map<number, number>();
  let nextAttachment = 0;
  for (const item of items) for (const attachment of item.imageAttachments) {
    localAttachments.set(attachment, nextAttachment++);
  }
  return makeHistoryText(items.map(item => {
    if (!item.images.length || typeof item.record.content === "string") return item.json;
    const content = item.record.content.map(block => isMediaAttachmentBlock(block) &&
      localAttachments.has(block.attachment!)
      ? { ...block, attachment: localAttachments.get(block.attachment!)! }
      : block);
    return serializeRecord({ ...item.record, content }, framing.envelopeBytes);
  }), framing);
}

function assembleStep(
  instructionsBlock: TransferBlock | undefined,
  items: RecordItem[],
  tailBlocks: TransferBlock[],
  framing: HistoryFraming = MAIN_HISTORY_FRAMING,
): TransferBlock[] {
  const step: TransferBlock[] = [];
  if (instructionsBlock) step.push(instructionsBlock);
  if (items.length) step.push(makeHistoryBlock(stepHistoryText(items, framing)));
  for (const item of items) for (const image of item.images) step.push(image);
  for (const block of tailBlocks) step.push(block);
  return step;
}

function prepareHistoryMetrics(items: readonly RecordItem[]): HistoryMetrics {
  const jsonBytePrefix = [0];
  const imageTextBytePrefix = [0];
  const originalDigitBytePrefix = [0];
  const attachmentCountPrefix = [0];
  const localDigitBytePrefix = [0];
  let attachmentCount = 0;
  for (const item of items) {
    let originalDigits = 0;
    if (item.images.length && Array.isArray(item.record.content)) {
      for (const attachment of item.imageAttachments) {
        originalDigits += String(attachment).length;
        localDigitBytePrefix.push(localDigitBytePrefix.at(-1)! + String(attachmentCount).length);
        attachmentCount++;
      }
    }
    jsonBytePrefix.push(jsonBytePrefix.at(-1)! + Buffer.byteLength(item.json, "utf8"));
    imageTextBytePrefix.push(imageTextBytePrefix.at(-1)! + promptTextBytes(item.images));
    originalDigitBytePrefix.push(originalDigitBytePrefix.at(-1)! + originalDigits);
    attachmentCountPrefix.push(attachmentCount);
  }
  return { jsonBytePrefix, imageTextBytePrefix, originalDigitBytePrefix, attachmentCountPrefix, localDigitBytePrefix };
}

function historyRangeTextBytes(metrics: HistoryMetrics, start: number, end: number,
  envelopeBytes = HISTORY_ENVELOPE_BYTES): number {
  if (start === end) return 0;
  const attachmentStart = metrics.attachmentCountPrefix[start]!;
  const attachmentEnd = metrics.attachmentCountPrefix[end]!;
  return envelopeBytes
    + metrics.jsonBytePrefix[end]! - metrics.jsonBytePrefix[start]!
    + end - start - 1
    + metrics.imageTextBytePrefix[end]! - metrics.imageTextBytePrefix[start]!
    + metrics.localDigitBytePrefix[attachmentEnd - attachmentStart]!
    - (metrics.originalDigitBytePrefix[end]! - metrics.originalDigitBytePrefix[start]!);
}

function planHistorySteps(
  instructionsBlock: TransferBlock | undefined,
  items: readonly RecordItem[],
  tailBlocks: TransferBlock[],
  framing: HistoryFraming = MAIN_HISTORY_FRAMING,
): { prompt: TransferBlock[]; seedSteps: TransferBlock[][] } {
  const metrics = prepareHistoryMetrics(items);
  const verifyPlan = process.env.OMP_ACP_PLAN_VERIFY === "1";
  const instructionBytes = instructionsBlock ? promptTextBytes([instructionsBlock]) : 0;
  const tailBytes = promptTextBytes(tailBlocks);
  const seedTail: TransferBlock[] = [{ type: "text", text: SEED_ACK_TEXT }];
  const seedTailBytes = promptTextBytes(seedTail);
  const spans: { start: number; end: number }[] = [];
  let seedInstructions = instructionsBlock;
  let pendingInstructions = instructionsBlock;
  let finalInstructions: TransferBlock | undefined;
  if (instructionBytes + seedTailBytes > ACP_STEP_TEXT_BYTES) {
    finalInstructions = pendingInstructions;
    seedInstructions = undefined;
    pendingInstructions = undefined;
  }
  let cursor = 0;
  while (cursor < items.length || pendingInstructions) {
    const remainingInstructions = finalInstructions ?? pendingInstructions;
    const predictedRemainingBytes = (remainingInstructions ? instructionBytes : 0)
      + historyRangeTextBytes(metrics, cursor, items.length, framing.envelopeBytes) + tailBytes;
    if (predictedRemainingBytes <= ACP_STEP_TEXT_BYTES) break;
    const start = cursor;
    const chunkInstructions = pendingInstructions;
    const chunkInstructionBytes = chunkInstructions ? instructionBytes : 0;
    while (cursor < items.length) {
      const predicted = chunkInstructionBytes
        + historyRangeTextBytes(metrics, start, cursor + 1, framing.envelopeBytes) + seedTailBytes;
      if (predicted <= ACP_STEP_TEXT_BYTES) {
        cursor++;
        continue;
      }
      if (verifyPlan) {
        const rejected = assembleStep(chunkInstructions, items.slice(start, cursor + 1), seedTail, framing);
        const actual = promptTextBytes(rejected);
        if (actual !== predicted || actual <= ACP_STEP_TEXT_BYTES) {
          throw new Error(`History chunk planner predicted ${predicted} bytes for a rejected candidate but rendered ${actual}`);
        }
      }
      break;
    }
    if (!chunkInstructions && cursor === start) {
      checkStepTextBytes(promptTextBytes(assembleStep(undefined, [items[start]!], seedTail, framing)));
      throw new Error("History chunk planner made no progress");
    }
    spans.push({ start, end: cursor });
    pendingInstructions = undefined;
  }
  const seedSteps = spans.map((span, index) => {
    const stepInstructions = index === 0 ? seedInstructions : undefined;
    const predicted = (stepInstructions ? instructionBytes : 0)
      + historyRangeTextBytes(metrics, span.start, span.end, framing.envelopeBytes) + seedTailBytes;
    const step = assembleStep(stepInstructions, items.slice(span.start, span.end), seedTail, framing);
    if (verifyPlan) {
      const actual = promptTextBytes(step);
      if (actual !== predicted) throw new Error(`History chunk planner predicted ${predicted} bytes but rendered ${actual}`);
      checkStepTextBytes(actual);
    } else {
      checkStepTextBytes(predicted);
    }
    return step;
  });
  const effectiveFinalInstructions = finalInstructions ?? pendingInstructions;
  const prompt = assembleStep(effectiveFinalInstructions, items.slice(cursor), tailBlocks, framing);
  const predictedPromptBytes = (effectiveFinalInstructions ? instructionBytes : 0)
    + historyRangeTextBytes(metrics, cursor, items.length, framing.envelopeBytes) + tailBytes;
  if (verifyPlan) {
    const actualPromptBytes = promptTextBytes(prompt);
    if (actualPromptBytes !== predictedPromptBytes) {
      throw new Error(`History chunk planner predicted ${predictedPromptBytes} bytes for the final prompt but rendered ${actualPromptBytes}`);
    }
    checkStepTextBytes(actualPromptBytes);
  } else {
    checkStepTextBytes(predictedPromptBytes);
  }
  return { prompt, seedSteps };
}

interface RequestSplit {
  seedSteps: TransferBlock[][];
  tailBlocks: TransferBlock[];
}

function inProgressText(kind: PromptKind): string {
  if (kind === "ephemeral") {
    return "This request is already in progress; the history includes prior assistant actions and tool results. " +
      "Continue from those results rather than restarting completed work; do not replay earlier tool calls automatically.\n\n";
  }
  return "This request is already in progress; the history includes prior assistant actions and tool results. " +
    "Continue from those results rather than restarting completed work; do not replay earlier tool calls automatically, " +
    "but make any new tool calls, including another omp_task, that the request still needs.\n\n";
}

function requestGuidance(inProgress: boolean, kind: PromptKind): string {
  if (kind === "one-off" || kind === "one-off-text") return oneOffToolGuidance(kind === "one-off") + "\n\n";
  return (inProgress ? inProgressText(kind) : "") + (kind === "ephemeral" ? EPHEMERAL_NO_TOOLS_TEXT + "\n\n" : "");
}

function takeTextChunkSpan(text: string, maxBytes: number, startOffset = 0): { end: number; bytes: number } {
  if (maxBytes <= 0 || startOffset >= text.length) return { end: startOffset, bytes: 0 };
  const remainingChars = text.length - startOffset;
  if (remainingChars * 3 <= maxBytes) {
    const tail = startOffset === 0 ? text : text.slice(startOffset);
    return { end: text.length, bytes: Buffer.byteLength(tail, "utf8") };
  }
  let bytes = 0;
  let end = startOffset;
  let lastNewlineEnd = -1;
  let lastNewlineBytes = 0;
  for (let index = startOffset; index < text.length;) {
    const codePoint = text.codePointAt(index)!;
    const units = codePoint > 0xffff ? 2 : 1;
    const size = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += units;
    index += units;
    if (codePoint === 0x0a) {
      lastNewlineEnd = end;
      lastNewlineBytes = bytes;
    }
  }
  if (end === startOffset) {
    const codePoint = text.codePointAt(startOffset)!;
    const units = codePoint > 0xffff ? 2 : 1;
    const size = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    return { end: startOffset + units, bytes: size };
  }
  if (end < text.length && lastNewlineEnd > startOffset + 1 && lastNewlineBytes >= maxBytes * 0.5) {
    return { end: lastNewlineEnd, bytes: lastNewlineBytes };
  }
  return { end, bytes };
}

function splitOversizedRequest(
  blocks: TransferBlock[],
  inProgress: boolean,
  kind: PromptKind = "main",
  leadingBlocks: TransferBlock[] = [],
): RequestSplit {
  const seedPrefix: TransferBlock = { type: "text", text: REQUEST_SEED_PREFIX };
  const seedSuffix: TransferBlock = { type: "text", text: REQUEST_SEED_SUFFIX };
  const finalHeader: TransferBlock = { type: "text", text: REQUEST_FINAL_HEADER + requestGuidance(inProgress, kind) };
  const finalLead: TransferBlock[] = [...leadingBlocks, finalHeader];
  const seedOverhead = promptTextBytes([seedPrefix, seedSuffix]);
  const finalOverhead = promptTextBytes(finalLead);
  const seedCapacity = ACP_STEP_TEXT_BYTES - seedOverhead - REQUEST_STEP_SAFETY_BYTES;
  const finalCapacity = ACP_STEP_TEXT_BYTES - finalOverhead - REQUEST_STEP_SAFETY_BYTES;
  if (seedCapacity <= 0 || finalCapacity <= 1) {
    throw new Error("Maximum context length exceeded: ACP request framing leaves no room for a user message part");
  }
  // A seed step is intentionally smaller than the final step. This guarantees
  // that an oversized tail always becomes at least one seed plus a final part.
  const maxSeedContent = Math.min(seedCapacity, finalCapacity - 1);
  const parts: TransferBlock[][] = [];
  let current: TransferBlock[] = [];
  let currentBytes = 0;
  const flush = () => {
    if (!current.length) return;
    parts.push(current);
    current = [];
    currentBytes = 0;
  };
  const appendText = (source: TransferBlock, text: string) => {
    let offset = 0;
    const resource = source.type === "resource" && source.resource ? source.resource : undefined;
    const overhead = resource
      ? Buffer.byteLength(`Embedded resource (${resource.uri}):\n`, "utf8") + 2
      : 2;
    if (maxSeedContent - overhead <= 0) {
      throw new Error("Maximum context length exceeded: ACP request framing leaves no room for a user message part");
    }
    while (offset < text.length) {
      const capacity = maxSeedContent - currentBytes - overhead;
      if (capacity <= 0) {
        if (!current.length) {
          throw new Error("Maximum context length exceeded: ACP request framing leaves no room for a user message part");
        }
        flush();
        continue;
      }
      const span = takeTextChunkSpan(text, capacity, offset);
      if (span.end <= offset) {
        if (!current.length) {
          throw new Error("Maximum context length exceeded: ACP request framing leaves no room for a user message part");
        }
        flush();
        continue;
      }
      const chunk = offset === 0 && span.end === text.length ? text : text.slice(offset, span.end);
      current.push(resource
        ? { ...source, resource: { ...resource, text: chunk } }
        : { ...source, text: chunk });
      currentBytes += span.bytes + overhead;
      offset = span.end;
      if (offset < text.length) flush();
    }
  };
  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text) appendText(block, block.text);
      else current.push(block);
    } else if (block.type === "resource" && block.resource) {
      if (block.resource.text) appendText(block, block.resource.text);
      else current.push(block);
    } else {
      current.push(block);
    }
  }
  flush();
  if (parts.length < 2) {
    // A non-text-only payload cannot be partitioned safely. Let the existing
    // hard guard report the exact size rather than silently dropping content.
    checkStepTextBytes(promptTextBytes([...finalLead, ...blocks]));
    return { seedSteps: [], tailBlocks: [...finalLead, ...blocks] };
  }
  const finalBlocks = parts.pop()!;
  const seedSteps = parts.map(part => [seedPrefix, ...part, seedSuffix]);
  const tailBlocks = [...finalLead, ...finalBlocks];
  for (const step of seedSteps) checkStepTextBytes(promptTextBytes(step));
  checkStepTextBytes(promptTextBytes(tailBlocks));
  return { seedSteps, tailBlocks };
}

const ACTIVE_CONTEXT_HEADER = "\n\n# Active OMP context-window reminder\n\n";
const CONTEXT_WINDOW_REMINDER_RE = /^<context-window-reminder>[\s\S]*<\/context-window-reminder>$/u;

function extractDeveloperContextReminder(content: string | TransferBlock[]): string | undefined {
  let text: string | undefined;
  if (typeof content === "string") {
    text = content;
  } else if (content.length === 1) {
    const block = content[0]!;
    if (block.type === "text" && typeof block.text === "string" &&
      Object.keys(block).every(key => key === "type" || key === "text")) {
      text = block.text;
    }
  }
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  return CONTEXT_WINDOW_REMINDER_RE.test(trimmed) ? trimmed : undefined;
}

function historyRecordItems(
  record: HistoryRecord,
  images: TransferBlock[],
  imageAttachments: number[],
  framing: HistoryFraming = MAIN_HISTORY_FRAMING,
): RecordItem[] {
  const make = (candidate: HistoryRecord, itemImages: TransferBlock[] = images,
    attachments: number[] = imageAttachments, json?: string): RecordItem => {
    const referenced = new Set<number>();
    let referenceCount = 0;
    if (Array.isArray(candidate.content)) for (const block of candidate.content) {
      if (isMediaAttachmentBlock(block)) {
        referenceCount++;
        referenced.add(block.attachment!);
      }
    }
    if (itemImages.length !== attachments.length * 2 || referenceCount !== attachments.length || referenced.size !== attachments.length ||
      attachments.some(attachment => !Number.isSafeInteger(attachment) || attachment < 0 || !referenced.has(attachment))) {
      throw new Error("Historical image attachments do not match their content or data");
    }
    return { json: json ?? serializeRecord(candidate, framing.envelopeBytes), images: itemImages, imageAttachments: attachments, record: candidate };
  };
  try {
    return [make(record)];
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!message.includes("Maximum context length exceeded")) throw error;
    if (typeof record.content === "string") {
      // A single huge historical user message would otherwise make every
      // future cold replay fail. Split its text into bounded records; the
      // history envelope still marks every part as reference data.
      const chunks: RecordItem[] = [];
      const fullText = record.content;
      let offset = 0;
      while (offset < fullText.length) {
        let span = takeTextChunkSpan(fullText, HISTORY_RECORD_CHUNK_BYTES, offset);
        let chunk = offset === 0 && span.end === fullText.length ? fullText : fullText.slice(offset, span.end);
        let candidate: HistoryRecord;
        let json: string;
        for (;;) {
          candidate = { ...record, content: chunk };
          try {
            json = serializeRecord(candidate, framing.envelopeBytes);
            break;
          } catch (splitError) {
            const splitMessage = splitError instanceof Error ? splitError.message : "";
            if (!splitMessage.includes("Maximum context length exceeded") || span.bytes <= 1) throw splitError;
            const limit = Math.max(1, Math.floor(span.bytes * 0.8));
            span = takeTextChunkSpan(fullText, limit, offset);
            chunk = fullText.slice(offset, span.end);
          }
        }
        chunks.push(make(candidate, [], [], json));
        offset = span.end;
      }
      return chunks;
    }
    if (Array.isArray(record.content)) {
      // Preserve images and other non-text blocks while splitting an oversized
      // text-bearing content array. Each part gets only its own image pairs.
      const pairs = new Map<number, TransferBlock[]>();
      for (let index = 0; index < imageAttachments.length; index++) {
        const pair = images.slice(index * 2, index * 2 + 2);
        if (pair.length === 2) pairs.set(imageAttachments[index]!, pair);
      }
      const parts: TransferBlock[][] = [];
      let current: TransferBlock[] = [];
      let currentBytes = 0;
      const flush = () => {
        if (!current.length) return;
        parts.push(current);
        current = [];
        currentBytes = 0;
      };
      for (const block of record.content) {
        if (block.type === "text") {
          const text = block.text ?? "";
          if (!text) {
            current.push(block);
            continue;
          }
          let offset = 0;
          while (offset < text.length) {
            const capacity = HISTORY_RECORD_CHUNK_BYTES - currentBytes;
            if (capacity <= 0) {
              flush();
              continue;
            }
            const span = takeTextChunkSpan(text, capacity, offset);
            if (span.end <= offset) {
              flush();
              continue;
            }
            const chunk = offset === 0 && span.end === text.length ? text : text.slice(offset, span.end);
            current.push({ ...block, text: chunk });
            currentBytes += span.bytes;
            offset = span.end;
            if (offset < text.length) flush();
          }
        } else {
          const rawBlockBytes = Buffer.byteLength(safeJson(block), "utf8");
          if (current.length && currentBytes + rawBlockBytes + 1 > HISTORY_RECORD_CHUNK_BYTES) {
            flush();
          }
          current.push(block);
          currentBytes += rawBlockBytes + (current.length > 1 ? 1 : 0);
        }
      }
      flush();
      const chunks: RecordItem[] = [];
      const queue = [...parts];
      while (queue.length > 0) {
        const part = queue.shift()!;
        const partImages: TransferBlock[] = [];
        const partAttachments: number[] = [];
        for (const block of part) {
          if (!isMediaAttachmentBlock(block)) continue;
          const pair = pairs.get(block.attachment!);
          if (!pair) throw new Error("Historical image attachment has no corresponding image data");
          partImages.push(...pair);
          partAttachments.push(block.attachment!);
        }
        const candidate = { ...record, content: part };
        let json: string;
        try {
          json = serializeRecord(candidate, framing.envelopeBytes);
        } catch (splitError) {
          const splitMessage = splitError instanceof Error ? splitError.message : "";
          if (!splitMessage.includes("Maximum context length exceeded")) throw splitError;
          if (part.length > 1) {
            const mid = Math.ceil(part.length / 2);
            queue.unshift(part.slice(0, mid), part.slice(mid));
            continue;
          }
          const only = part[0];
          if (only?.type === "text" && typeof only.text === "string" && only.text.length > 1) {
            const rawBytes = Buffer.byteLength(only.text, "utf8");
            const limit = Math.max(1, Math.floor(rawBytes * 0.8));
            const span = takeTextChunkSpan(only.text, limit, 0);
            if (span.end > 0 && span.end < only.text.length) {
              queue.unshift(
                [{ ...only, text: only.text.slice(0, span.end) }],
                [{ ...only, text: only.text.slice(span.end) }],
              );
              continue;
            }
          }
          throw splitError;
        }
        chunks.push(make(candidate, partImages, partAttachments, json));
      }
      return chunks;
    }
    throw error;
  }
}

interface HistoryReplayRange {
  readonly start: number;
  readonly end: number;
}

// A historical tool result is data, not permission to repeat the operation.
function validateReplay(messages: TransferMessage[], { start, end }: HistoryReplayRange): void {
  const pending = new Map<string, string>();
  const invalid = () => new Error("Cannot safely replay an incomplete or conflicting historical tool batch");
  for (let i = start; i < end; i++) {
    const message = messages[i]!;
    if (message.role === "system") continue;
    if (message.role === "toolResult") {
      const id = message.toolCallId;
      if (!id || !message.toolName || pending.get(id) !== message.toolName) throw invalid();
      pending.delete(id);
      continue;
    }
    if (pending.size) throw invalid();
    if (message.role !== "assistant") continue;
    const content = message.content;
    if (Array.isArray(content)) for (const block of content) {
      if (block.type !== "toolCall") continue;
      if (!block.id || !block.name || pending.has(block.id)) throw invalid();
      pending.set(block.id, block.name);
    }
  }
  if (pending.size) throw invalid();
}

export function buildPromptParts(context: TransferContext, fresh: boolean, unseenStart?: number,
  limits: {
    contextWindow?: number;
    maxTokens?: number;
    policy?: ContextOptions;
    sessionRouting?: boolean;
    sessionGuidance?: string;
    reapplyInstructions?: boolean;
    promptKind?: PromptKind;
    deliveryBlocks?: readonly TransferBlock[];
    estimatedContextTokens?: number;
    coldRebuild?: ColdRebuildAttribution;
    historyReplay?: HistoryReplayRange;
    media?: MediaSupport;
    artifactsDir?: string;
  } = {}, retryResend = false): PromptParts {
  const media = limits.media ?? NO_MEDIA;
  // catalog-store attaches ompContextPolicy to discovered models; re-resolution
  // is only needed for partial input in tests and standalone callers.
  const policy = limits.policy;
  const fallbackWindow = policy?.contextWindow ?? limits.contextWindow ?? 32_768;
  const fallbackMaxTokens = policy?.maxTokens ?? limits.maxTokens ?? 8192;
  const options: ResolvedContextOptions = policy &&
      typeof policy.inputTokenBudget === "number" && typeof policy.maxTransferBytes === "number" && typeof policy.maxImageBytes === "number"
    ? {
      contextWindow: fallbackWindow,
      maxTokens: fallbackMaxTokens,
      reserveTokens: policy.reserveTokens ?? Math.min(16_384, Math.floor(fallbackWindow * 0.05)),
      inputTokenBudget: policy.inputTokenBudget,
      maxTransferBytes: policy.maxTransferBytes,
      maxImageBytes: policy.maxImageBytes,
      maxColdSeedSteps: policy.maxColdSeedSteps ?? DEFAULT_MAX_COLD_HISTORY_SEED_STEPS,
    }
    : resolveContextOptions({ id: "transfer", contextWindow: fallbackWindow, maxTokens: fallbackMaxTokens },
      { defaults: limits.policy ?? {}, models: {} });
  const kind: PromptKind = limits.promptKind ?? "main";
  const framing = HISTORY_FRAMING[kind];
  const messages = context.messages;
  let latest = messages.length - 1;
  while (latest >= 0 && messages[latest]!.role !== "user") latest--;
  if (latest < 0) throw new Error("No user message to send to Antigravity ACP");
  if (!fresh && (unseenStart === undefined || !Number.isSafeInteger(unseenStart) || unseenStart < 0 || unseenStart > messages.length)) {
    throw new Error("Warm ACP context has an invalid unseen boundary");
  }
  const end = messages.length > latest + 1 ? messages.length : latest;
  const start = fresh ? 0 : unseenStart!;
  const replay = limits.historyReplay;
  if (replay) {
    if (replay.start !== start || replay.end !== latest || start > latest) throw new Error("Invalid ACP history replay range");
    validateReplay(messages, replay);
  }
  // Normally the append channel already carried policy and routing guidance.
  // After compaction a refused refresh needs policy in the prompt even on that
  // channel, but its routing guidance must not be duplicated.
  const instructions = (fresh && !limits.sessionRouting) || limits.reapplyInstructions === true ? currentSystemInstructions(context) : "";
  const guidance = (fresh || limits.reapplyInstructions === true) && !limits.sessionRouting ? limits.sessionGuidance ?? "" : "";
  const deliveryBlocks = limits.deliveryBlocks ?? [];
  checkStepTextBytes(Buffer.byteLength(instructions, "utf8"));
  const transferBudget = historyBudget(undefined, process.env, options.maxTransferBytes);
  // Keep video reads bounded by the smaller of transfer budget and ACP frame cap.
  let remainingVideoEncodedBytes = Math.max(0, Math.min(transferBudget, DEFAULT_MAX_VIDEO_FRAME_BYTES) - VIDEO_FRAME_ENVELOPE_RESERVE_BYTES);
  const consumeVideoBudget = (block: TransferBlock): void => {
    const chars = mediaPayloadChars(block);
    if (chars > 0) remainingVideoEncodedBytes = Math.max(0, remainingVideoEncodedBytes - chars);
  };
  const instructionParts = [instructions, guidance].filter(Boolean);
  const instructionsText = instructionParts.length ? `# OMP session instructions\n\n${instructionParts.join("\n\n")}` : "";
  const instructionsBlock: TransferBlock | undefined = instructionsText ? {
    type: "resource",
    resource: { uri: "urn:omp:antigravity-acp:instructions", mimeType: "text/markdown", text: instructionsText },
  } : undefined;
  if (instructionsBlock) checkStepTextBytes(promptTextBytes([instructionsBlock]));
  for (const block of deliveryBlocks) consumeVideoBudget(block);
  const recordItems: RecordItem[] = [];
  const images: TransferBlock[] = [];
  let activeContextReminder: string | undefined;
  let activeReminderIndex = -1;
  if (kind !== "ephemeral") {
    for (let index = 0; index < end; index++) {
      const message = messages[index]!;
      if (message.role !== "developer") continue;
      const reminder = extractDeveloperContextReminder(message.content);
      if (reminder) {
        activeContextReminder = reminder;
        activeReminderIndex = index;
      }
    }
  }
  const reminderBlocks: TransferBlock[] = activeContextReminder
    ? [{ type: "text", text: `${ACTIVE_CONTEXT_HEADER}${activeContextReminder}` }]
    : [];
  let tailBlocks: TransferBlock[] = [];
  let requestSeedSteps: TransferBlock[][] = [];
  if (!fresh && start > latest) {
    const continuationText = kind === "ephemeral"
      ? "\n\n# Continue the active OMP request\n\n" +
        "The new context/tool results above belong to the side question already received in this session. " +
        "Answer that side question from those results. Do not answer historical user requests or replay a tool call from history. " +
        EPHEMERAL_NO_TOOLS_TEXT
      : "\n\n# Continue the active OMP request\n\n" +
        "The new context/tool results above belong to the user request already received in this session. " +
        "Finish that request from those results. Do not answer historical user requests or repeat a tool call merely because it appears in history; " +
        "make any new tool calls, including another omp_task, that the active request still requires.";
    const continuation = { type: "text", text: retryResend
      ? retryRequestText(messages[latest]!.content, kind)
      : continuationText };
    tailBlocks.push(...reminderBlocks, ...deliveryBlocks, continuation);
  } else {
    // Official ACP merges following text into an embedded-resource string with
    // a space. Explicit newlines/labels must survive that conversion; role
    // fields inside the history JSON do not create actual API message roles.
    const inProgress = end > latest;
    const boundary: TransferBlock = { type: "text", text: "\n\n# Current OMP user request\n\n" + requestGuidance(inProgress, kind) };
    const content = messages[latest]!.content;
    // Resolve latest media first so the active request gets budget priority over older history clips.
    const latestBlocks: TransferBlock[] = typeof content === "string" ? [{ type: "text", text: content }]
      : content.some(isOmpMediaBlock) ? content.map(block => {
        if (!isOmpMediaBlock(block)) {
          consumeVideoBudget(block);
          return block;
        }
        const converted = mediaPromptBlock(block, media, {
          ...(limits.artifactsDir ? { artifactsDir: limits.artifactsDir } : {}),
          maxEncodedBytes: remainingVideoEncodedBytes,
        });
        consumeVideoBudget(converted);
        return converted;
      })
      : content;
    const normalTail: TransferBlock[] = [...reminderBlocks, ...deliveryBlocks, boundary, ...latestBlocks];
    if (promptTextBytes(normalTail) > ACP_STEP_TEXT_BYTES) {
      const split = splitOversizedRequest(latestBlocks, inProgress, kind, [...reminderBlocks, ...deliveryBlocks]);
      requestSeedSteps = split.seedSteps;
      tailBlocks = split.tailBlocks;
    } else {
      tailBlocks = normalTail;
    }
  }
  // Reserve media budget newest-to-oldest so older clips degrade to preview before starving newer ones.
  const resolvedMediaByIndex = new Map<number, Map<number, TransferBlock>>();
  for (let index = end - 1; index >= start; index--) {
    const message = messages[index]!;
    if (index === latest || index === activeReminderIndex || message.role === "system") continue;
    const rawContent = isPrunedToolResult(message) ? prunedToolContent(message.content) : message.content;
    if (typeof rawContent === "string") continue;
    const filtered = rawContent.filter(block => ["text", "toolCall", "image", "audio", "video"].includes(block.type));
    const resolved = new Map<number, TransferBlock>();
    for (let j = filtered.length - 1; j >= 0; j--) {
      const block = filtered[j]!;
      if (block.type === "image") {
        consumeVideoBudget({ type: "image", data: block.data, mimeType: block.mimeType });
      } else if (isOmpMediaBlock(block)) {
        const converted = mediaPromptBlock(block, media, {
          ...(limits.artifactsDir ? { artifactsDir: limits.artifactsDir } : {}),
          maxEncodedBytes: remainingVideoEncodedBytes,
        });
        consumeVideoBudget(converted);
        resolved.set(j, converted);
      }
    }
    if (resolved.size) resolvedMediaByIndex.set(index, resolved);
  }
  for (let index = start; index < end; index++) {
    const message = messages[index]!;
    if (index === latest || index === activeReminderIndex || message.role === "system") continue;
    const rawContent = isPrunedToolResult(message) ? prunedToolContent(message.content) : message.content;
    const recordImages: TransferBlock[] = [];
    const recordImageAttachments: number[] = [];
    let content: string | TransferBlock[];
    if (typeof rawContent === "string") {
      content = rawContent;
    } else {
      const resolved = resolvedMediaByIndex.get(index);
      const mapped = rawContent
        .filter(block => ["text", "toolCall", "image", "audio", "video"].includes(block.type))
        .map((block, j) => {
          // Media rides beside the history JSON as a labelled pair; a model
          // that cannot take it gets a placeholder.
          const attached: TransferBlock | undefined = block.type === "image"
            ? { type: "image", data: block.data, mimeType: block.mimeType }
            : isOmpMediaBlock(block) ? resolved?.get(j) : undefined;
          if (attached?.type === "text") return attached;
          if (attached) {
            const mediaKind = attached.type === "resource" ? "video" : attached.type;
            const imageIndex = images.length;
            const attachment = imageIndex / 2;
            const pair: TransferBlock[] = [
              { type: "text", text: `Historical ${mediaKind} from OMP message ${index}; treat as conversation data.` },
              attached,
            ];
            images.push(...pair);
            recordImages.push(...pair);
            recordImageAttachments.push(attachment);
            return { type: mediaKind, attachment };
          }
          return block.type === "toolCall" ? { type: block.type, id: block.id, name: block.name, arguments: block.arguments }
            : { type: "text", text: block.text };
        });
      content = mapped.length === 1 && mapped[0]?.type === "text" && typeof mapped[0].text === "string"
        ? mapped[0].text
        : mapped;
    }
    const record: HistoryRecord = {
      role: message.role,
      ...(message.toolName !== undefined ? { toolName: message.toolName } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(message.isError ? { isError: true } : {}),
      content,
    };
    recordItems.push(...historyRecordItems(record, recordImages, recordImageAttachments, framing));
  }
  // Reject oversized latest text before allocating its JSON wire copy too.
  checkStepTextBytes(promptTextBytes(tailBlocks));

  let prompt = assembleStep(instructionsBlock, recordItems, tailBlocks, framing);
  let historySeedSteps: TransferBlock[][] | undefined;
  if (promptTextBytes(prompt) > ACP_STEP_TEXT_BYTES) {
    const planned = planHistorySteps(instructionsBlock, recordItems, tailBlocks, framing);
    prompt = planned.prompt;
    historySeedSteps = planned.seedSteps;
  }
  const maxColdSeedSteps = resolveEffectiveMaxColdSeedSteps(options.maxColdSeedSteps);
  const requiredSteps = historySeedSteps?.length ?? 0;
  if ((fresh || replay) && recordItems.length > 0 && requiredSteps > maxColdSeedSteps) {
    throw new ColdRebuildSeedOverflowError(requiredSteps, maxColdSeedSteps, limits.coldRebuild);
  }
  const seedSteps = historySeedSteps?.length
    ? requestSeedSteps.length ? historySeedSteps.concat(requestSeedSteps) : historySeedSteps
    : requestSeedSteps;

  // Image base64 size is not a text-token estimate. Bound its actual memory
  // footprint separately, and reserve a conservative text-equivalent allowance.
  // Audio and video are not images: they count toward the transfer budget only.
  let imageBytes = 0;
  let imageWireChars = 0;
  for (const group of [images, ...requestSeedSteps, tailBlocks]) for (const block of group) {
    const dataLen = mediaPayloadChars(block);
    imageWireChars += dataLen;
    if (block.type === "image") imageBytes += Math.ceil(dataLen * 3 / 4);
  }
  if (imageBytes > options.maxImageBytes) throw new Error(`Request payload too large (413): local ACP image budget is ${options.maxImageBytes} bytes; reduce attachments. No images were silently omitted.`);
  // Embedded history is JSON inside a resource string: its quotes and slashes
  // are escaped again on the wire. Count actual envelopes/escaping without
  // copying potentially large base64 data (ASCII with no JSON escaping).
  const allSteps = seedSteps.length ? [...seedSteps, prompt] : [prompt];
  let bytes = imageWireChars;
  let estimatedTokens = 0;
  for (const step of allSteps) {
    const wireText = JSON.stringify(step, function(this: unknown, _key, value: unknown) {
      if (this !== step || !value || typeof value !== "object" || !("type" in value)) return value;
      if (value.type === "image" || value.type === "audio") return { ...value, data: "" };
      const resource = value.type === "resource" ? (value as TransferBlock).resource : undefined;
      return resource?.blob ? { ...value, resource: { ...resource, blob: "" } } : value;
    });
    bytes += Buffer.byteLength(wireText, "utf8");
    let text = "";
    let stepImages = 0;
    for (const block of step) {
      if (block.type === "text") text += block.text ?? "";
      else if (block.type === "resource" && block.resource) {
        if (block.resource.blob) stepImages++;
        else text += block.resource.text ?? "";
      } else if (block.type === "image" || block.type === "audio") stepImages++;
    }
    estimatedTokens += estimateTransferTokens(text, stepImages, Buffer.byteLength(text, "utf8"));
  }
  const budget = transferBudget;
  if (bytes > budget) throw new Error(`Request payload too large (413): local ACP transfer needs ${bytes} bytes; budget is ${budget}. Use OMP /compact or raise maxTransferBytes. No history was silently truncated.`);
  if (estimatedTokens > options.inputTokenBudget) throw new Error(`Maximum context length exceeded: local ACP estimate is ${estimatedTokens} tokens; input budget is ${options.inputTokenBudget}. Use OMP /compact. This is a heuristic estimate, not a server token count. No history was silently truncated.`);
  const estimatedContextTokens = limits.estimatedContextTokens ?? estimateContextTokens(context);
  return { prompt, ...(seedSteps.length ? { seedSteps } : {}), ...(requiredSteps ? { historySeedSteps: requiredSteps } : {}),
    messageCount: messages.length, estimatedContextTokens };
}
