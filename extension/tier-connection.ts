// OMP-facing seam over the owned ACP connection.
// OMP effort -> advertised legacy ID -> official model/thought selectors.
import { AcpForkSetupError, AntigravityAcpConnection, classifyRecoveryFailure, type AntigravityConnectionHandlers, type SessionMeta, type TargetedForkInput, type TargetedForkMeta } from "./runtime/acp/connection.ts";
import { resolveAntigravityAcpDirectory } from "./runtime/acp/antigravity.ts";
import type { AcpNewSessionResponse, SessionState } from "./runtime/acp/session-state.ts";
import type { OmpModelPromptEvidence, OmpRoutedConnection } from "./runtime/runtime.ts";
import { choices, resolveSelection, selector } from "./selectors.ts";
import { isCanonicalForkMessageId, normalizeInitializeResponse, sessionRoutingRequest, type NativeToolMode, type SessionRpcRequest, type SessionRoutingKind } from "./tool-routing.ts";
import { showAcpUpdate } from "./activity-presentation.ts";
import { alignContextTokens, applyCompactionChunk, applyCompactionUpdate, isTerminalCompaction, type AcpCompactionNotice, type AcpCompactionRecord } from "./acp-compaction.ts";
import { AgentNoticeFilter, type AgentNoticeCapture } from "./agent-notices.ts";
import { parseSessionUsage, usageDelta, type SessionUsage } from "./usage-accounting.ts";
import { conversationDbPath, peekMaxModelStepIdx, readModelStepsAfter, type StepUsageBatch } from "./usage-db.ts";
import { DEFAULT_USAGE_MODE } from "./context-settings.ts";
import type { SessionCleanup } from "./session-cleanup.ts";
import type { Diagnostics } from "./diagnostics.ts";
import { deferredAbortSignal, isSteerAbort, steerMode as resolveSteerMode, steerTimings as resolveSteerTimings, type SteerMode, type SteerTimings } from "./turn-cancellation.ts";
import { PermissionIdentityRegistry } from "./permission-identity.ts";
import type { AvailableCommand, InitializeResponse, McpServer, PromptResponse } from "@agentclientprotocol/sdk/unstable";

const CONTINUATION_PROMPT = "Continue exactly where your previous output stopped. Do not repeat any earlier text.";
function continuationLimit(): number {
  const raw = process.env.OMP_ACP_MAX_CONTINUATIONS;
  if (raw === undefined || raw.trim() === "") return 3;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 10) throw new Error("OMP_ACP_MAX_CONTINUATIONS must be an integer between 0 and 10");
  return value;
}

// Updates that would extend the retained turn output stay frozen while a
// turn the server cannot cancel drains towards its natural end.
const STEER_FROZEN_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

// The ACP server commits a completed model step to the session store while
// the prompt response is already on the wire, so the first read can race a
// short WAL flush. The retries are bounded and stay inline with the turn.
const USAGE_DB_RETRY_DELAYS_MS = [15, 35] as const;

export type UsageRetryScheduler = (delayMs: number, signal?: AbortSignal) => Promise<void>;

const defaultUsageRetry: UsageRetryScheduler = (delayMs, signal) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    resolve();
    return promise;
  }
  const settle = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", settle);
    resolve();
  };
  const timer = setTimeout(settle, delayMs);
  signal?.addEventListener("abort", settle, { once: true });
  return promise;
};

// ACP response usage counts cache reads inside `inputTokens` (the provider
// projection subtracts them again), while the session store keeps uncached
// input. Adding the cached read back keeps one prompt from being billed
// twice; output, thought, cache-write and total keep the native contract.
export function usageFromStepBatch(batch: StepUsageBatch): NonNullable<PromptResponse["usage"]> {
  return {
    inputTokens: batch.usage.inputTokens + batch.usage.cachedReadTokens,
    outputTokens: batch.usage.outputTokens,
    thoughtTokens: batch.usage.thoughtTokens,
    cachedReadTokens: batch.usage.cachedReadTokens,
    cachedWriteTokens: batch.usage.cachedWriteTokens,
    totalTokens: batch.usage.totalTokens,
  };
}

// ACP reports usage per prompt turn. An automatic continuation is another
// prompt, so its counters must be added instead of replacing the first part.
export function mergeContinuationResponse(first: PromptResponse, next: PromptResponse): PromptResponse {
  const a = first.usage, b = next.usage;
  if (!a) return next;
  if (!b) return { ...next, usage: a };
  const sum = (left: number | null | undefined, right: number | null | undefined) =>
    left === undefined || left === null ? right ?? undefined : (left ?? 0) + (right ?? 0);
  const thoughtTokens = sum(a.thoughtTokens, b.thoughtTokens);
  const cachedReadTokens = sum(a.cachedReadTokens, b.cachedReadTokens);
  const cachedWriteTokens = sum(a.cachedWriteTokens, b.cachedWriteTokens);
  return {
    ...next,
    usage: {
      inputTokens: a.inputTokens + b.inputTokens,
      outputTokens: a.outputTokens + b.outputTokens,
      totalTokens: a.totalTokens + b.totalTokens,
      ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
      ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
      ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    },
  };
}

type UpdateHandler = NonNullable<NonNullable<ConstructorParameters<typeof AntigravityAcpConnection>[0]["handlers"]>["onUpdate"]>;

interface StepUsageState {
  dbPath: string;
  cursor: number;
  reported: boolean;
}

