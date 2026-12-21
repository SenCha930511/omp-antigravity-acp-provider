import { isDeepStrictEqual } from "node:util";
import type { Context, Message } from "@earendil-works/pi-ai";
import type { OmpCommandContext, OmpTreeEntry } from "./auth-sync.ts";
import { readBoundaryId, type HistoryBoundary } from "./runtime/history-boundary.ts";
import type { RuntimePoolCloseReason } from "./runtime-pool.ts";
import { SESSION_STORE_TTL_MS, type OmpSessionContinuity } from "./runtime.mjs";
import type { PermissionMode } from "./runtime/config.ts";
import { isCompactionSummaryRoutingId } from "./runtime/routing.ts";

export type LifecycleCloseReason =
  | "owner-replaced"
  | "scope-close"
  | "session-shutdown"
  | "session-release"
  | "idle-evict"
  | "pool-close";

export interface LifecycleCloseEvent {
  readonly reason: LifecycleCloseReason;
  readonly hasRoutingId: boolean;
  readonly released: boolean;
  readonly sharedOwner: boolean;
}

export type LifecycleCloseObserver = (event: LifecycleCloseEvent) => void;

const POOL_CLOSE_REASONS: Record<RuntimePoolCloseReason, LifecycleCloseReason> = {
  "idle-timeout": "idle-evict",
  "idle-cap": "idle-evict",
  "idle-sweep": "session-shutdown",
  explicit: "session-shutdown",
  "pool-close": "pool-close",
};

export interface ServerManagedContextQuery {
  readonly model: { readonly api?: string; readonly provider?: string; readonly id?: string };
  readonly sessionId: string;
}

export interface OmpProviderSessionState {
  close(): void;
  releaseSession?(sessionId: string): void;
  managesServerContext?(query: ServerManagedContextQuery): boolean;
}

export interface ServerManagedSessionMark {
  readonly catalogModelId: string;
  readonly cwd: string;
  readonly wireMode: PermissionMode;
  readonly lastActive: number;
  readonly navigationEpoch: number;
  readonly acpSessionId: string;
  readonly generation: number;
}

export interface NavigationEvidence {
  readonly epoch: number;
  identity(boundary: HistoryBoundary): "confirmed" | "conflict" | "unknown";
  claimRewind(): boolean;
  isCurrent(): boolean;
}

export interface NavigationSource {
  readonly token: object;
  readonly manager: NonNullable<OmpCommandContext["sessionManager"]>;
  isCurrent(): boolean;
}

export interface TreePreparation {
  readonly targetId: string;
  readonly oldLeafId: string;
  readonly commonAncestorId: string | null;
}

interface NavigationState {
  readonly epoch: number;
  readonly token: object;
  readonly leafId: string | null;
  readonly withdrawnEntryId?: string;
  consumed: boolean;
}

export function readNavigationLeaf(manager: NavigationSource["manager"]): string | null | undefined {
  try {
    if (manager.getLeafId) return manager.getLeafId();
    const path = manager.getBranch?.();
    if (path) return path.at(-1)?.id ?? null;
  } catch { /* Older hosts may not expose the open journal during transitions. */ }
}

// A branch is a root-first path, not a list of provider message coordinates.
// Incomplete paths, cycles and stale snapshots cannot supply identity evidence.
function readPath(manager: NavigationSource["manager"], leaf: string | null): readonly OmpTreeEntry[] | undefined {
  if (leaf === null) return [];
  const path = manager.getBranch?.(leaf);
  if (!path || path.at(-1)?.id !== leaf) return;
  let parent: string | null = null;
  const visited = new Set<string>();
  for (const entry of path) {
    if (!entry.id || entry.parentId !== parent || visited.has(entry.id)) return;
    visited.add(entry.id);
    parent = entry.id;
  }
  return path;
}

