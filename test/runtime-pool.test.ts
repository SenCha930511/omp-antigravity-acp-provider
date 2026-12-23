import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionRuntimePool, type RuntimePoolCloseReason } from "../extension/runtime-pool.ts";

test("idle eviction waits for leases and outstanding ACP work, then closes exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let busy = true;
  const disposed: Array<[number, RuntimePoolCloseReason | undefined]> = [];
  let serial = 0;
  const pool = new SessionRuntimePool(() => ({ id: ++serial }),
    async (e, _key, reason) => { disposed.push([e.id, reason]); },
    { timeoutMs: 1000, canDispose: () => !busy });
  const lease = pool.acquire("main");
  t.mock.timers.tick(5000);
  assert.deepEqual(disposed, []);
  lease.release(); lease.release();
  t.mock.timers.tick(1000);
  assert.deepEqual(disposed, []);
  busy = false;
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.deepEqual(disposed, [[lease.value.id, "idle-timeout"]]);
  assert.notEqual(pool.get("main"), lease.value);
  await pool.closeAll();
});

function fixture() {
  let created = 0;
  const disposed: Array<[number, RuntimePoolCloseReason | undefined]> = [];
  const pool = new SessionRuntimePool(
    () => ({ id: ++created }),
    async (entry, _key, reason) => { disposed.push([entry.id, reason]); },
  );
  return { pool, disposed, count: () => created };
}

test("construction and inspection are lazy", () => {
  const { pool, count } = fixture();
  assert.deepEqual(pool.values(), []);
  assert.equal(count(), 0);
});

test("falsy runtime values are reused instead of recreated", async () => {
  let created = 0;
  const pool = new SessionRuntimePool<number | undefined>(
    () => (created++ === 0 ? 0 : undefined),
    async () => {},
  );
  assert.equal(pool.get("zero"), 0);
  assert.equal(pool.get("zero"), 0);
  assert.equal(pool.get("undefined"), undefined);
  assert.equal(pool.get("undefined"), undefined);
  assert.equal(created, 2);
  await pool.closeAll();
});

test("planning shutdown leaves the main runtime usable", async () => {
  const { pool, disposed } = fixture();
  const main = pool.get("main");
  const plan = pool.get("plan");
  await pool.close("plan");
  assert.equal(pool.get("main"), main);
  assert.deepEqual(disposed, [[plan.id, "explicit"]]);
  assert.notEqual(pool.get("plan"), plan);
});

test("refining a disposed session creates a fresh runtime", async () => {
  const { pool, disposed } = fixture();
  const first = pool.get("session");
  await pool.close("session");
  const next = pool.get("session");
  assert.notEqual(next, first);
  await pool.closeAll();
  assert.deepEqual(disposed, [[first.id, "explicit"], [next.id, "pool-close"]]);
});

