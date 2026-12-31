import type { OmpAuthCoordinator, OmpCommandContext } from "./auth-sync.ts";
import { createAntigravityArgumentCompletions, createAntigravityCommandHandler, type AntigravityCompletionItem, type CommandControllerDeps, type RuntimeBundleView } from "./commands.ts";
import { readNavigationLeaf, type NavigationSource, type OmpProviderSessionState, type OmpSessionLifecycle, type TreePreparation } from "./omp-session-lifecycle.ts";
import { sourceId } from "./omp-session-source.ts";
import type { SessionRuntimePool } from "./runtime-pool.ts";
import { ownerRoutingId } from "./runtime/routing.ts";
import type { AcpSessionStore, SessionCleanup } from "./runtime.mjs";
import type { RoutingAttempt, TranscriptRouting } from "./transcript-routing.ts";

export interface OmpHostApi {
  on: (name: string, handler: (event: unknown, ctx: OmpCommandContext) => unknown) => void;
  registerProvider: (name: string, config: unknown) => void;
  unregisterProvider?: (name: string) => void;
  registerTool: (tool: unknown) => void;
  registerCommand: (name: string, command: {
    description: string;
    handler: (args: string, ctx: OmpCommandContext) => Promise<void>;
    getArgumentCompletions?: (args: string) => AntigravityCompletionItem[] | null | Promise<AntigravityCompletionItem[] | null>;
  }) => void;
}

interface Journal {
  readonly transcriptId: string;
  readonly file: string;
  readonly manager: NavigationSource["manager"];
  readonly token: object;
}

export interface HostBinding {
  readonly observedSessionIds: Set<string>;
  journal?: Journal;
  currentOwnerId?: string;
  selectedAntigravity: boolean;
  tryRegisterProvider(): void;
  syncProviderRegistration(): void;
}

// Only the capabilities needed by a host escape the engine's closure. In
// particular, no host owns a provider stream, pool, or mutable policy copy.
export interface AdapterEngine {
  readonly activeHosts: Set<HostBinding>;
  disposed: boolean;
  evict(): Promise<void>;
  readonly lifecycle: OmpSessionLifecycle;
  readonly runtimes: Pick<SessionRuntimePool<RuntimeBundleView>, "closeIdle" | "trim" | "values">;
  readonly cleanup: SessionCleanup;
  readonly sessionStore: AcpSessionStore;
  readonly routing: TranscriptRouting;
  readonly auth: OmpAuthCoordinator;
  noteLoginSucceeded: OmpAuthCoordinator["noteLoginSucceeded"];
  readonly commandDeps: Omit<CommandControllerDeps, "auth">;
  readonly permissionTool: object;
  providerConfig(): object;
  isAntigravitySelection(event: unknown): boolean;
  notifyAcpCompactions(ctx: OmpCommandContext): Promise<void>;
  refreshModelsOnStartup(): Promise<void>;
  syncFollowedPermissions?: (cwd?: string) => Promise<void> | void;
  requestWarmup(expectedEpoch?: number): void;
  warmupEpoch(): number;
  invalidateWarmup(): void;
  stopWarmup(): Promise<void>;
  closePool(): Promise<void>;
}

function matchesJournal(journal: Journal, manager: OmpCommandContext["sessionManager"]) {
  try {
    return manager?.getSessionId?.() === journal.transcriptId && manager.getSessionFile?.() === journal.file;
  } catch { return false; }
}

function verifiedJournal(host: HostBinding, active: Set<HostBinding>, routing: TranscriptRouting) {
  const journal = host.journal;
  if (!journal || !active.has(host)) return;
  const { transcriptId, file, manager, token } = journal;
  const route = routing.verifiedRoute(transcriptId, file);
  if (!route?.owner) return;
  const { id, owner } = route;
  const source: NavigationSource = {
    token, manager,
    isCurrent() {
      if (host.journal !== journal || !active.has(host)) return false;
      const current = routing.verifiedRoute(transcriptId, file);
      return current?.id === id && current.owner === owner && matchesJournal(journal, manager);
    },
  };
  return { id, owner, source };
}