export class TierConnection extends AntigravityAcpConnection implements OmpRoutedConnection {
  confirmedThinking: { model: string; effort: string } | undefined;
  debugToolUpdates: boolean;
  activePrompts = 0;
  usageQueryCount = 0;
  usageQueryMs = 0;
  usageMode: "auto" | "off" = "auto";
  readonly contextUsage = new Map<string, { used: number; size: number; rev: number; promptStartRev: number }>();
  readonly compactions = new Map<string, Map<string, AcpCompactionRecord>>();
  readonly usageStatus = new Map<string, { source: string; cache: string; error?: string }>();
  // Session SQLite stores live under the ACP app-data directory; injected in
  // tests so accounting never probes a real user tree.
  private readonly acpDirectory: string;
  private readonly usageRetry: UsageRetryScheduler;
  private readonly ompContextWindows = new Map<string, number>();
  private readonly usageBaselines = new Map<string, SessionUsage>();
  private readonly usageCaptures = new Map<string, { text: string }>();
  private readonly modelCaptures = new Map<string, OmpModelPromptEvidence>();
  private readonly usageReads = new Map<string, Promise<SessionUsage | undefined>>();
  private readonly stepUsageStates = new Map<string, StepUsageState>();
  private cleanup?: SessionCleanup;
  private diagnostics?: Diagnostics;
  private readonly firstOutput = new Map<string, number>();
  private readonly noticeFilter = new AgentNoticeFilter();
  private readonly pendingOwned = new Set<string>();
  private ownershipRetry?: Promise<void>;
  private cleanupLeases = new Map<string, string>();
  // A local shared-transport exit says nothing about whether agy unloaded S1.
  private readonly sharedUpstreamLeases = new Map<string, string>();
  toolRouting: { nativeTools: NativeToolMode; channel: "pending" | "system-append" | "legacy-prompt" } | undefined;
  private ompDeferSystemPromptToResume = false;
  private ompSystemInstructions = "";
  private ompSessionKind: SessionRoutingKind = "main";
  private ompProjectedToolNames: readonly string[] = [];
  private readonly steerMode: SteerMode;
  private readonly steerTimings: SteerTimings;
  private readonly maxContinuations: number;
  private readonly steerMuted = new Set<string>();
  private readonly steerActivity = new Map<string, Set<() => void>>();
  private readonly permissionIdentity = new PermissionIdentityRegistry();
  private readonly permissionTurns = new Map<string, number>();
  private ompHandlers: AntigravityConnectionHandlers = {};
  private noticeHandler: UpdateHandler | undefined;
  private readonly noticeClosed = new Set<string>();

  constructor(options: ConstructorParameters<typeof AntigravityAcpConnection>[0] & { ompNativeTools?: NativeToolMode; ompDebugToolUpdates?: boolean; ompUsageMode?: "auto" | "off"; ompSteerMode?: SteerMode; ompSteerTimings?: SteerTimings; ompCleanup?: SessionCleanup; ompDiagnostics?: Diagnostics; ompPurpose?: "quota"; ompAcpDirectory?: string; ompUsageRetry?: UsageRetryScheduler }) {
    // super starts the transport. Reject invalid configuration before there
    // is a child process that the caller has not yet received.
    const maxContinuations = continuationLimit();
    const steerMode = options.ompSteerMode ?? resolveSteerMode();
    const steerTimings = options.ompSteerTimings ?? resolveSteerTimings();
    const acpDirectory = options.ompAcpDirectory ?? options.ompCleanup?.acpDir ?? resolveAntigravityAcpDirectory();
    super(options);
    this.cleanup = options.ompCleanup;
    this.diagnostics = options.ompDiagnostics;
    this.acpDirectory = acpDirectory;
    this.usageRetry = options.ompUsageRetry ?? defaultUsageRetry;
    this.cleanup?.start();
    void this.process.exited.then(() => this.releaseCleanupLeases()).catch(() => {});
    const stopUsageWaiters = () => {
      for (const id of this.usageCommandWaiters.keys()) this.resolveUsageCommandWaiters(id, false);
    };
    void this.process.exited.then(stopUsageWaiters, stopUsageWaiters);
    this.debugToolUpdates = options.ompDebugToolUpdates ?? false;
    this.usageMode = options.ompUsageMode ?? DEFAULT_USAGE_MODE;
    this.steerMode = steerMode;
    this.steerTimings = steerTimings;
    this.maxContinuations = maxContinuations;
    // OMP binds the update/permission handlers when its runtime creates the
    // binding. A standby connection is initialized before that binding exists,
    // so the same wrapper is installed here and rebound in place later.
    this.ompHandlers = options.handlers ?? {};
    this.installHandlers();
    if (options.ompNativeTools) {
      this.toolRouting = { nativeTools: options.ompNativeTools, channel: "pending" };
    }
  }

  // The runtime owns one ACP session per binding. A pre-initialized standby is
  // handed to a binding after it was warmed, so its OMP-facing handlers are
  // rebound without rebuilding the transport. Usage capture, notice filtering,
  // permission identity, compaction tracking and steering state all stay in
  // this single wrapper; only the OMP callbacks behind it change.
  rebindHandlers(handlers: AntigravityConnectionHandlers | undefined): void {
    this.ompHandlers = handlers ?? {};
    this.installHandlers();
  }

