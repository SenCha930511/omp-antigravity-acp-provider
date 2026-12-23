export type RuntimePoolCloseReason =
  | "idle-timeout"
  | "idle-cap"
  | "idle-sweep"
  | "explicit"
  | "pool-close";

export interface SessionRuntimePoolIdleOptions<T> {
  timeoutMs: number;
  /** Static cap or dynamic getter; 0 disables cap trimming. */
  maxIdleEntries?: number | (() => number);
  canDispose?: (entry: T) => boolean;
  /**
   * Pinned entries (each host's current session) neither count toward nor are
   * evicted by the idle cap; idle timeout and explicit close still apply.
   */
  isPinned?: (sessionId: string | undefined, entry: T) => boolean;
}

// OMP can dispose a temporary planning session while its provider stays registered.
// A disposed upstream runtime is terminal, so never return it to a later request.
export class SessionRuntimePool<T> {
  private readonly entries = new Map<string | undefined, T>();
  private readonly leases = new Map<T, number>();
  private readonly timers = new Map<T, NodeJS.Timeout>();
  private readonly disposing = new Set<Promise<void>>();
  private readonly teardowns = new Map<string | undefined, Promise<void>>();
  private closing = false;
  private closeBarrier?: Promise<void>;

  constructor(
    private readonly create: () => T,
    private readonly dispose: (entry: T, sessionId?: string, reason?: RuntimePoolCloseReason) => Promise<void>,
    private readonly idle: SessionRuntimePoolIdleOptions<T> = { timeoutMs: 0 },
  ) {}

  private touch(sessionId?: string): T {
    if (this.closing) throw new Error("Antigravity runtime pool is closing");
    if (this.entries.has(sessionId)) {
      const existing = this.entries.get(sessionId) as T;
      this.entries.delete(sessionId);
      this.entries.set(sessionId, existing);
      return existing;
    }
    const entry = this.create();
    this.entries.set(sessionId, entry);
    return entry;
  }

  get(sessionId?: string): T {
    const entry = this.touch(sessionId);
    this.schedule(sessionId, entry);
    this.trimIdle(entry);
    return entry;
  }

  // Inspection without instantiating: command handlers that only report
  // state must not spawn an idle ACP runtime for a fresh session.
  peek(sessionId?: string): T | undefined {
    return this.entries.get(sessionId);
  }
  acquire(sessionId?: string) {
    // Establish the lease before enforcing the idle cap: active work must not
    // evict a warm runtime merely by temporarily appearing to be idle.
    const value = this.touch(sessionId);
    this.leases.set(value, (this.leases.get(value) ?? 0) + 1);
    this.clearTimer(value);
    this.trim();
    let released = false;
    return { value, release: () => {
      if (released) return;
      released = true;
      const count = (this.leases.get(value) ?? 1) - 1;
      if (count > 0) this.leases.set(value, count); else this.leases.delete(value);
      if (this.entries.get(sessionId) === value) this.schedule(sessionId, value);
      this.trim();
    } };
  }
  trim(): void {
    this.trimIdle();
  }

  private isIdle(entry: T): boolean {
    return !this.leases.has(entry) && this.idle.canDispose?.(entry) !== false;
  }

  private trimIdle(protectedEntry?: T): void {
    const maxIdleEntries = this.idle.maxIdleEntries;
    const cap = typeof maxIdleEntries === "function" ? maxIdleEntries() : maxIdleEntries ?? 0;
    if (!(cap > 0)) return;
    // A pinned owner must not spend the slot of another live session on the
    // same host (the OMP advisor, a parked subagent): counting it made every
    // release of that session evict the runtime it had just used.
    let remaining = 0;
    for (const [key, entry] of this.entries) if (this.isIdle(entry) && !this.idle.isPinned?.(key, entry)) remaining++;
    if (remaining <= cap) return;
    for (const [key, entry] of this.entries) {
      if (entry === protectedEntry || !this.isIdle(entry) || this.idle.isPinned?.(key, entry)) continue;
      void this.close(key, "idle-cap").catch(() => {});
      if (--remaining <= cap) return;
    }
  }

  private clearTimer(entry: T) {
    clearTimeout(this.timers.get(entry));
    this.timers.delete(entry);
  }

  private schedule(key: string | undefined, entry: T) {
    this.clearTimer(entry);
    if (!this.idle.timeoutMs || this.leases.has(entry)) return;
    const timer = setTimeout(() => {
      this.timers.delete(entry);
      if (this.entries.get(key) !== entry || this.leases.has(entry)) return;
      // A yielded OMP tool call can still have an ACP prompt outstanding.
      if (this.idle.canDispose?.(entry) === false) { this.schedule(key, entry); return; }
      void this.close(key, "idle-timeout").catch(() => {});
    }, this.idle.timeoutMs);
    timer.unref();
    this.timers.set(entry, timer);
  }

  values(): T[] {
    return [...this.entries.values()];
  }

  async closeIdle(sessionId?: string): Promise<boolean> {
    const entry = this.entries.get(sessionId);
    if (!entry || !this.isIdle(entry)) return false;
    await this.close(sessionId, "idle-sweep");
    return true;
  }

  async closeIdleMatching(
    predicate: (entry: T, sessionId: string | undefined) => boolean,
    reason: RuntimePoolCloseReason = "idle-sweep",
  ): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [key, entry] of this.entries) {
      if (this.isIdle(entry) && predicate(entry, key)) pending.push(this.close(key, reason));
    }
    await Promise.allSettled(pending);
  }

  async close(sessionId?: string, reason: RuntimePoolCloseReason = "explicit"): Promise<void> {
    const entry = this.entries.get(sessionId);
    // Detach before awaiting teardown so a new turn cannot reuse a closed runtime.
    this.entries.delete(sessionId);
    if (!entry) return;
    this.clearTimer(entry); this.leases.delete(entry);
    const teardown = this.disposeEntry(entry, sessionId, reason);
    this.teardowns.set(sessionId, teardown);
    try { await teardown; }
    finally { if (this.teardowns.get(sessionId) === teardown) this.teardowns.delete(sessionId); }
  }

  // A session re-acquired while its previous runtime is still closing must wait
  // for teardown to release the cross-process session lease before starting.
  async acquireWhenReady(sessionId?: string) {
    while (this.teardowns.has(sessionId)) await this.teardowns.get(sessionId)!.catch(() => {});
    return this.acquire(sessionId);
  }

  private async disposeEntry(entry: T, sessionId: string | undefined, reason: RuntimePoolCloseReason): Promise<void> {
    const pending = this.dispose(entry, sessionId, reason);
    this.disposing.add(pending);
    try { await pending; } finally { this.disposing.delete(pending); }
  }

  async closeAll(): Promise<void> {
    if (this.closeBarrier) return this.closeBarrier;
    this.closing = true;
    const barrier = (async () => {
      try {
        // Drain entries that existed at the barrier and any that raced in
        // before `closing` took effect. New acquisitions are rejected until
        // every owned runtime has finished teardown.
        for (;;) {
          const entries = [...this.entries];
          this.entries.clear();
          for (const [, entry] of entries) { this.clearTimer(entry); this.leases.delete(entry); }
          await Promise.allSettled(entries.map(([key, entry]) => this.disposeEntry(entry, key, "pool-close")));
          await Promise.allSettled([...this.disposing]);
          if (this.entries.size === 0) break;
        }
      } finally {
        this.closing = false;
        this.closeBarrier = undefined;
      }
    })();
    this.closeBarrier = barrier;
    return barrier;
  }
}