// The globally registered provider may have been installed by a different
// host. Join by proven route and owner, never by most recently active window.
export function streamNavigationSource(active: Set<HostBinding>, routing: TranscriptRouting, attempt?: RoutingAttempt) {
  if (!attempt?.owner) return;
  let candidate: HostBinding | undefined;
  for (const host of active) {
    if (!host.journal) continue;
    const { transcriptId, file } = host.journal;
    const route = routing.verifiedRoute(transcriptId, file);
    if (route ? route.owner !== attempt.owner || route.id !== attempt.id :
      transcriptId !== attempt.id || routing.ownerOfTranscript(transcriptId)) continue;
    if (candidate) return;
    candidate = host;
  }
  if (!candidate?.journal) return;
  const { transcriptId, file, manager } = candidate.journal;
  // On restart session_start precedes the first stream. The matching direct
  // join must still roll back if deferred provider setup fails.
  if (!routing.ownerOfTranscript(transcriptId) && matchesJournal(candidate.journal, manager)) routing.take(transcriptId, file);
  const verified = verifiedJournal(candidate, active, routing);
  if (verified?.id === attempt.id && verified.owner === attempt.owner && verified.source.isCurrent()) return verified.source;
}

export function sessionArtifactsDir(active: Set<HostBinding>, routing: TranscriptRouting, attempt?: RoutingAttempt): string | undefined {
  if (!attempt?.owner) return;
  for (const host of active) {
    if (!host.journal) continue;
    const { transcriptId, file, manager } = host.journal;
    const route = routing.verifiedRoute(transcriptId, file);
    if (route ? route.owner !== attempt.owner || route.id !== attempt.id :
      transcriptId !== attempt.id || routing.ownerOfTranscript(transcriptId)) continue;
    try {
      const dir = (manager as { getArtifactsDir?: () => string | undefined })?.getArtifactsDir?.();
      if (typeof dir === "string" && dir.length > 0) return dir;
    } catch { /* Missing or unavailable artifacts dir falls back to direct paths. */ }
  }
}

function leafId(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length > 0);
}

function otherTranscriptIds(active: Set<HostBinding>, binding: HostBinding) {
  const ids = new Set<string>();
  for (const host of active) if (host !== binding) {
    for (const id of host.observedSessionIds) ids.add(id);
  }
  return ids;
}