function withdrawnEntry(source: NavigationSource, leaf: string | null, preparation: TreePreparation) {
  const { manager } = source;
  const { targetId, oldLeafId, commonAncestorId } = preparation;
  const target = manager.getEntry?.(targetId);
  if (target?.id !== targetId || target.type !== "message" || target.message?.role !== "user") return;
  const prior = readPath(manager, oldLeafId), current = readPath(manager, leaf);
  if (!prior || !current) return;
  let shared = 0;
  while (shared < prior.length && prior[shared].id === current[shared]?.id) shared++;
  // Some hosts compute the ancestor against the selected user entry before
  // withdrawing it; others use the actual landing point. Both require the
  // same proof below that the selected user is the first removed request.
  if (commonAncestorId !== targetId && (prior[shared - 1]?.id ?? null) !== commonAncestorId) return;
  // OMP can record the active model preset immediately after changing leaf.
  // A summary or a different conversation after the cut is not a direct edit.
  for (let i = shared; i < current.length; i++) if (current[i].type !== "model_preset") return;
  for (let i = shared; i < prior.length; i++) {
    const entry = prior[i];
    if (entry.id === targetId) return entry.parentId === target.parentId && entry.message?.role === "user" ? targetId : undefined;
    if (entry.type === "message" || entry.type === "reset_boundary" || entry.type === "compaction" || entry.type === "branch_summary") return;
  }
}

// OMP injects this standalone block into the first user message at projection
// time. It is not in the journal. Never strip arbitrary system-reminder text.
const DATE_CWD_BLOCK = /^<system-reminder>\s*Today: [^\r\n]+; current working directory: '[^\r\n]*'\. Do not repeat this information in your reply\.\s*<\/system-reminder>\s*$/u;

function sameMessage(journal: Message, actual: Message, firstUser: boolean): boolean {
  if (journal.role !== actual.role) return false;
  if (journal.role === "toolResult" && actual.role === "toolResult" &&
    (journal.toolCallId !== actual.toolCallId || journal.toolName !== actual.toolName || journal.isError !== actual.isError)) return false;
  if (journal.role === "assistant" && actual.role === "assistant" &&
    (journal.provider !== actual.provider || journal.model !== actual.model)) return false;
  const expected = journal.content, blocks = actual.content;
  if (expected === blocks) return true;
  if (actual.role !== "user" || !Array.isArray(blocks)) return isDeepStrictEqual(expected, blocks);
  const length = typeof expected === "string" ? 1 : expected.length;
  const offset = blocks.length - length;
  if (offset !== 0 && !(firstUser && offset === 1 && blocks[0].type === "text" && DATE_CWD_BLOCK.test(blocks[0].text))) return false;
  if (typeof expected === "string") {
    const block = blocks[offset];
    return block.type === "text" && block.text === expected;
  }
  return expected.every((block, index) => isDeepStrictEqual(block, blocks[index + offset]));
}

interface BranchProjection {
  readonly ids: Map<number, string>;
  readonly rewind: boolean;
}

// Match journal messages to the actual request, allowing the final user
// message to be absent from the journal when streamSimple starts. No node IDs
// or message bodies are retained beyond this request.
function projectBranch(path: readonly OmpTreeEntry[], context: Context, navigation?: NavigationState): BranchProjection | undefined {
  const { messages } = context;
  const ids = new Map<number, string>();
  // The runtime folds all system deltas into a single leading message.
  let coordinate = context.systemPrompt || context.tools?.length || messages.some(m => m.role === "system") ? 1 : 0;
  let index = 0, submitted = 0, continued = false, firstUser = true;
  let afterCut = navigation?.leafId === null;
  // OMP projects hidden companions (including attachment descriptions) as
  // developer rows. They count in the runtime transcript but are not turns.
  function nextMessage() {
    while (index < messages.length) {
      const message = messages[index++];
      if (message.role === "system") continue;
      if ((message.role as string) !== "developer") return message;
      coordinate++;
    }
  }
  for (const entry of path) {
    if (entry.type === "reset_boundary" || entry.type === "compaction" || entry.type === "branch_summary") return;
    if (entry.type === "message" && entry.message?.role !== "system") {
      const actual = nextMessage();
      if (!actual || !entry.message || !sameMessage(entry.message, actual, firstUser)) return;
      if (actual.role === "user") firstUser = false;
      if (entry.id === navigation?.withdrawnEntryId) return;
      if (afterCut) {
        if (actual.role === "user") submitted++;
        else continued = true;
      }
      if (actual.role === "assistant") {
        const id = readBoundaryId(entry.message);
        if (id) ids.set(coordinate, id);
      }
      coordinate++;
    }
    if (navigation?.leafId === entry.id) afterCut = true;
  }
  for (let pending = nextMessage(); pending; pending = nextMessage()) {
    if (pending.role !== "user") return;
    submitted++;
  }
  return { ids, rewind: afterCut && !continued && submitted === 1 };
}