test("reacquiring an evicted session waits for pending teardown", async () => {
  const gate = Promise.withResolvers<void>();
  let serial = 0;
  const pool = new SessionRuntimePool(() => ({ id: ++serial }), () => gate.promise,
    { timeoutMs: 0, maxIdleEntries: 1 });
  const first = pool.acquire("saved");
  first.release();
  const other = pool.acquire("other");
  other.release();
  let ready = false;
  const next = pool.acquireWhenReady("saved").then(lease => { ready = true; return lease; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(ready, false, "acquisition must wait for the evicted runtime's teardown");
  assert.equal(pool.peek("saved"), undefined);
  gate.resolve();
  const lease = await next;
  assert.notEqual(lease.value, first.value);
  lease.release();
  await pool.closeAll();
});

test("detach happens before asynchronous teardown completes", async () => {
  let release!: () => void;
  let serial = 0;
  const pool = new SessionRuntimePool(
    () => ({ id: ++serial }),
    () => new Promise<void>(resolve => { release = resolve; }),
  );
  const previous = pool.get("same");
  const closing = pool.close("same");
  assert.notEqual(pool.get("same"), previous);
  release();
  await closing;
});

test("repeated close never creates or disposes extra resources", async () => {
  const { pool, disposed, count } = fixture();
  pool.get("session");
  await pool.close("session");
  await pool.close("session");
  await pool.closeAll();
  assert.equal(count(), 1);
  assert.deepEqual(disposed, [[1, "explicit"]]);
});

test("global shutdown clears all ownership even when disposal rejects", async () => {
  const pool = new SessionRuntimePool(() => ({}), async () => { throw Error("shutdown"); });
  pool.get("main");
  pool.get("plan");
  await pool.closeAll();
  assert.deepEqual(pool.values(), []);
});

test("closeIdle closes idle runtime but preserves leased or busy entry", async () => {
  let busy = true;
  const disposed: Array<[number, RuntimePoolCloseReason | undefined]> = [];
  let serial = 0;
  const pool = new SessionRuntimePool(() => ({ id: ++serial }),
    async (e, _key, reason) => { disposed.push([e.id, reason]); },
    { timeoutMs: 0, canDispose: () => !busy });

  // 1. leased entry
  const leased = pool.acquire();
  assert.equal(await pool.closeIdle(), false);
  assert.deepEqual(disposed, []);
  leased.release();

  // 2. busy entry
  assert.equal(await pool.closeIdle(), false);
  assert.deepEqual(disposed, []);

  // 3. idle entry
  busy = false;
  assert.equal(await pool.closeIdle(), true);
  assert.deepEqual(disposed, [[leased.value.id, "idle-sweep"]]);

  // 4. missing entry
  assert.equal(await pool.closeIdle("non-existent"), false);
});

test("acquiring active work does not spend an idle slot or evict a reusable runtime", async () => {
  let serial = 0;
  const closed: number[] = [];
  const pool = new SessionRuntimePool(() => ({ id: ++serial }), async entry => { closed.push(entry.id); },
    { timeoutMs: 0, maxIdleEntries: 1 });
  const idle = pool.get("idle");
  const active = pool.acquire("active");
  assert.equal(pool.peek("idle"), idle);
  assert.deepEqual(closed, []);
  active.release();
  assert.deepEqual(closed, [idle.id]);
  await pool.closeAll();
});

test("trimming a changed idle cap evicts the oldest detached entries and never a pinned owner", async () => {
  let cap = 0;
  const disposed: Array<[string | undefined, RuntimePoolCloseReason | undefined]> = [];
  const pool = new SessionRuntimePool(() => ({}), async (_entry, id, reason) => { disposed.push([id, reason]); },
    { timeoutMs: 0, maxIdleEntries: () => cap, isPinned: id => id === "parent" || id === "child" });
  const parent = pool.get("parent");
  pool.get("old-detached");
  const child = pool.get("child");
  const fresh = pool.get("new-detached");
  assert.deepEqual(disposed, [], "a zero cap disables capacity eviction");

  cap = 1;
  pool.trim();
  assert.deepEqual(disposed, [["old-detached", "idle-cap"]]);
  assert.deepEqual(pool.values(), [parent, child, fresh]);
  await pool.closeAll();
});

test("an idle pinned owner does not evict another session's runtime on its release", async () => {
  // OMP's advisor runs as a second session on the owner's host. With the
  // owner idle, each advisor release used to close the advisor's runtime,
  // cold-starting agy (and every MCP server) for every review.
  const disposed: Array<string | undefined> = [];
  const pool = new SessionRuntimePool(() => ({}), async (_entry, id) => { disposed.push(id); },
    { timeoutMs: 0, maxIdleEntries: 1, isPinned: id => id === "main" });
  pool.acquire("main").release();
  const advisor = pool.acquire("advisor");
  advisor.release();
  assert.deepEqual(disposed, []);
  assert.equal(pool.acquire("advisor").value, advisor.value, "the next review reuses the warm runtime");
  await pool.closeAll();
});

test("pinned owners still expire on idle timeout while get protects its returned unpinned entry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const disposed: Array<[string | undefined, RuntimePoolCloseReason | undefined]> = [];
  const pool = new SessionRuntimePool(() => ({}), async (_entry, id, reason) => { disposed.push([id, reason]); },
    { timeoutMs: 1000, maxIdleEntries: 1, isPinned: id => id === "main" });
  const main = pool.get("main");
  pool.get("older");
  const fresh = pool.get("fresh");
  assert.deepEqual(disposed, [["older", "idle-cap"]]);
  assert.equal(pool.peek("main"), main);
  assert.equal(pool.peek("fresh"), fresh);

  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.deepEqual(disposed, [["older", "idle-cap"], ["main", "idle-timeout"], ["fresh", "idle-timeout"]]);
  await pool.closeAll();
});

test("closeAll rejects acquisition until teardown completes, then the pool is reusable", async () => {
  const gate = Promise.withResolvers<void>();
  let created = 0;
  const pool = new SessionRuntimePool(() => ({ id: ++created }), () => gate.promise);
  pool.get("entry");
  const closing = pool.closeAll();
  assert.throws(() => pool.get("new"), /closing/);
  assert.throws(() => pool.acquire("new"), /closing/);
  gate.resolve();
  await closing;
  assert.deepEqual(pool.values(), []);
  assert.equal(pool.get("new").id, 2);
  await pool.closeAll();
});

test("concurrent global shutdowns both wait for teardown", async () => {
  const gate = Promise.withResolvers<void>();
  const pool = new SessionRuntimePool(() => ({}), () => gate.promise);
  pool.get("entry");
  const first = pool.closeAll();
  let done = false;
  const second = pool.closeAll().then(() => { done = true; });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(done, false);
  gate.resolve();
  await Promise.all([first, second]);
});