async function shutdownHost(engine: AdapterEngine, host: HostBinding, ctx: OmpCommandContext) {
  const { activeHosts, lifecycle, runtimes, routing, cleanup } = engine;
  activeHosts.delete(host);
  host.journal = undefined;
  host.currentOwnerId = undefined;
  host.selectedAntigravity = false;
  engine.auth.releaseHost(host);
  const last = activeHosts.size === 0;
  const id = ctx?.sessionManager?.getSessionId?.();
  const failures: unknown[] = [];
  if (last && !id) {
    // No new host can join a pool that is already committed to a full drain.
    await engine.evict();
    host.observedSessionIds.clear();
    try { await engine.closePool(); } catch (error) { failures.push(error); }
  } else {
    const closing = new Set<string>();
    const forget = (id: string, file?: string) => {
      closing.add(id);
      closing.add(routing.forget(id, file));
    };
    if (id) {
      forget(id, ctx.sessionManager?.getSessionFile?.());
      host.observedSessionIds.delete(id);
    } else {
      const surviving = otherTranscriptIds(activeHosts, host);
      for (const observed of host.observedSessionIds) if (!surviving.has(observed)) forget(observed);
      host.observedSessionIds.clear();
    }
    const pending: Promise<unknown>[] = Array.from(closing, key => lifecycle.closeSession(key, false, "session-shutdown"));
    if (last) pending.push(engine.stopWarmup());
    pending.push(lifecycle.waitClosing(), runtimes.closeIdle());
    for (const result of await Promise.allSettled(pending)) if (result.status === "rejected") failures.push(result.reason);
    if (!last) runtimes.trim();
  }
  try { await engine.sessionStore.flush(); } catch (error) { failures.push(error); }
  try { await cleanup.flushStoreNotes(); } catch (error) { failures.push(error); }
  // A host may have attached during any of the awaits above. Make the scoped
  // eviction decision against live state, before yielding to cleanup.stop().
  if (activeHosts.size === 0 && !runtimes.values().length) {
    await engine.evict();
    try { await cleanup.stop(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}

export function attachHostBinding(engine: AdapterEngine, pi: OmpHostApi) {
  const { activeHosts, routing, auth, cleanup } = engine;
  const register = () => pi.registerProvider("antigravity-acp-provider", engine.providerConfig());
  const host: HostBinding = {
    observedSessionIds: new Set(), selectedAntigravity: false,
    tryRegisterProvider() { try { register(); } catch { /* A stale host must not block catalog updates. */ } },
    syncProviderRegistration() {
      // A re-registration alone does not clear OMP's previous apiKey fallback.
      try { pi.unregisterProvider?.("antigravity-acp-provider"); } catch { /* older hosts */ }
      host.tryRegisterProvider();
    },
  };
  function observe(ctx: OmpCommandContext) {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (!id || id.includes(":side:")) return;
    host.observedSessionIds.add(id);
    host.currentOwnerId = ownerRoutingId(id);
    return id;
  }
  let pendingTree: { source: NavigationSource; preparation: TreePreparation; signal?: AbortSignal } | undefined;
  async function trackSource(ctx: OmpCommandContext) {
    const transcript = observe(ctx), manager = ctx?.sessionManager, file = manager?.getSessionFile?.();
    if (!transcript || !file || !manager || !activeHosts.has(host)) return;
    if (!host.journal) {
      host.journal = { transcriptId: transcript, file, manager, token: {} };
    }
    const id = routing.take(transcript, file);
    host.currentOwnerId = ownerRoutingId(id);
    try { await cleanup.trackSource(id, file); } catch { /* Unproven sources remain protected. */ }
  }
  function otherOwners() {
    const owners = new Set<OmpProviderSessionState>();
    for (const id of otherTranscriptIds(activeHosts, host)) {
      const owner = routing.ownerOfTranscript(id);
      if (owner) owners.add(owner);
    }
    return owners;
  }
  async function handleTransition(event: unknown, ctx: OmpCommandContext) {
    const transcript = ctx.sessionManager?.getSessionId?.(), file = ctx.sessionManager?.getSessionFile?.();
    if (transcript?.includes(":side:")) return;
    pendingTree = undefined;
    host.journal = undefined;
    routing.clearPending({ excludeIds: otherTranscriptIds(activeHosts, host) });
    const record = typeof event === "object" && event !== null ? event : undefined;
    const reason: unknown = record && Reflect.get(record, "reason");
    if (reason === "new" || reason === "resume" || reason === "fork" || reason === "branch" || reason === "btw") {
      if (!transcript || !file) routing.invalidateUnknownSource(otherOwners());
      else {
        const candidate: unknown = record && Reflect.get(record, "previousSessionFile");
        const previousFile = typeof candidate === "string" ? candidate : undefined;
        const previous = previousFile ? await sourceId(previousFile).catch(() => undefined) : undefined;
        routing.noteSourceSwitch(reason, transcript, file, previous, previousFile, otherOwners());
      }
    }
    await engine.syncFollowedPermissions?.();
    await trackSource(ctx);
    await engine.notifyAcpCompactions(ctx);
  }
  function treeSource(ctx: OmpCommandContext) {
    const journal = host.journal;
    if (!journal || !matchesJournal(journal, ctx.sessionManager)) return;
    for (const other of activeHosts) {
      if (other !== host && other.journal?.transcriptId === journal.transcriptId && other.journal.file === journal.file) return;
    }
    const verified = verifiedJournal(host, activeHosts, routing);
    if (verified?.source.isCurrent()) return verified;
  }
  pi.on("session_before_tree", (event, ctx) => {
    pendingTree = undefined;
    const verified = treeSource(ctx);
    if (!verified || !event || typeof event !== "object") return;
    const preparation = Reflect.get(event, "preparation");
    if (!preparation || typeof preparation !== "object") return;
    const { targetId, oldLeafId, commonAncestorId } = preparation;
    if (typeof targetId !== "string" || !targetId || typeof oldLeafId !== "string" || !oldLeafId || !leafId(commonAncestorId)) return;
    if (readNavigationLeaf(verified.source.manager) !== oldLeafId) return;
    pendingTree = { source: verified.source, preparation: { targetId, oldLeafId, commonAncestorId }, signal: Reflect.get(event, "signal") };
  });
  pi.on("session_tree", (event, ctx) => {
    const pending = pendingTree;
    pendingTree = undefined;
    const verified = treeSource(ctx);
    if (!verified || !event || typeof event !== "object") return;
    const newLeaf = Reflect.get(event, "newLeafId"), oldLeaf = Reflect.get(event, "oldLeafId");
    if (!leafId(newLeaf) || !leafId(oldLeaf)) return;
    const { source, id, owner } = verified;
    const current = readNavigationLeaf(source.manager);
    if (current !== undefined && current !== newLeaf) return;
    const preparation = current !== undefined && pending && !pending.signal?.aborted && pending.source.isCurrent() &&
      pending.source.token === source.token && pending.preparation.oldLeafId === oldLeaf && !Reflect.get(event, "summaryEntry")
      ? pending.preparation : undefined;
    engine.lifecycle.commitNavigation(id, owner, source, newLeaf, preparation);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    pendingTree = undefined;
    if (activeHosts.size > 1) return shutdownHost(engine, host, ctx);
    // OMP stops waiting after 2 s. Bound only the handler, not the engine's
    // teardown: a slow agy exit must still release its leases and flush notes.
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(deadline.resolve, 1_500);
    timer.unref?.();
    const closing = shutdownHost(engine, host, ctx);
    return Promise.race([closing, deadline.promise]).then(() => {
      void closing.catch(error => console.warn("[antigravity-acp] Late shutdown failure:", error));
    }).finally(() => clearTimeout(timer));
  });
  pi.on("session_start", async (_event, ctx) => {
    if (engine.disposed) return;
    const warmupEpoch = engine.warmupEpoch();
    activeHosts.add(host);
    pendingTree = undefined;
    host.journal = undefined;
    routing.clearPending({ excludeIds: otherTranscriptIds(activeHosts, host) });
    auth.watchOmpCredentials(ctx, host);
    await engine.syncFollowedPermissions?.();
    await trackSource(ctx);
    await engine.notifyAcpCompactions(ctx);
    if (!activeHosts.has(host)) return;
    cleanup.start();
    // A cold discovery can download the managed runtime or wait on an ACP
    // process, and OMP bounds every extension handler at 30 seconds. Awaiting
    // it here failed session start with "Extension handler timed out" and left
    // the session without its plugin hooks. The catalog updates in place when
    // the refresh settles; /antigravity-acp refresh still forces one.
    void engine.refreshModelsOnStartup();
    if (activeHosts.has(host)) engine.requestWarmup(warmupEpoch);
  });
  pi.on("agent_end", async (_event, ctx) => { await trackSource(ctx); await engine.notifyAcpCompactions(ctx); });
  pi.on("session_switch", handleTransition);
  pi.on("session_branch", handleTransition);
  pi.on("credential_disabled", event => auth.handleCredentialDisabled(event));
  pi.on("model_select", async event => {
    host.selectedAntigravity = engine.isAntigravitySelection(event);
    if (host.selectedAntigravity) {
      const epoch = engine.warmupEpoch();
      await engine.syncFollowedPermissions?.();
      if (host.selectedAntigravity && activeHosts.has(host)) engine.requestWarmup(epoch);
    } else {
      for (const other of activeHosts) if (other.selectedAntigravity) return;
      engine.invalidateWarmup();
    }
  });
  pi.registerTool(engine.permissionTool);
  const command = createAntigravityCommandHandler({
    ...engine.commandDeps,
    auth: { ...auth.forHost(host), noteLoginSucceeded: engine.noteLoginSucceeded },
  });
  pi.registerCommand("antigravity-acp", {
    description: "Inspect ACP status/account/usage/context/cleanup, manage Antigravity login/logout, configure budgets, refresh models or set tool policies",
    handler(args, ctx) { observe(ctx); return command(args, ctx); },
    getArgumentCompletions: createAntigravityArgumentCompletions({ catalog: engine.commandDeps.catalog }),
  });
  register();
  activeHosts.add(host);
}