/** A live pool entry takes precedence over a retained checkpoint, including a negative live result. */
type ServerManagedContextProbe = (
  sessionId: string, catalogModelId: string, retained: ServerManagedSessionMark | undefined,
  scope: OmpProviderSessionState,
) => boolean;
const PROVIDER_ID = "antigravity-acp-provider";

type RoutingId = string | undefined;
interface Ticket {
  id: RoutingId;
  closed: boolean;
  users: number;
  scope: Scope;
  bundle?: object;
  continuity?: OmpSessionContinuity;
}
interface Scope extends OmpProviderSessionState {
  close(): Promise<void>;
  closed: boolean;
  sessions: Map<RoutingId, Ticket>;
  retainedIds: Set<RoutingId>;
  predecessor?: Promise<void>;
  closing?: Promise<void>;
  pendingReplacedOwner?: OmpProviderSessionState;
  serverManagedMarks: Map<string, ServerManagedSessionMark>;
  navigation: Map<string, NavigationState>;
}

// OMP can rotate provider routing identity without changing its transcript ID
// (/fresh, reset), and side requests have their own routing IDs. Honor the
// host's lifecycle contract instead of inferring ownership from UI events.
type OwnerOf = (id: RoutingId) => RoutingId;

export class OmpSessionLifecycle {
  private readonly scopes = new WeakMap<Map<string, OmpProviderSessionState>, Scope>();
  private readonly tickets = new Map<RoutingId, Set<Ticket>>();
  private readonly bundles = new WeakMap<object, Set<Ticket>>();
  private readonly closing = new Map<RoutingId, Promise<void>>();
  private readonly closingOwners = new Map<RoutingId, number>();
  private readonly activeScopes = new Set<Scope>();
  private fallback?: Scope;

  constructor(private readonly closeRuntime: (id: RoutingId) => Promise<void>,
    private readonly releaseRuntime: (id: RoutingId) => Promise<void> = async () => {},
    // A side routing id shares its parent's runtime. Only a full owner close
    // may tear that runtime down; a one-shot release must leave it warm.
    private readonly ownerOf: OwnerOf = id => id,
    private readonly onClose?: LifecycleCloseObserver,
    private readonly probeServerManagedContext?: ServerManagedContextProbe,
    private readonly invalidateNavigation?: (id: string, scope: OmpProviderSessionState) => void) {}

  private observeClose(id: RoutingId, reason: LifecycleCloseReason, released = false, sharedOwner?: boolean): void {
    try {
      this.onClose?.({ reason, hasRoutingId: Boolean(id), released, sharedOwner: sharedOwner ?? (this.ownerOf(id) !== id) });
    } catch {
      // Diagnostics cannot interfere with teardown.
    }
  }

