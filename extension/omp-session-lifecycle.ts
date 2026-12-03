import type { RuntimePoolCloseReason } from "./runtime-pool.ts";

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

export interface OmpProviderSessionState { close(): void; releaseSession?(sessionId: string): void }
type RoutingId = string | undefined;
interface Ticket { id: RoutingId; closed: boolean; users: number; scope: Scope; bundle?: object }
interface Scope extends OmpProviderSessionState {
  closed: boolean; sessions: Map<RoutingId, Ticket>; retainedIds: Set<RoutingId>; predecessor?: Promise<void>; closing?: Promise<void>;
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
  private readonly fallback = this.newScope();

  constructor(private readonly closeRuntime: (id: RoutingId) => Promise<void>,
    private readonly releaseRuntime: (id: RoutingId) => Promise<void> = async () => {},
    // A side routing id shares its parent's runtime. Only a full owner close
    // may tear that runtime down; a one-shot release must leave it warm.
    private readonly ownerOf: OwnerOf = id => id,
    private readonly onClose?: LifecycleCloseObserver) {}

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
    const scope: Scope = { closed: false, sessions: new Map(), retainedIds: new Set(), predecessor,
      close: () => {
        if (scope.closing) return scope.closing;
        scope.closed = true;
        const ids = new Set([...scope.sessions.keys(), ...scope.retainedIds]);
        scope.retainedIds.clear();
        return scope.closing = Promise.allSettled([...ids].map(id => this.closeSession(id, false, "scope-close"))).then(() => {});
      },
      releaseSession: id => {
        if (scope.sessions.has(id) || scope.retainedIds.has(id)) {
          scope.retainedIds.delete(id);
          void this.closeSession(id, true, "session-release").catch(() => {});
        }
      },
    };
    return scope;
  }

  capture(id: RoutingId, host?: Map<string, OmpProviderSessionState>,
    onOwnerReplaced?: (previous: OmpProviderSessionState) => void): Ticket {
    let scope = this.fallback, replaced: Scope | undefined;
    if (host) {
      const previous = this.scopes.get(host);
      const existing = host.get("antigravity-acp-provider");
      if (previous && !previous.closed && existing === previous) scope = previous;
      else {
        replaced = previous;
        let predecessor = existing === previous ? previous?.closing : undefined;
        if (existing && existing !== previous) {
          this.observeClose(id, "owner-replaced");
          try { predecessor = Promise.resolve(existing.close()); }
          catch (error) { predecessor = Promise.reject(error); }
        }
        scope = this.newScope(predecessor);
        this.scopes.set(host, scope); host.set("antigravity-acp-provider", scope);
      }
    }
    let ticket = scope.sessions.get(id);
    if (!ticket || ticket.closed) {
      ticket = { id, closed: false, users: 0, scope };
      scope.sessions.set(id, ticket);
      let entries = this.tickets.get(id);
      if (!entries) this.tickets.set(id, entries = new Set());
      entries.add(ticket);
    }
    ticket.users++;
    // Transcript routing also needs local scope replacements such as /fresh.
    if (replaced) onOwnerReplaced?.(replaced);
    return ticket;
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
    for (const ticket of [...this.tickets.get(id) ?? []]) { ticket.closed = true; ticket.scope.retainedIds.delete(id); this.forget(ticket); }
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
    await Promise.allSettled([...this.tickets.keys()].map(id => this.closeSession(id, false, reason)));
    await this.waitClosing();
  }
}
