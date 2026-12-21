// agy streams transport retries, its output-cap continuation notice and its
// own ⚠ diagnostics as ordinary assistant text. They are agy's, not the
// model's, so they are only recognised as standalone complete lines at line
// boundaries and kept out of OMP's transcript without dropping a chunk that
// only looks like a prefix. The same words inside prose or a fenced code
// block are model text and pass through untouched. Terminal notices and
// RESOURCE_EXHAUSTED refusals are failure evidence without a log, so their
// text is captured for the connection to read once the stream ends
// (taxonomy adapted from a community Antigravity bridge plugin, MIT, issue #49).
const AGENT_RETRY_NOTICE = /^\s*⚠\s*API error \(attempt \d+\)/i;
const OUTPUT_LIMIT_HEAD = "your previous response was cut off because it exceeded the output token limit";
const OUTPUT_LIMIT_TAIL = "please continue from where you left off, keeping your response shorter";

// agy's own ⚠ diagnostics arrive as plain assistant lines. The terminal
// notices mean the turn failed; the others describe internal retries, and a
// RESOURCE_EXHAUSTED banner is agy 1.5.9's refusal as an attempt-1 error.
const ERROR_LINE = "⚠ Agent execution terminated due to error.";
const NETWORK_LINE = "⚠ There was a network issue connecting to the server, please try again.";
const CREDITS_LINE = "⚠ Your AI credits balance is too low to continue.";
const INVALID_LINE = "⚠ Model produced invalid output.";
const INTERRUPT_LINE = "⚠ The stream was interrupted. Please continue the task you were working on.";
const API_HEAD = "⚠ API error (attempt ";
const EXHAUSTED_HEAD = "⚠ RESOURCE_EXHAUSTED (code ";
const API_FULL = /^⚠ API error \(attempt \d+\): /;
const EXHAUSTED_FULL = /^⚠ RESOURCE_EXHAUSTED \(code \d+\): /;
// agy 1.5.27+ streams the specific terminal failure as `\n⚠ <error>\n` instead
// of only the generic "Agent execution terminated due to error." banner.
const GRPC_TERMINAL_STATUSES = [
  "NOT_FOUND",
  "UNAVAILABLE",
  "INTERNAL",
  "DEADLINE_EXCEEDED",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "ABORTED",
  "CANCELLED",
  "DATA_LOSS",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "ALREADY_EXISTS",
  "UNKNOWN",
] as const;
const GRPC_TERMINAL_HEADS = GRPC_TERMINAL_STATUSES.map(status => `⚠ ${status} (code `);
const GRPC_TERMINAL_FULL = new RegExp(`^⚠ (?:${GRPC_TERMINAL_STATUSES.join("|")}) \\(code \\d+\\): `);
const TERMINAL_PREFIXES = [
  "⚠ agent executor error: ",
  "⚠ failed to construct executor: ",
  "⚠ generating and executing: ",
  "⚠ transport error (",
  "⚠ inference connection failed (",
  "⚠ inference connection failed:",
  "⚠ permanent client error: ",
  "⚠ unknown model key ",
  "⚠ Individual quota reached.",
  "⚠ You have exhausted your capacity on this model.",
  "⚠ You have reached your current quota",
  "⚠ No capacity available for model ",
  "⚠ You are not logged into Antigravity.",
] as const;
const AUTH_REQUIRED_HEAD = "⚠ Authentication required";
const AUTH_REQUIRED_FULL = /^⚠ Authentication required(?:[.:!]|$)/;
const HTTP_CLIENT_ERROR_FULL = /^⚠ (?:Post|Get) "https?:\/\/[^"]+": /;
// The digits and closing punctuation that can still grow into a full head.
const API_PARTIAL = /^\d*(?:\)(?::(?: )?)?)?$/;
// A short backtick or tilde run may still grow into a fence opener.
const PARTIAL_FENCE = /^ {0,3}(?:`{1,2}|~{1,2})$/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`+|~+)\s*$/;

interface Fence {
  readonly char: "`" | "~";
  readonly length: number;
}