  private newScope(predecessor?: Promise<void>): Scope {
    // Observe failures immediately; ready() still surfaces them before dispatch.
    void predecessor?.catch(() => {});
    const scope: Scope = {
      closed: false, sessions: new Map(), retainedIds: new Set(), predecessor,
      serverManagedMarks: new Map(), navigation: new Map(),
      managesServerContext: query => this.managesServerContext(scope, query),
      close: () => {
        if (scope.closing) return scope.closing;
        scope.closed = true;
        this.activeScopes.delete(scope);
        scope.serverManagedMarks.clear();
        scope.navigation.clear();
        const ids = new Set(scope.retainedIds);
        for (const id of scope.sessions.keys()) ids.add(id);
        scope.retainedIds.clear();
        const teardown = [scope.predecessor];
        for (const id of ids) teardown.push(this.closeSession(id, false, "scope-close"));
        return scope.closing = Promise.allSettled(teardown).then(() => {});
      },
      releaseSession: id => {
        if (scope.sessions.has(id) || scope.retainedIds.has(id)) {
          void this.closeSession(id, true, "session-release").catch(() => {});
        }
      },
    };
    this.activeScopes.add(scope);
    return scope;
  }

  capture(id: RoutingId, host?: Map<string, OmpProviderSessionState>,
    onOwnerReplaced?: (previous: OmpProviderSessionState) => void,
    options?: { readonly foreground?: boolean }): Ticket {
    let scope: Scope;
    if (host) {
      const previous = this.scopes.get(host);
      const existing = host.get(PROVIDER_ID);
      if (previous && !previous.closed && existing === previous) scope = previous;
      else {
        let predecessor = previous?.close();
        if (existing && existing !== previous) {
          this.observeClose(id, "owner-replaced");
          try {
            const replaced = Promise.resolve(existing.close());
            predecessor = predecessor ? Promise.all([predecessor, replaced]).then(() => {}) : replaced;
          } catch (error) { predecessor = Promise.reject(error); }
        }
        scope = this.newScope(predecessor);
        scope.pendingReplacedOwner = previous?.pendingReplacedOwner ?? previous;
        this.scopes.set(host, scope); host.set(PROVIDER_ID, scope);
      }
    } else scope = this.fallback ??= this.newScope();
    let ticket = scope.sessions.get(id);
    if (!ticket || ticket.closed) {
      ticket = { id, closed: false, users: 0, scope };
      scope.sessions.set(id, ticket);
      let entries = this.tickets.get(id);
      if (!entries) this.tickets.set(id, entries = new Set());
      entries.add(ticket);
    }
    ticket.users++;
    // Leave the last transcript owner available across summary-only /fresh generations.
    if (options?.foreground !== false && id && !id.includes(":side:") && !isCompactionSummaryRoutingId(id)
      && scope.pendingReplacedOwner) {
      const replaced = scope.pendingReplacedOwner;
      scope.pendingReplacedOwner = undefined;
      onOwnerReplaced?.(replaced);
    }
    return ticket;
  }

  commitNavigation(id: string, owner: OmpProviderSessionState, source: NavigationSource,
    leafId: string | null, preparation?: TreePreparation): void {
    if (!source.isCurrent()) return;
    for (const scope of this.activeScopes) {
      if (scope !== owner) continue;
      const ticket = scope.sessions.get(id);
      if (!ticket && !scope.retainedIds.has(id)) return;
      const epoch = (scope.navigation.get(id)?.epoch ?? 0) + 1;
      let withdrawnEntryId: string | undefined;
      if (preparation) {
        try { withdrawnEntryId = withdrawnEntry(source, leafId, preparation); }
        catch { /* An unreadable path cannot grant a retry, but the move did commit. */ }
      }
      scope.navigation.set(id, { epoch, token: source.token, leafId, withdrawnEntryId, consumed: false });
      scope.serverManagedMarks.delete(id);
      if (ticket) ticket.continuity = undefined;
      this.invalidateNavigation?.(id, scope);
      return;
    }
  }