  private installHandlers(): void {
    const handlers = this.ompHandlers;
    this.noticeHandler = handlers.onUpdate;
    const onHiddenToolAttempt = (sessionId: string) => {
      this.noteHiddenActivity(sessionId);
      handlers.onHiddenToolAttempt?.(sessionId);
    };
    this.setHandlers({ ...handlers, onHiddenToolAttempt, onPermission: async request => {
      const held = this.emitHeldNotice(request.sessionId);
      this.resetModelOutput(request.sessionId);
      if (!handlers.onPermission || this.steerMuted.has(request.sessionId)) this.noteHiddenActivity(request.sessionId);
      await held;
      const decision = this.permissionIdentity?.check(request.sessionId, this.permissionTurn(request.sessionId), request);
      if (decision) {
        this.noteHiddenActivity(request.sessionId);
        handlers.onHiddenToolAttempt?.(request.sessionId);
        return decision;
      }
      return handlers.onPermission ? handlers.onPermission(request) : { outcome: { outcome: "cancelled" } };
    }, onUpdate: async notification => {
      const id = notification.sessionId;
      const update = notification.update as {
        sessionUpdate?: string;
        availableCommands?: AvailableCommand[];
        used?: number;
        size?: number;
        content?: { type?: string; text?: string };
        messageId?: unknown;
        compactionId?: unknown;
        status?: unknown;
        summary?: unknown;
        error?: unknown;
      };
      this.permissionIdentity?.record(id, this.permissionTurn(id), update);
      const capture = this.usageCaptures.get(id);
      const frozen = STEER_FROZEN_UPDATES.has(update.sessionUpdate ?? "");
      if (!capture && this.noticeClosed?.has(id) && frozen) return;
      // The base connection also tracks this on the real sessionUpdate path;
      // keep the wrapper path in sync for callers that invoke the installed
      // handler directly (standby/rebind tests and synthetic transports).
      if (update.sessionUpdate === "available_commands_update" && update.availableCommands) {
        this.updateUsageCommands(notification.sessionId, update.availableCommands);
      }
      // Supplemental /usage prompts are accounting reads, not model boundaries.
      if (!capture && update.sessionUpdate === "usage_update"
        && typeof update.used === "number" && Number.isSafeInteger(update.used) && update.used >= 0
        && typeof update.size === "number" && Number.isSafeInteger(update.size) && update.size > 0) {
        const previous = this.contextUsage.get(id);
        this.contextUsage.set(id, {
          used: update.used, size: update.size,
          rev: (previous?.rev ?? 0) + 1, promptStartRev: previous?.promptStartRev ?? 0,
        });
      }
      if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
        const held = this.emitHeldNotice(id);
        if (update.status === "completed") {
          const evidence = this.modelCaptures?.get(id);
          if (evidence) {
            this.resetModelOutput(id);
            evidence.anchorInvalidated = true;
          }
        }
        this.recordCompaction(id, update);
        await held;
        // Keep the server-owned summary out of OMP's transcript, but let the
        // runtime mark a binding unsafe when a tool/permission is parked.
        if (showAcpUpdate(notification, this.debugToolUpdates)) await handlers.onUpdate?.(notification);
        return;
      }
      const event = notification.update;
      const isToolUpdate = event.sessionUpdate === "tool_call" || event.sessionUpdate === "tool_call_update";
      const isAgentMessage = update.sessionUpdate === "agent_message_chunk";
      const isThought = update.sessionUpdate === "agent_thought_chunk";
      if (capture) {
        if (isToolUpdate) handlers.onHiddenToolAttempt?.(id);
        if (isAgentMessage && update.content?.type === "text" && typeof update.content.text === "string") {
          capture.text += update.content.text;
        }
        return;
      }
      const visible = showAcpUpdate(notification, this.debugToolUpdates);
      if (this.steerMuted.has(id)) {
        if (isAgentMessage || isThought || isToolUpdate) this.noteHiddenActivity(id);
        // Draining updates extend the steering grace without modifying the
        // retained transcript or introducing a new candidate anchor.
        for (const listener of [...this.steerActivity.get(id) ?? []]) listener();
        if (frozen) return;
      }
      let forward = notification;
      if (isAgentMessage && update.content?.type === "text" && typeof update.content.text === "string") {
        const retriesBefore = this.noticeFilter.retryNotices;
        const text = this.noticeFilter.accept(id, update.content.text, typeof update.messageId === "string" ? update.messageId : undefined);
        const messageId = this.noticeFilter.emittedMessageId(id);
        // A filtered notice can emit only a formatting newline, without
        // any model content. It must not replace the last genuine output.
        if (text && /[^\n]/.test(text)) this.captureModelMessageId(id, messageId);
        if (this.noticeFilter.retryNotices > retriesBefore) await handlers.onActivity?.(id);
        if (text === undefined) return;
        this.markFirstOutput(id);
        if (text !== update.content.text || messageId !== update.messageId) {
          forward = { ...notification, update: { ...notification.update, content: { ...update.content, text }, messageId } } as typeof notification;
        }
      } else {
        const held = this.emitHeldNotice(id);
        if (isToolUpdate) {
          this.resetModelOutput(id);
          // Filtering a status for display does not invalidate a later answer.
          if (this.modelCaptures?.has(id) && !this.permissionIdentity.observeModelTool(id, event)) {
            this.noteHiddenActivity(id);
          }
        }
        if (isThought || isAgentMessage) this.captureModelMessageId(id, update.messageId);
        await held;
      }
      if (visible) await handlers.onUpdate?.(forward);
      else if (isToolUpdate) handlers.onHiddenToolAttempt?.(id);
    } });
  }

  private noteHiddenActivity(sessionId: string): void {
    const evidence = this.modelCaptures?.get(sessionId);
    if (!evidence) return;
    evidence.sawMutedOrHiddenActivity = true;
    if (this.steerMuted.has(sessionId)) evidence.anchorInvalidated = true;
  }

  private resetModelOutput(sessionId: string): void {
    const evidence = this.modelCaptures?.get(sessionId);
    if (!evidence) return;
    evidence.messageId = undefined;
    evidence.finalOutput = "none";
  }

  private captureModelMessageId(sessionId: string, messageId: unknown): void {
    const evidence = this.modelCaptures?.get(sessionId);
    if (!evidence || evidence.anchorInvalidated) return;
    evidence.messageId = isCanonicalForkMessageId(messageId) ? messageId : undefined;
    evidence.finalOutput = evidence.messageId ? "identified" : "unidentified";
  }

  // The complete OMP system instruction is only known once the turn context is
  // available, but it must reach session/new, session/load and session/resume.
  // The runtime sets it after initialize and before those RPCs.
  setOmpSystemInstructions(text: string): void {
    this.ompSystemInstructions = text;
  }

  setOmpDeferSystemPromptToResume(defer: boolean): void {
    this.ompDeferSystemPromptToResume = defer;
  }

  // A shadow binding routes an ephemeral side turn; every ordinary caller keeps
  // the main session guidance.
  setOmpSessionKind(kind: SessionRoutingKind): void {
    this.ompSessionKind = kind;
  }

  setOmpProjectedToolNames(names: readonly string[]): void {
    this.ompProjectedToolNames = [...names];
  }

  override async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
    return normalizeInitializeResponse(await super.initialize(signal));
  }

  configureUsage(mode: "auto" | "off") {
    this.usageMode = mode;
    this.usageBaselines.clear();
  }

  setOmpContextWindow(sessionId: string, contextWindow: number): void {
    if (Number.isSafeInteger(contextWindow) && contextWindow > 0) this.ompContextWindows.set(sessionId, contextWindow);
  }

  getOmpContextWindow(sessionId: string): number | undefined {
    return this.ompContextWindows.get(sessionId);
  }

  getContextUsageRevision(sessionId: string): number {
    return this.contextUsage.get(sessionId)?.rev ?? 0;
  }

  getFreshContextTokens(sessionId: string, sinceRev: number): number | undefined {
    const context = this.contextUsage.get(sessionId);
    if (!context || !(context.rev > Math.max(sinceRev, context.promptStartRev))) return undefined;
    const aligned = alignContextTokens(context.used, context.size, this.getOmpContextWindow(sessionId));
    return aligned > 0 ? aligned : undefined;
  }

  recordCompaction(sessionId: string, update: {
    sessionUpdate?: string;
    compactionId?: unknown;
    status?: unknown;
    summary?: unknown;
    error?: unknown;
    content?: unknown;
  }): void {
    let records = this.compactions.get(sessionId);
    if (!records) this.compactions.set(sessionId, (records = new Map()));
    const id = typeof update.compactionId === "string" ? update.compactionId : undefined;
    if (!id) return;
    const current = records.get(id);
    const next = update.sessionUpdate === "compaction_summary_chunk"
      ? applyCompactionChunk(current, sessionId, { compactionId: id, content: update.content })
      : applyCompactionUpdate(current, sessionId, update);
    if (next) records.set(id, next);
  }

  takeCompactionNotices(acpSessionId?: string): AcpCompactionNotice[] {
    const notices: AcpCompactionNotice[] = [];
    for (const [sessionId, records] of this.compactions) {
      if (acpSessionId !== undefined && sessionId !== acpSessionId) continue;
      for (const [compactionId, record] of records) {
        if (record.notified || !isTerminalCompaction(record.status)) continue;
        record.notified = true;
        notices.push({
          sessionId,
          compactionId: record.compactionId,
          status: record.status,
          summary: record.summary,
          ...(record.error !== undefined ? { error: record.error } : {}),
        });
        records.delete(compactionId);
      }
      if (records.size === 0) this.compactions.delete(sessionId);
    }
    return notices;
  }


  muteSteerChunks(sessionId: string) {
    this.steerMuted.add(sessionId);
  }

  // armSteerGiveup subscribes here: every update from the draining session
  // resets the silence window of the steering grace.
  onSteerActivity(sessionId: string, listener: () => void): () => void {
    let listeners = this.steerActivity.get(sessionId);
    if (!listeners) this.steerActivity.set(sessionId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (!listeners!.size) this.steerActivity.delete(sessionId);
    };
  }

  // Session routing is computed per call from the same pure builder the tests
  // exercise, then handed to the base method as the official `_meta` argument.
  protected async sessionMeta<T extends SessionRpcRequest>(request: T, includeSystemPrompt = true): Promise<T["_meta"]> {
    const routing = this.toolRouting;
    if (!routing) return request._meta;
    const routed = sessionRoutingRequest(request, await this.initialize(), routing.nativeTools,
      this.ompSystemInstructions, this.ompSessionKind, this.ompProjectedToolNames.length > 0, this.ompProjectedToolNames,
      { includeSystemPrompt });
    routing.channel = routed === request ? "legacy-prompt" : "system-append";
    return routed._meta;
  }

  protected override async forkSessionMeta(input: TargetedForkInput, target: TargetedForkMeta): Promise<SessionMeta> {
    return this.sessionMeta({ sessionId: input.sessionId, cwd: input.cwd, mcpServers: input.mcpServers, _meta: target }, input.includeSystemPrompt);
  }

  override async forkSession(input: TargetedForkInput, signal?: AbortSignal): Promise<AcpNewSessionResponse> {
    await this.protectSession(input.sessionId);
    try {
      const session = await super.forkSession(input, signal);
      this.usageBaselines.delete(session.sessionId);
      await this.registerOwnedSession(session.sessionId);
      if ("availableCommands" in session && Array.isArray(session.availableCommands)) {
        this.updateUsageCommands(session.sessionId, session.availableCommands);
      }
      return session;
    } catch (error) {
      if (error instanceof AcpForkSetupError) {
        this.usageBaselines.delete(error.childSessionId);
        await this.registerOwnedSession(error.childSessionId);
      }
      throw error;
    }
  }

  private async registerOwnedSession(id: string): Promise<void> {
    if (!this.cleanup) return;
    try {
      this.cleanupLeases.set(id, await this.cleanup.acquire(id, true, this.process.leasePid ?? this.process.pid!));
    } catch {
      this.pendingOwned.add(id);
      console.warn("[ACP cleanup] Registration deferred; preserving session files and retrying.");
    }
  }

  private async retryStartupAuthRace<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isRace = !signal?.aborted
        && this.process.alive
        && performance.now() - started < 2_000
        && /authentication required|auth_required|not logged in|not signed in/i.test(message)
        && !/invalid_grant|api.?key/i.test(message);
      if (!isRace) throw error;
      await new Promise<void>(resolve => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, 250);
        signal?.addEventListener("abort", onAbort, { once: true });
        timer.unref?.();
      });
      if (signal?.aborted || !this.process.alive) throw error;
      return await call();
    }
  }

  override async newSession(
    cwd: string,
    signal?: AbortSignal,
    mcpServers: McpServer[] = [],
    meta?: SessionMeta,
  ): Promise<AcpNewSessionResponse> {
    const routed = await this.sessionMeta({ cwd, mcpServers, ...(meta === undefined ? {} : { _meta: meta }) }, !this.ompDeferSystemPromptToResume);
    const session = await this.retryStartupAuthRace(signal, () => super.newSession(cwd, signal, mcpServers, routed));
    await this.registerOwnedSession(session.sessionId);
    this.usageBaselines.set(session.sessionId, { input: 0, completion: 0, thinking: 0, cached: 0, total: 0 });
    return session;
  }

  private async protectSession(id: string) {
    if (!this.cleanup || this.cleanupLeases.has(id)) return;
    // Lease before replay; a deferred new-session registration still owns the files.
    const owned = this.pendingOwned.has(id);
    try {
      this.cleanupLeases.set(id, await this.cleanup.acquire(id, owned, this.process.leasePid ?? this.process.pid!, 5000));
      if (owned) this.pendingOwned.delete(id);
    } catch (error) {
      // An owned session can continue with registration still deferred. An
      // existing session needs a lease to exclude cleanup by another process.
      if (!owned) throw error;
    }
  }
  override async resumeSession(
    sessionId: string, cwd: string, mcpServers: McpServer[] = [], signal?: AbortSignal,
    meta?: SessionMeta, includeSystemPrompt = true,
  ): Promise<SessionState> {
    return this.restoreSession("resume", sessionId, cwd, mcpServers, signal, meta, includeSystemPrompt);
  }

  override async loadSession(
    sessionId: string, cwd: string, mcpServers: McpServer[] = [], signal?: AbortSignal,
    meta?: SessionMeta, includeSystemPrompt = true,
  ): Promise<SessionState> {
    return this.restoreSession("load", sessionId, cwd, mcpServers, signal, meta, includeSystemPrompt);
  }

  private async restoreSession(
    method: "resume" | "load", sessionId: string, cwd: string, mcpServers: McpServer[],
    signal: AbortSignal | undefined, meta: SessionMeta | undefined, includeSystemPrompt: boolean,
  ): Promise<SessionState> {
    const routed = await this.sessionMeta({ sessionId, cwd, mcpServers, ...(meta === undefined ? {} : { _meta: meta }) }, includeSystemPrompt);
    // An attach can outlive a shared client. Keep an upstream guard through
    // the RPC, not just after we have a successful response and a binding.
    const guard = this.cleanup && this.process.shared && !this.sharedUpstreamLeases.has(sessionId);
    if (guard) {
      await this.initialize(signal);
      await this.protectSupersededSharedSession(sessionId);
    }
    try {
      await this.protectSession(sessionId);
    } catch (error) {
      if (guard) await this.releaseSupersededSharedLease(sessionId);
      throw error;
    }
    let attached = false;
    try {
      const state = await this.retryStartupAuthRace(signal, () => method === "load"
        ? super.loadSession(sessionId, cwd, mcpServers, signal, routed)
        : super.resumeSession(sessionId, cwd, mcpServers, signal, routed));
      attached = true;
      return state;
    } catch (error) {
      if (classifyRecoveryFailure(error) !== "uncertain") {
        attached = this.hasSessionState(sessionId);
        await this.releaseUnloadedSession(sessionId);
      }
      throw error;
    } finally {
      if (guard && attached) await this.releaseSupersededSharedLease(sessionId).catch(() => { /* Retried by the cleanup ledger. */ });
    }
  }

  private dropSessionState(id: string) {
    this.contextUsage?.delete(id);
    this.compactions?.delete(id);
    this.ompContextWindows?.delete(id);
    this.usageStatus?.delete(id);
    this.usageBaselines?.delete(id);
    this.usageCommands?.delete(id);
    this.usageReads?.delete(id);
    this.stepUsageStates?.delete(id);
    this.usageCaptures?.delete(id);
    this.firstOutput?.delete(id);
    this.modelCaptures?.delete(id);
    this.noticeFilter?.forget(id);
    this.noticeClosed?.delete(id);
    // Captured failure evidence outlives the per-turn forget so the finished
    // turn stays readable; a retired session must not keep it.
    this.noticeFilter?.consumeCaptured(id);
    this.permissionIdentity?.forget(id);
    this.permissionTurns?.delete(id);
    this.steerMuted?.delete(id);
    this.steerActivity?.delete(id);
  }

  consumeNoticeCapture(sessionId: string): AgentNoticeCapture | undefined {
    this.noticeFilter.captureHeldNotice(sessionId);
    const captured = this.noticeFilter.captured(sessionId);
    if (!captured.terminal && !captured.apiDetail && !captured.refusedDetail) return undefined;
    return this.noticeFilter.consumeCaptured(sessionId);
  }
  private permissionTurn(sessionId: string): number {
    return this.permissionTurns?.get(sessionId) ?? 0;
  }
  private async emitHeldNotice(sessionId: string, force = false): Promise<void> {
    if (!force && this.noticeClosed?.has(sessionId)) return;
    if (this.steerMuted?.has(sessionId)) {
      if (force) this.noticeFilter?.flush(sessionId);
      return;
    }
    const retriesBefore = this.noticeFilter?.retryNotices;
    const held = this.noticeFilter?.flush(sessionId);
    const messageId = this.noticeFilter?.emittedMessageId(sessionId);
    if (held) this.captureModelMessageId(sessionId, messageId);
    if (this.noticeFilter?.retryNotices !== retriesBefore) await this.ompHandlers.onActivity?.(sessionId);
    if (held === undefined) return;
    this.markFirstOutput(sessionId);
    const synthetic = {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: held }, ...(messageId !== undefined && { messageId }) },
    } as Parameters<NonNullable<typeof this.noticeHandler>>[0];
    await this.noticeHandler?.(synthetic);
  }
  hasCleanupRegistry(): boolean {
    return this.cleanup !== undefined;
  }

  async protectSupersededSharedSession(sessionId: string): Promise<void> {
    const transport = this.process;
    if (!this.cleanup || transport.shared !== true || this.sharedUpstreamLeases.has(sessionId)) return;
    const pid = "upstreamPid" in transport ? transport.upstreamPid : undefined;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) {
      throw new Error("Cannot protect ACP session without the shared upstream PID");
    }
    const token = await this.cleanup.acquire(sessionId, this.pendingOwned.has(sessionId), pid, 5_000);
    this.sharedUpstreamLeases.set(sessionId, token);
  }

  override async closeSupersededSession(id: string, timeoutMs?: number): Promise<boolean> {
    // An unpublished child or temporary source may need closing before
    // the runtime has reached the parent handoff and acquired its guards.
    if (!this.hasSessionState(id)) return false;
    try { await this.protectSupersededSharedSession(id); }
    catch { return false; }
    return super.closeSupersededSession(id, timeoutMs);
  }

  override async closeSession(id: string): Promise<boolean> {
    if (!this.process.shared || !this.cleanup) return super.closeSession(id);
    if (!await this.closeSupersededSession(id)) return false;
    await this.releaseUnloadedSession(id);
    return true;
  }

  async releaseSupersededSharedLease(sessionId: string): Promise<void> {
    const token = this.sharedUpstreamLeases.get(sessionId);
    if (token === undefined) return;
    this.sharedUpstreamLeases.delete(sessionId);
    await this.cleanup?.release(token, true);
  }

  override async releaseUnloadedSession(id: string): Promise<void> {
    await this.retryOwnership();
    if (this.hasSessionState(id)) return;
    this.dropSessionState(id);
    const token = this.cleanupLeases.get(id);
    this.cleanupLeases.delete(id);
    // Detach tokens synchronously: later resumes must acquire their own
    // protection even when cleanup is waiting for the ledger lock.
    const shared = this.releaseSupersededSharedLease(id).catch(() => { /* Retried by the cleanup ledger. */ });
    await super.releaseUnloadedSession(id);
    if (token) {
      try { await this.cleanup?.release(token, true); } catch { /* Retried by the cleanup ledger. */ }
    }
    await shared;
  }

  override async retireForReplacement(key: string, id: string) {
    await this.releaseUnloadedSession(id);
    try { await this.cleanup?.retire(key, id); } catch { /* Retried by the cleanup ledger. */ }
  }
  async confirmReplacement(key: string, id: string) {
    try { await this.cleanup?.confirm(key, id, true); } catch { /* Retry cleanup on a later successful turn. */ }
  }
  async discardSession(id: string) {
    // Explicitly disposable discovery sessions need no model replacement.
    await this.retireForReplacement(`discovery:${id}`, id);
    await this.confirmReplacement(`discovery:${id}`, "discovery-complete");
  }
  private async releaseCleanupLeases() {
    if (this.process.alive) return;
    await this.retryOwnership();
    for (const [id, token] of this.cleanupLeases ?? []) {
      try { await this.cleanup?.release(token, true); this.cleanupLeases.delete(id); } catch { /* Live PID leases fail closed. */ }
    }
  }
  override async close() {
    for (const id of this.usageCommandWaiters?.keys() ?? []) this.resolveUsageCommandWaiters(id, false);
    await super.close();
    await this.releaseCleanupLeases();
    this.contextUsage?.clear();
    this.compactions?.clear();
    this.ompContextWindows?.clear();
    this.usageStatus?.clear();
    this.usageBaselines?.clear();
    this.usageCommands?.clear();
    this.usageCommandWaiters?.clear();
    this.usageCaptures?.clear();
    this.modelCaptures?.clear();
    this.firstOutput?.clear();
    this.noticeFilter?.clear();
    this.noticeClosed?.clear();
    this.usageReads?.clear();
    this.stepUsageStates?.clear();
    this.permissionIdentity?.clear();
    this.permissionTurns?.clear();
    this.steerMuted?.clear();
    this.steerActivity?.clear();
  }
  private async retryOwnership() {
    if (this.ownershipRetry) return this.ownershipRetry;
    const pending = this.retryOwnershipOnce(); this.ownershipRetry = pending;
    try { await pending; } finally { if (this.ownershipRetry === pending) this.ownershipRetry = undefined; }
  }
  private async retryOwnershipOnce() {
    for (const id of this.pendingOwned ?? []) {
      try { this.cleanupLeases.set(id, await this.cleanup!.acquire(id, true, this.process.leasePid ?? this.process.pid!)); this.pendingOwned.delete(id); }
      catch { /* Unknown data stays protected if durable registration is unavailable. */ }
    }
  }

  private markFirstOutput(sessionId: string): void {
    const started = this.firstOutput.get(sessionId);
    if (started === undefined) return;
    this.diagnostics?.record("acp.first-output", performance.now() - started);
    this.firstOutput.delete(sessionId);
  }

  async promptWithoutUsageDeltas(request: Parameters<AntigravityAcpConnection["prompt"]>[0], signal?: AbortSignal) {
    try {
      return await super.prompt(request, signal);
    } finally {
      try { await this.emitHeldNotice(request.sessionId, true); } catch {}
      this.noticeFilter?.forget(request.sessionId);
    }
  }

  private readUsage(sessionId: string, signal?: AbortSignal): Promise<SessionUsage | undefined> {
    const inflight = this.usageReads.get(sessionId);
    if (inflight) return inflight;
    // This query is a delta baseline, not a display quota. A TTL cache would
    // make the post-turn delta undercount, so only concurrent reads coalesce.
    let tracked: Promise<SessionUsage | undefined>;
    tracked = this.readUsageOnce(sessionId, signal).finally(() => {
      if (this.usageReads.get(sessionId) === tracked) this.usageReads.delete(sessionId);
    });
    this.usageReads.set(sessionId, tracked);
    return tracked;
  }

  private async readUsageOnce(sessionId: string, signal?: AbortSignal): Promise<SessionUsage | undefined> {
    const started = performance.now();
    this.usageQueryCount++;
    const capture = { text: "" };
    this.usageCaptures.set(sessionId, capture);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = super.prompt({ sessionId, prompt: [{ type: "text", text: "/usage" }] }, signal);
      void pending.catch(() => undefined);
      const timedOut = new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          // /usage is an optional side query. Cancel its turn without passing
          // an abort signal into the shared prompt path, which would close the
          // whole warm connection after its grace period. Wait for the prompt
          // to settle so the next turn does not hit the still-registered
          // watchdog. If cancellation does not drain it, close the transport;
          // the runtime then rebuilds instead of reusing an occupied session.
          // The grace must not depend on cancel() settling: a wedged cancel
          // would otherwise leave the read and its session occupied forever.
          const grace = setTimeout(() => {
            void this.close().catch(() => undefined).finally(() => resolve(undefined));
          }, 500);
          grace.unref?.();
          void pending.catch(() => undefined).then(() => {
            clearTimeout(grace);
            resolve(undefined);
          });
          void this.cancel(sessionId).catch(() => undefined);
        }, 5_000);
        timer.unref?.();
      });
      const response = await Promise.race([pending, timedOut]);
      return response === undefined ? undefined : parseSessionUsage(capture.text);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.usageCaptures.get(sessionId) === capture) this.usageCaptures.delete(sessionId);
      this.usageQueryMs += performance.now() - started;
    }
  }

  // The store is only consulted when this turn sent no /usage query, so the
  // retries never buy a second prompt. Each attempt re-reads only the rows a
  // completed model step appended after the cursor taken before the prompt.
  private async readModelUsageBatch(
    dbPath: string | undefined,
    afterIdx: number,
    signal?: AbortSignal,
  ): Promise<StepUsageBatch | undefined> {
    if (!dbPath || signal?.aborted) return undefined;
    const immediate = readModelStepsAfter(dbPath, afterIdx);
    if (immediate) return immediate;
    const retry = this.usageRetry ?? defaultUsageRetry;
    for (const delayMs of USAGE_DB_RETRY_DELAYS_MS) {
      if (signal?.aborted) return undefined;
      await retry(delayMs, signal);
      if (signal?.aborted) return undefined;
      const retried = readModelStepsAfter(dbPath, afterIdx);
      if (retried) return retried;
    }
    return undefined;
  }

  // A tool boundary ends the OMP message while the prompt keeps running. The
  // completed model steps already in the session store are reported there, so
  // the next boundary or the final response sees only what remains.
  takeStepUsage(sessionId: string): NonNullable<PromptResponse["usage"]> | undefined {
    const state = this.stepUsageStates.get(sessionId);
    if (!state) return undefined;
    const batch = readModelStepsAfter(state.dbPath, state.cursor);
    if (!batch) return undefined;
    state.cursor = batch.maxIdx;
    state.reported = true;
    return usageFromStepBatch(batch);
  }

  private async promptForModel(
    request: Parameters<AntigravityAcpConnection["prompt"]>[0],
    signal: AbortSignal | undefined,
    evidence?: OmpModelPromptEvidence,
  ) {
    // Automatic continuations are physical prompts too. Their tool yields and
    // final response must not inherit occupancy or an anchor from the preceding prompt.
    const id = request.sessionId;
    const context = this.contextUsage.get(id);
    if (context) context.promptStartRev = context.rev;
    this.noticeClosed?.delete(id);
    if (evidence) {
      this.modelCaptures.set(id, evidence);
      this.resetModelOutput(id);
    }
    try {
      return await super.prompt(request, signal);
    } finally {
      this.noticeClosed?.add(id);
      try { await this.emitHeldNotice(id, true); }
      catch { /* A notification failure must not leak prompt accounting. */ }
      finally { if (evidence) this.modelCaptures.delete(id); }
    }
  }

  private async promptWithContinuations(
    request: Parameters<AntigravityAcpConnection["prompt"]>[0],
    signal: AbortSignal | undefined,
    userSignal?: AbortSignal,
    evidence?: OmpModelPromptEvidence,
  ) {
    let response = await this.promptForModel(request, signal, evidence);
    if (this.ompSessionKind === "one-off") return response;
    for (let count = 0; count < this.maxContinuations && !signal?.aborted && !userSignal?.aborted && !this.steerMuted?.has(request.sessionId); count++) {
      if (response.stopReason !== "max_tokens" && response.stopReason !== "max_turn_requests") break;
      if (this.noticeFilter.consumeOutputLimitNotice(request.sessionId)) break;
      const continued = await this.promptForModel({ sessionId: request.sessionId, prompt: [{ type: "text", text: CONTINUATION_PROMPT }] }, signal, evidence);
      response = mergeContinuationResponse(response, continued);
    }
    return response;
  }

  override async prompt(request: Parameters<AntigravityAcpConnection["prompt"]>[0], signal?: AbortSignal): Promise<PromptResponse> {
    const startRev = this.getContextUsageRevision(request.sessionId);
    return this.promptWithMinUsageRev(request, signal, () => startRev);
  }

  async promptWithMinUsageRev(
    request: Parameters<AntigravityAcpConnection["prompt"]>[0],
    signal: AbortSignal | undefined,
    minUsageRev: () => number,
    evidence?: OmpModelPromptEvidence,
  ): Promise<PromptResponse> {
    this.activePrompts++;
    const id = request.sessionId;
    // A previous turn that threw before its capture was consumed must not leak
    // that evidence into this turn's failure classification.
    this.noticeFilter?.consumeCaptured(id);
    this.noticeFilter?.forget(id);
    const permissionTurn = this.permissionTurn(id) + 1;
    this.permissionTurns?.set(id, permissionTurn);
    this.permissionIdentity?.beginTurn(id, permissionTurn);
    // The next dispatch owns this session's stream again; updates from a
    // drained turn must no longer be frozen once it starts.
    this.steerMuted?.delete(id);
    await this.retryOwnership();
    let abortedAt: number | undefined;
    const queueHold = () => this.steerMode === "queue" && signal !== undefined && isSteerAbort(signal);
    const aborted = () => {
      abortedAt = performance.now();
      this.muteSteerChunks(id);
    };
    signal?.addEventListener("abort", aborted, { once: true });
    // The server may acknowledge session/cancel but still send final updates.
    // A transport abort would close the whole connection 1.5s later, so queue
    // steering holds it while the draining turn is alive. Explicit user or
    // internal cancellation skips the hold so the upstream prompt sends
    // session/cancel at once.
    const deferred = signal ? deferredAbortSignal(signal, this.steerTimings, { source: this, sessionId: id }, queueHold, () => !isSteerAbort(signal)) : undefined;
    let stepUsageState: StepUsageState | undefined;
    try { await this.cleanup?.touch(id); } catch { /* Cleanup must not affect inference. */ }
    try {
      const envUsageEnabled = process.env.OMP_ACP_USAGE !== "off";
      const queryUsage = envUsageEnabled && this.usageMode !== "off" && this.usageCommands.has(id);
      if (queryUsage && !this.usageBaselines.has(id)) {
        try {
          const baseline = await this.readUsage(id, signal);
          if (baseline) this.usageBaselines.set(id, baseline);
        } catch { /* Restore baseline is optional; never count the prior session as this turn. */ }
      }
      // This session's last completed model step before the prompt bounds the
      // post-turn delta, so rows from earlier turns are never re-counted. The
      // cursor is shared with tool boundaries even when this turn queries
      // /usage, so a completed step is reported exactly once.
      const dbPath = envUsageEnabled && this.acpDirectory
        ? conversationDbPath(this.acpDirectory, id) : undefined;
      const dbCursor = dbPath === undefined ? undefined : peekMaxModelStepIdx(dbPath);
      stepUsageState = dbPath !== undefined && dbCursor !== undefined
        ? { dbPath, cursor: dbCursor, reported: false }
        : undefined;
      if (stepUsageState) this.stepUsageStates.set(id, stepUsageState);
      const started = performance.now();
      this.firstOutput?.set(id, started);
      const response = await this.promptWithContinuations(request, deferred?.signal ?? signal, signal, evidence);
      if (evidence && this.permissionIdentity?.hasUnsettledModelTools(id)) evidence.sawMutedOrHiddenActivity = true;
      this.diagnostics?.record("acp.prompt", performance.now() - started);
      if (abortedAt !== undefined && ["cancelled", "end_turn"].includes(response.stopReason)) this.diagnostics?.record("acp.cancel-confirmation", performance.now() - abortedAt);
      // Observe completion before issuing optional supplemental billing requests.
      const ompContextTokens = this.getFreshContextTokens(id, minUsageRev());
      const context = ompContextTokens === undefined ? undefined : this.contextUsage.get(id);
      const withContext = (value: PromptResponse): PromptResponse => {
        if (ompContextTokens === undefined || context === undefined) {
          const meta = value._meta;
          if (!meta || !("ompContextTokens" in meta || "ompAcpContext" in meta)) return value;
          const { ompContextTokens: _tokens, ompAcpContext: _context, ...rest } = meta;
          return { ...value, _meta: rest };
        }
        const { used, size } = context;
        const ompContextWindow = this.getOmpContextWindow(id);
        return {
          ...value,
          _meta: {
            ...value._meta,
            ompContextTokens,
            ompAcpContext: { used, size, ...(ompContextWindow ? { ompContextWindow } : {}) },
          },
        };
      };
      if (stepUsageState?.reported) {
        const batch = await this.readModelUsageBatch(stepUsageState.dbPath, stepUsageState.cursor, signal);
        this.usageBaselines.delete(id);
        if (batch) {
          this.usageStatus.set(id, {
            source: `local session db (${batch.calls} call${batch.calls === 1 ? "" : "s"})`,
            cache: "reported",
          });
          return withContext({ ...response, usage: usageFromStepBatch(batch) });
        }
        this.usageStatus.set(id, { source: "unavailable", cache: "unknown" });
        return withContext({ ...response, usage: undefined });
      }
      if (response.usage || response.stopReason === "cancelled" || !envUsageEnabled || signal?.aborted) {
        this.usageBaselines.delete(id);
        this.usageStatus.set(id, { source: response.usage ? "ACP response" : "unavailable", cache: "unknown" });
        return withContext(response);
      }
      if (!queryUsage) {
        const batch = stepUsageState === undefined ? undefined : await this.readModelUsageBatch(stepUsageState.dbPath, stepUsageState.cursor, signal);
        this.usageBaselines.delete(id);
        if (batch) {
          this.usageStatus.set(id, {
            source: `local session db (${batch.calls} call${batch.calls === 1 ? "" : "s"})`,
            cache: "reported",
          });
          return withContext({ ...response, usage: usageFromStepBatch(batch) });
        }
        this.usageStatus.set(id, { source: "unavailable", cache: "unknown" });
        return withContext(response);
      }
      try {
        const after = await this.readUsage(id, signal);
        const before = this.usageBaselines.get(id);
        const usage = before && after ? usageDelta(before, after) : undefined;
        if (after) this.usageBaselines.set(id, after); else this.usageBaselines.delete(id);
        this.usageStatus.set(id, { source: usage ? "official /usage delta (main agent)" : "unavailable", cache: usage?.cachedReadTokens === undefined ? "unknown" : "reported" });
        return withContext(usage ? { ...response, usage } : response);
      } catch {
        this.usageBaselines.delete(id);
        this.usageStatus.set(id, { source: "unavailable", cache: "unknown", error: "Official usage query failed or timed out" });
        return withContext(response);
      }
    } finally {
      if (stepUsageState && this.stepUsageStates.get(id) === stepUsageState) this.stepUsageStates.delete(id);
      deferred?.dispose();
      signal?.removeEventListener("abort", aborted);
      this.firstOutput?.delete(id);
      this.noticeFilter?.forget(id);
      this.activePrompts--;
      try { await this.cleanup?.touch(id); } catch { /* Keep accounting optional. */ }
    }
  }

  override async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    const { modelId: base, effort } = resolveSelection(this.getSessionState(sessionId), modelId);
    // These are official ACP session/set_config_option requests. The legacy
    // model ID is never submitted as a made-up value to the modern selector.
    await super.setModel(sessionId, base, signal);
    this.confirmedThinking = undefined;
    if (!effort) return;
    const thoughtSelector = selector(this.getSessionState(sessionId), "thought_level");
    if (!thoughtSelector || !choices(thoughtSelector).some(option => option.value === effort)) {
      throw new Error(`ACP does not advertise thinking level ${effort} for ${base}`);
    }
    const selected = await this.setSelector(sessionId, thoughtSelector.id, effort, signal);
    if (!selected) throw new Error("Antigravity did not advertise a thinking-level selector");
    const state = this.getSessionState(sessionId);
    const model = selector(state, "model");
    const thought = selector(state, "thought_level");
    if (model?.currentValue !== base || thought?.currentValue !== effort) {
      throw new Error("Antigravity did not confirm the requested model and thinking level");
    }
    this.confirmedThinking = { model: base, effort };
    if (process.env.OMP_ACP_TRACE === "1") {
      console.error(`[ACP confirmed] model=${base} thinking=${effort}`);
    }
  }
}