function openingFence(line: string): Fence | undefined {
  const match = FENCE_LINE.exec(line);
  if (!match) return undefined;
  const run = match[1]!;
  // CommonMark forbids a backtick in a backtick fence's info string.
  if (run[0] === "`" && match[2]!.includes("`")) return undefined;
  return { char: run[0] as "`" | "~", length: run.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const match = FENCE_CLOSE.exec(line);
  return match?.[1]?.[0] === fence.char && match[1].length >= fence.length;
}
const DETAIL_LIMIT = 2000;

export type NoticeVerdict = "drop" | "hold" | "emit";

function noticeText(raw: string): string {
  return raw.replace(/⚠/g, " ").replace(/\bError:/gi, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

export function classifyOutputLimitNotice(raw: string): NoticeVerdict {
  const text = noticeText(raw);
  if (text.length === 0) return "emit";
  const stripped = text.replace(/\s*retries remaining:\s*\d*\s*$/i, "").trim();
  const retry = text.slice(stripped.length).trim();
  if (retry.length > 0 && !/^retries remaining:\s*\d+$/i.test(retry)) return "emit";
  if (stripped.length === 0) return /^retries remaining:\s*\d+$/i.test(text) ? "drop" : "emit";
  const full = `${OUTPUT_LIMIT_HEAD} ${OUTPUT_LIMIT_TAIL}`;
  if (stripped === full || stripped === OUTPUT_LIMIT_HEAD || stripped === OUTPUT_LIMIT_TAIL) return "drop";
  if (full.startsWith(stripped) && stripped.startsWith("your previous")) return "hold";
  if (OUTPUT_LIMIT_TAIL.startsWith(stripped) && stripped.startsWith("please continue from where you left off")) return "hold";
  if ("retries remaining:".startsWith(text) && text.startsWith("retries")) return "hold";
  return "emit";
}

// Fixed literal terminal banners carry no user/transcript text and can always
// be quoted verbatim in diagnostics (even for hidden history seed steps).
export function isFixedTerminalNotice(detail: string | undefined): boolean {
  if (!detail) return false;
  const trimmed = detail.trimEnd();
  return trimmed === ERROR_LINE || trimmed === NETWORK_LINE || trimmed === CREDITS_LINE || trimmed === INVALID_LINE;
}

// A 429 RESOURCE_EXHAUSTED detail is a quota refusal, not a retry.
export function isRefused429(detail: string | undefined): boolean {
  const text = String(detail ?? "");
  return /code 429\b/i.test(text)
    && /(?:resource has been exhausted|individual quota reached|quota reached|quota exceeded|usage limit reached|exhausted your capacity)/i.test(text);
}
// Failure evidence the connection reads once the stream has ended: the first
// terminal banner, the latest API detail and the first 429 refusal detail.
export interface AgentNoticeCapture {
  readonly terminal: string | undefined;
  readonly apiDetail: string | undefined;
  readonly refusedDetail: string | undefined;
}

type NoticeKind = "terminal" | "notice" | "api" | "limit";
type LineKind = "emit" | "hold" | "fence" | NoticeKind;

interface LineState {
  // Trailing line that may still grow into a notice.
  pending: string;
  pendingMessageId?: string;
  emittedMessageId?: string;
  // The open line already reached the transcript as model text.
  midLine: boolean;
  // Whether any model text has already been emitted on this turn.
  emitted: boolean;
  // Open fenced code block; nested/mismatched fence-like lines are content.
  fence: Fence | undefined;
}

interface SessionCapture {
  terminal?: string;
  apiDetail?: string;
  refusedDetail?: string;
}

// An incomplete line only counts as a notice candidate while it can still
// grow into one, allowing for trailing spaces before the line ends.
function couldBecome(line: string, notice: string): boolean {
  return notice.startsWith(line) || (line.trimEnd() === notice && line.length <= notice.length + 16);
}

function isTerminalDetailBanner(line: string): boolean {
  return GRPC_TERMINAL_FULL.test(line)
    || TERMINAL_PREFIXES.some(prefix => line.startsWith(prefix))
    || AUTH_REQUIRED_FULL.test(line)
    || HTTP_CLIENT_ERROR_FULL.test(line);
}

function couldBecomeHttpClientError(line: string): boolean {
  if (line.length > 256) return false;
  if ("⚠ Post \"https://".startsWith(line) || "⚠ Post \"http://".startsWith(line)
    || "⚠ Get \"https://".startsWith(line) || "⚠ Get \"http://".startsWith(line)) return true;
  return /^⚠ (?:Post|Get) "https?:\/\/[^"]*(?:"(?::(?: )?)?)?$/.test(line);
}

function couldBecomeTerminalDetailBanner(line: string): boolean {
  if (isTerminalDetailBanner(line)) return true;
  if (TERMINAL_PREFIXES.some(prefix => prefix.startsWith(line))) return true;
  if (AUTH_REQUIRED_HEAD.startsWith(line)) return true;
  if (couldBecomeHttpClientError(line)) return true;
  return GRPC_TERMINAL_HEADS.some(head =>
    head.startsWith(line)
    || (line.startsWith(head) && line.length <= head.length + 16 && API_PARTIAL.test(line.slice(head.length))),
  );
}

// ACP notifications from several sessions share one connection callback, so
// the line state is keyed by session and never leaks across streams.
export class AgentNoticeFilter {
  private readonly lines = new Map<string, LineState>();
  private readonly limitNotices = new Set<string>();
  private readonly captures = new Map<string, SessionCapture>();
  dropped = 0;
  retryNotices = 0;

  accept(sessionId: string, text: string, messageId?: string): string | undefined {
    const state = this.lineState(sessionId);
    const pendingLength = state.pending.length;
    const pendingMessageId = state.pendingMessageId;
    let rest = state.pending + text;
    const length = rest.length;
    state.pending = "";
    state.pendingMessageId = undefined;
    state.emittedMessageId = undefined;
    let out = "";
    let pendingLead = "";
    let consumed = false;
    while (rest.length > 0) {
      if (state.midLine) {
        // The open line was already emitted as model text, so nothing in it
        // can start a standalone notice; only its end begins a new line.
        const end = rest.indexOf("\n");
        if (end < 0) {
          out += rest;
          state.emitted = true;
          state.emittedMessageId = length > pendingLength ? messageId : pendingMessageId;
          break;
        }
        out += rest.slice(0, end);
        if (end > 0) {
          state.emitted = true;
          state.emittedMessageId = length - rest.length + end > pendingLength ? messageId : pendingMessageId;
        }
        rest = rest.slice(end);
        state.midLine = false;
        continue;
      }
      const lead = rest[0] === "\n" ? "\n" : "";
      const body = rest.slice(lead.length);
      if (body.length === 0) {
        out += pendingLead + lead;
        pendingLead = "";
        if (lead.length > 0) state.emitted = true;
        break;
      }
      const end = body.indexOf("\n");
      const line = end < 0 ? body : body.slice(0, end);
      // A line can combine held and incoming text. Attribute its final
      // content character, not a newline copied while formatting a notice.
      const lineMessageId = length - body.length + line.length > pendingLength ? messageId : pendingMessageId;
      const kind = this.classify(state, line, end >= 0);
      if (kind === "hold") {
        state.pending = pendingLead && !lead ? pendingLead + rest : rest;
        state.pendingMessageId = lineMessageId;
        consumed = true;
        break;
      }
      if (kind === "emit" || kind === "fence") {
        if (kind === "fence") {
          if (state.fence) state.fence = undefined;
          else state.fence = openingFence(line);
        }
        out += pendingLead + lead + line;
        pendingLead = "";
        state.emitted = true;
        if (line.length > 0) state.emittedMessageId = lineMessageId;
        if (end < 0) {
          state.midLine = true;
          break;
        }
        rest = body.slice(end);
        continue;
      }
      // A notice line is dropped together with its terminating newline; the
      // newline before it stays when surrounding model text precedes or follows
      // it, while standalone turn-start `\n⚠ ...\n` banners stay silent.
      consumed = true;
      this.recordNotice(sessionId, line, kind);
      if (state.emitted || out.length > 0) out += lead;
      else if (lead.length > 0 && pendingLead.length === 0) pendingLead = lead;
      if (end < 0) break;
      rest = body.slice(end + 1);
    }
    if (out.length > 0) return out;
    return consumed ? undefined : "";
  }

  // Releases held text at the end of a model step. A held line that finished
  // as a notice is counted and discarded; anything else is model text.
  flush(sessionId: string): string | undefined {
    const state = this.lines.get(sessionId);
    if (state === undefined) return undefined;
    state.emittedMessageId = undefined;
    const held = state.pending;
    if (held === "") return undefined;
    if (this.capturePendingNotice(sessionId, state)) return undefined;
    state.emittedMessageId = state.pendingMessageId;
    state.pending = "";
    state.pendingMessageId = undefined;
    state.emitted = true;
    return held;
  }

  emittedMessageId(sessionId: string): string | undefined {
    return this.lines.get(sessionId)?.emittedMessageId;
  }

  // Failure evidence may be needed before prompt settlement. Leave any
  // held model text for the next chunk or the ordinary terminal flush.
  captureHeldNotice(sessionId: string): void {
    const state = this.lines.get(sessionId);
    if (state !== undefined) this.capturePendingNotice(sessionId, state);
  }

  private capturePendingNotice(sessionId: string, state: LineState): boolean {
    const { pending } = state;
    if (pending === "") return false;
    const line = pending[0] === "\n" ? pending.slice(1) : pending;
    const kind = this.classify(state, line, true);
    if (kind === "emit" || kind === "fence" || kind === "hold") return false;
    state.pending = "";
    state.pendingMessageId = undefined;
    this.recordNotice(sessionId, line, kind);
    return true;
  }

  private recordNotice(sessionId: string, line: string, kind: NoticeKind): void {
    this.dropped++;
    if (kind === "terminal") this.recordTerminal(sessionId, line);
    else if (kind === "limit") this.limitNotices.add(sessionId);
    else if (kind === "notice") this.retryNotices++;
    else {
      const refused = this.recordApiDetail(sessionId, line);
      if (!refused && !EXHAUSTED_FULL.test(line)) this.retryNotices++;
    }
  }

  consumeOutputLimitNotice(sessionId: string): boolean {
    return this.limitNotices.delete(sessionId);
  }

  terminalNotice(sessionId: string): string | undefined {
    return this.captures.get(sessionId)?.terminal;
  }

  captured(sessionId: string): AgentNoticeCapture {
    const capture = this.captures.get(sessionId);
    return { terminal: capture?.terminal, apiDetail: capture?.apiDetail, refusedDetail: capture?.refusedDetail };
  }

  // Captures outlive forget(): a turn's banner is often only settled by the
  // final flush, after the per-turn forget has already run, so the finished
  // turn stays inspectable until the failure is reported.
  consumeCaptured(sessionId: string): AgentNoticeCapture {
    const record = this.captured(sessionId);
    this.captures.delete(sessionId);
    return record;
  }

  forget(sessionId: string): void {
    this.lines.delete(sessionId);
    this.limitNotices.delete(sessionId);
  }

  clear(): void {
    this.lines.clear();
    this.limitNotices.clear();
    this.captures.clear();
  }

  private lineState(sessionId: string): LineState {
    let state = this.lines.get(sessionId);
    if (state === undefined) {
      state = { pending: "", midLine: false, emitted: false, fence: undefined };
      this.lines.set(sessionId, state);
    }
    return state;
  }

  private sessionCapture(sessionId: string): SessionCapture {
    let capture = this.captures.get(sessionId);
    if (capture === undefined) {
      capture = {};
      this.captures.set(sessionId, capture);
    }
    return capture;
  }

  private recordTerminal(sessionId: string, line: string): void {
    const capture = this.sessionCapture(sessionId);
    if (capture.terminal === undefined) capture.terminal = line.trimEnd().slice(0, DETAIL_LIMIT);
  }

  private recordApiDetail(sessionId: string, line: string): boolean {
    const capture = this.sessionCapture(sessionId);
    const detail = line.slice(0, DETAIL_LIMIT);
    capture.apiDetail = detail;
    const refused = isRefused429(line);
    if (capture.refusedDetail === undefined && refused) capture.refusedDetail = detail;
    return refused;
  }

  private classify(state: LineState, line: string, complete: boolean): LineKind {
    // Only the matching closing delimiter ends a fence. Nested or mismatched
    // fence-like lines are model content, not new delimiters.
    if (state.fence) return closesFence(line, state.fence) ? "fence" : "emit";
    if (openingFence(line)) return "fence";
    if (complete && line.trimEnd() === ERROR_LINE) return "terminal";
    if (!complete && couldBecome(line, ERROR_LINE)) return "hold";
    if (complete && (line.trimEnd() === NETWORK_LINE || line.trimEnd() === CREDITS_LINE)) return "terminal";
    if (!complete && (couldBecome(line, NETWORK_LINE) || couldBecome(line, CREDITS_LINE))) return "hold";
    if (line.startsWith("⚠")) {
      // An invalid-output banner means the turn produced nothing usable, so it
      // is terminal evidence; a stream interruption invites a continuation.
      if (complete && line.trimEnd() === INVALID_LINE) return "terminal";
      if (complete && line.trimEnd() === INTERRUPT_LINE) return "notice";
      if (complete && (API_FULL.test(line) || EXHAUSTED_FULL.test(line) || AGENT_RETRY_NOTICE.test(line))) return "api";
      if (complete && isTerminalDetailBanner(line)) return "terminal";
      if (!complete && (API_FULL.test(line) || EXHAUSTED_FULL.test(line) || AGENT_RETRY_NOTICE.test(line))) return "hold";
      if (!complete) {
        if (couldBecome(line, INTERRUPT_LINE) || couldBecome(line, INVALID_LINE)) return "hold";
        if (API_HEAD.startsWith(line) || EXHAUSTED_HEAD.startsWith(line)) return "hold";
        if (line.startsWith(API_HEAD) && line.length <= API_HEAD.length + 16 && API_PARTIAL.test(line.slice(API_HEAD.length))) return "hold";
        if (line.startsWith(EXHAUSTED_HEAD) && line.length <= EXHAUSTED_HEAD.length + 16 && API_PARTIAL.test(line.slice(EXHAUSTED_HEAD.length))) return "hold";
        if (couldBecomeTerminalDetailBanner(line)) return "hold";
      }
    } else if (!complete && PARTIAL_FENCE.test(line)) {
      return "hold";
    }
    const verdict = classifyOutputLimitNotice(line);
    if (verdict === "drop") return "limit";
    if (verdict === "hold" && !complete) return "hold";
    return "emit";
  }
}