  captureNavigation(ticket: Ticket, context: Context, source?: NavigationSource): NavigationEvidence | undefined {
    const { id, scope } = ticket;
    if (!id || id.includes(":side:") || isCompactionSummaryRoutingId(id)) return;
    const state = scope.navigation.get(id);
    const isCurrent = () => !scope.closed && !ticket.closed && scope.sessions.get(id) === ticket &&
      scope.navigation.get(id) === state && (!source || source.isCurrent());
    const leaf = source && readNavigationLeaf(source.manager);
    let projection: BranchProjection | undefined, inspected = false;
    const inspect = () => {
      if (inspected || !source || leaf === undefined) return projection;
      inspected = true;
      try {
        const path = readPath(source.manager, leaf);
        if (path) projection = projectBranch(path, context, state?.token === source.token ? state : undefined);
      } catch { /* The host may no longer have this journal open. */ }
      return projection;
    };
    return {
      epoch: state?.epoch ?? 0,
      isCurrent,
      identity(boundary) {
        if (!isCurrent() || !boundary.boundaryId) return "unknown";
        const actual = inspect()?.ids.get(boundary.messageCount);
        return !actual ? "unknown" : actual === boundary.boundaryId ? "confirmed" : "conflict";
      },
      claimRewind() {
        if (!state?.withdrawnEntryId || state.consumed || !isCurrent() || !inspect()?.rewind) return false;
        state.consumed = true;
        return true;
      },
    };
  }

  clearAllServerManagedMarks(): void {
    for (const scope of this.activeScopes) scope.serverManagedMarks.clear();
  }

  clearServerManagedMark(id: string): void {
    for (const scope of this.activeScopes) scope.serverManagedMarks.delete(id);
  }

  private managesServerContext(scope: Scope, { model, sessionId }: ServerManagedContextQuery): boolean {
    if (scope.closed || !sessionId || model.api !== PROVIDER_ID || model.provider !== PROVIDER_ID || !model.id
      || !scope.retainedIds.has(sessionId) || sessionId.includes(":side:") || isCompactionSummaryRoutingId(sessionId)) return false;
    let mark = scope.serverManagedMarks.get(sessionId);
    if (mark && Date.now() - mark.lastActive > SESSION_STORE_TTL_MS) {
      scope.serverManagedMarks.delete(sessionId);
      mark = undefined;
    }
    return this.probeServerManagedContext?.(sessionId, model.id, mark, scope) ?? false;
  }

  continuity(ticket: Ticket): OmpSessionContinuity {
    if (ticket.continuity) return ticket.continuity;
    const { scope } = ticket;
    const navigation = ticket.id ? scope.navigation.get(ticket.id) : undefined;
    const owns = (id: string) => id === ticket.id && !scope.closed && !ticket.closed &&
      scope.sessions.get(id) === ticket && scope.navigation.get(id) === navigation;
    return ticket.continuity = {
      scope,
      setServerManagedMark: (id, mark) => {
        if (owns(id) && mark.navigationEpoch === (navigation?.epoch ?? 0)) scope.serverManagedMarks.set(id, mark);
      },
      clearServerManagedMark: id => {
        if (owns(id)) scope.serverManagedMarks.delete(id);
      },
    };
  }

  async ready(ticket: Ticket) {
    await ticket.scope.predecessor;
    while (this.closing.has(ticket.id)) await this.closing.get(ticket.id);
    if (ticket.closed) throw new Error("OMP provider session closed before ACP dispatch; retry in the current session");
  }

  attach(ticket: Ticket, bundle: object) {
    if (ticket.closed) throw new Error("OMP provider session closed before ACP dispatch");
    ticket.bundle = bundle;
    // Keep only the routing ID after idle eviction, so a later explicit final
    // release can retire its saved mapping without retaining the runtime.
    ticket.scope.retainedIds.add(ticket.id);
    let entries = this.bundles.get(bundle);
    if (!entries) this.bundles.set(bundle, entries = new Set());
    entries.add(ticket);
  }

  finish(ticket: Ticket) {
    ticket.users--;
    if (!ticket.users && !ticket.bundle) this.forget(ticket);
  }

  private forget(ticket: Ticket) {
    if (ticket.scope.sessions.get(ticket.id) === ticket) ticket.scope.sessions.delete(ticket.id);
    const entries = this.tickets.get(ticket.id);
    entries?.delete(ticket);
    if (!entries?.size) this.tickets.delete(ticket.id);
    if (ticket.bundle) this.bundles.get(ticket.bundle)?.delete(ticket);
    ticket.bundle = undefined;
  }

  disposeRuntime(id: RoutingId, bundle: object, dispose: () => Promise<void>, poolReason?: RuntimePoolCloseReason): Promise<void> {
    if (!this.closingOwners.has(id)) this.observeClose(id, poolReason === undefined ? "idle-evict" : POOL_CLOSE_REASONS[poolReason]);
    // Idle eviction may race a still-preparing next request. Preserve its
    // guard so it can restore after teardown; host closeSession() explicitly
    // closes guards first and therefore still cancels stale deferred work.
    for (const ticket of [...this.bundles.get(bundle) ?? []]) {
      ticket.bundle = undefined;
      if (ticket.closed || !ticket.users) this.forget(ticket);
    }
    this.bundles.delete(bundle);
    const pending = Promise.allSettled([this.closing.get(id), Promise.resolve().then(dispose)]).then(results => {
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    this.closing.set(id, pending);
    void pending.finally(() => { if (this.closing.get(id) === pending) this.closing.delete(id); }).catch(() => {});
    return pending;
  }

  private async closeOwner(owner: RoutingId): Promise<void> {
    this.closingOwners.set(owner, (this.closingOwners.get(owner) ?? 0) + 1);
    try {
      await this.closeRuntime(owner);
    } finally {
      const count = this.closingOwners.get(owner)! - 1;
      if (count) this.closingOwners.set(owner, count);
      else this.closingOwners.delete(owner);
    }
  }

  closeSession(id: RoutingId, released = false, reason: LifecycleCloseReason = released ? "session-release" : "session-shutdown"): Promise<void> {
    if (released || reason === "session-shutdown") {
      for (const scope of this.activeScopes) {
        if (!scope.retainedIds.delete(id) && !scope.sessions.has(id)) continue;
        if (id !== undefined) {
          scope.serverManagedMarks.delete(id);
          scope.navigation.delete(id);
        }
      }
    }
    const tickets = this.tickets.get(id);
    if (tickets) for (const ticket of tickets) {
      ticket.closed = true;
      // A pool reset does not close the provider scope. It may still release
      // this saved mapping after its runtime has been drained.
      if (reason !== "pool-close") ticket.scope.retainedIds.delete(id);
      this.forget(ticket);
    }
    // A released one-shot side id shares its parent's runtime: releasing it
    // retires the id and its cleanup mapping but must leave the parent (and the
    // warm shadow inside it) alive. A full close always tears the owner down.
    const owner = this.ownerOf(id);
    this.observeClose(id, reason, released, owner !== id);
    const previous = this.closing.get(id);
    const closed = released && owner !== id ? Promise.resolve() : this.closeOwner(owner);
    const teardown = this.closing.get(id);
    const pending = Promise.allSettled([previous, closed, teardown]).then(async results => {
      // Teardown failures must not skip unbinding: a leaked release keeps the
      // one-shot mapping alive and the cleanup registry out of sync.
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (released) {
        try { await this.releaseRuntime(id); }
        catch (error) { if (!failure) throw error; }
      }
      if (failure) throw failure.reason;
    });
    // Reusing an ID must also wait for removal of its prior one-shot mapping.
    this.closing.set(id, pending);
    void pending.finally(() => { if (this.closing.get(id) === pending) this.closing.delete(id); }).catch(() => {});
    return pending;
  }

  async waitClosing() {
    while (this.closing.size) await Promise.allSettled(this.closing.values());
  }

  async closeAll(reason: LifecycleCloseReason = "pool-close"): Promise<void> {
    this.clearAllServerManagedMarks();
    for (const scope of this.activeScopes) scope.navigation.clear();
    await Promise.allSettled([...this.tickets.keys()].map(id => this.closeSession(id, false, reason)));
    await this.waitClosing();
  }
}
