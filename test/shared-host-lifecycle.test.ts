import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { MARKER, type OmpCommandContext } from "../extension/auth-sync.ts";
import { Diagnostics } from "../extension/diagnostics.ts";
import { AcpSessionStore, AntigravityRuntime, SessionCleanup } from "../extension/runtime.mjs";
import { sharedHostFixture } from "./fixtures/shared-host.ts";

type Fixture = Awaited<ReturnType<typeof sharedHostFixture>>;
type Host = Awaited<ReturnType<Fixture["attach"]>>;
type Connection = Fixture["connections"][number];

const providerId = "antigravity-acp-provider";
const noId = (host: Host) => host.event("session_shutdown", {}, { ui: host.context.ui });

async function turn(f: Fixture, host: Host, text: string, routingId?: string): Promise<Connection> {
  const counts = new Map(f.connections.map(connection => [connection, connection.prompts.length]));
  await host.turn(text, routingId);
  const prompted = f.connections.filter(connection => connection.prompts.length > (counts.get(connection) ?? 0));
  assert.equal(prompted.length, 1, "the real adapter dispatched the turn to exactly one ACP connection");
  return prompted[0]!;
}

function closeGate(connection: Connection) {
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  connection.onClose = async () => { entered.resolve(); await gate.promise; };
  return { entered: entered.promise, release: gate.resolve };
}

function closeReasons(t: TestContext) {
  const record = t.mock.method(Diagnostics.prototype, "record");
  return () => record.mock.calls.map(call => call.arguments[0])
    .filter(stage => stage.startsWith("lifecycle.close.")).map(stage => stage.slice("lifecycle.close.".length));
}

function credentialsFixture() {
  let marker: { refresh: string } | undefined = { refresh: MARKER };
  const listeners = new Set<() => void>();
  const reads = new Set<string>();
  const signalGeneration = () => { for (const notify of listeners) notify(); };
  return {
    reads,
    signalGeneration,
    get marker() { return marker; },
    context(host: Host, label: string): OmpCommandContext {
      return { ...host.context, modelRegistry: { authStorage: { credentials: {
        getOAuth(provider) {
          assert.equal(provider, providerId);
          reads.add(label);
          return marker;
        },
        async remove(provider) {
          assert.equal(provider, providerId);
          marker = undefined;
          signalGeneration();
        },
        onGeneration(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      } } } };
    },
  };
}

test("no-ID child shutdown forgets both /fresh identities without closing a shared parent identity", async t => {
  const f = await sharedHostFixture(t);
  const reasons = closeReasons(t);
  const stop = t.mock.method(SessionCleanup.prototype, "stop");
  const trackSource = t.mock.method(SessionCleanup.prototype, "trackSource");
  const parent = await f.attach("parent"), child = await f.attach("child");
  const parentAcp = await turn(f, parent, "parent before child /fresh");
  await parent.event("agent_end");
  const previousAcp = await turn(f, child, "child before /fresh");
  await child.event("agent_end");

  child.owner.get(providerId)!.close(); // /fresh replaces the provider scope, not the journal header.
  const freshAcp = await turn(f, child, "child after /fresh", "child-fresh");
  await child.event("agent_end");
  assert.equal(trackSource.mock.calls.at(-1)?.arguments[0], "child-fresh", "the child's journal now points to the rotated route");
  assert.notEqual(previousAcp.sessionId, freshAcp.sessionId);
  assert.equal(previousAcp.closed, true);
  assert.equal(freshAcp.closed, false);

  await child.event("agent_end", {}, { ui: child.context.ui, sessionManager: { getSessionId: () => "parent" } });
  await noId(child);
  assert.equal(freshAcp.closed, true, "the rotated route cannot survive its host's shutdown");
  assert.equal(parentAcp.closed, false, "the surviving host still owns the shared transcript ID");
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(await turn(f, parent, "parent after child shutdown"), parentAcp);
  assert.deepEqual(reasons(), ["scope-close", "session-shutdown", "session-shutdown"]);

  await child.event("session_start", {}, { ui: child.context.ui, sessionManager: { getSessionId: () => "child-next" } });
  const beforeSecondShutdown = reasons().length;
  await noId(child);
  assert.deepEqual(reasons().slice(beforeSecondShutdown), ["session-shutdown"], "a re-entered host no longer owns its former transcript IDs");
  const resumed = await f.attach("child");
  await resumed.event("session_start");
  assert.equal(trackSource.mock.calls.at(-1)?.arguments[0], "child", "a future host must not resolve the forgotten alias");
});

test("no-ID child shutdown trims surplus idle runtimes but retains the surviving host's current session", async t => {
  const f = await sharedHostFixture(t);
  const reasons = closeReasons(t);
  const parent = await f.attach("parent"), child = await f.attach("child");
  const parentAcp = await turn(f, parent, "pinned parent");
  await parent.event("agent_end");
  const olderStaleAcp = await turn(f, parent, "oldest idle runtime from a previous route", "previous-route-1");
  const newerStaleAcp = await turn(f, parent, "newer idle runtime from a previous route", "previous-route-2");
  assert.equal(olderStaleAcp.closed, false);
  assert.equal(newerStaleAcp.closed, false);

  await noId(child);
  assert.deepEqual(reasons(), ["idle-evict"]);
  await olderStaleAcp.exit.promise;
  assert.equal(newerStaleAcp.closed, false);
  assert.equal(await turn(f, parent, "pinned parent after pool trim"), parentAcp);
});

test("a pinned host session keeps a second non-owner session warm on the same host across turns", async t => {
  const f = await sharedHostFixture(t);
  const reasons = closeReasons(t);
  const parent = await f.attach("parent");
  const parentAcp = await turn(f, parent, "pinned parent");
  await parent.event("agent_end");

  const advisorAcp = await turn(f, parent, "first advisor review", "advisor");
  assert.equal(advisorAcp.closed, false);
  assert.deepEqual(reasons(), []);
  assert.equal(await turn(f, parent, "second advisor review", "advisor"), advisorAcp);
  assert.equal(await turn(f, parent, "parent after advisor reviews"), parentAcp);
  assert.deepEqual(reasons(), []);
});

test("a last host's no-ID shutdown evicts its engine before a concurrent attach", { timeout: 5000 }, async t => {
  const f = await sharedHostFixture(t);
  const stop = t.mock.method(SessionCleanup.prototype, "stop");
  const parent = await f.attach("parent"), child = await f.attach("child");
  const retiring = await turn(f, parent, "retiring generation");
  await child.event("session_shutdown");
  const originalStream = f.latest().streamSimple;
  const gate = closeGate(retiring);
  const closing = noId(parent);
  void closing.catch(() => {});
  try {
    const newcomer = await f.attach("replacement");
    await gate.entered;
    const replacementStream = f.latest().streamSimple;
    assert.notEqual(replacementStream, originalStream, "the new host cannot register an engine still draining its old pool");
    const live = await turn(f, newcomer, "replacement turn while old close is blocked");
    assert.equal(retiring.closed, false);
    assert.notEqual(live.sessionId, retiring.sessionId);

    gate.release();
    await closing;
    assert.equal(stop.mock.callCount(), 1, "the old generation still finishes cleanup");
    await f.attach("later");
    assert.equal(f.latest().streamSimple, replacementStream, "late finalization cannot evict the replacement engine");
    assert.equal(await turn(f, newcomer, "replacement turn after old finalization"), live);
  } finally {
    gate.release();
    await closing;
  }
});

test("a last scoped shutdown keeps the engine when a host attaches during teardown", { timeout: 5000 }, async t => {
  const f = await sharedHostFixture(t);
  const stop = t.mock.method(SessionCleanup.prototype, "stop");
  const parent = await f.attach("parent");
  const retiring = await turn(f, parent, "scoped runtime being retired");
  const originalStream = f.latest().streamSimple;
  const gate = closeGate(retiring);
  const closing = parent.event("session_shutdown");
  void closing.catch(() => {});
  try {
    await gate.entered;
    const newcomer = await f.attach("replacement");
    assert.equal(f.latest().streamSimple, originalStream);
    gate.release();
    await closing; // Leave the pool empty until after shutdown's post-await recheck.
    assert.equal(stop.mock.callCount(), 0, "an attached host needs its cleanup scheduler even before its first turn");
    await f.attach("later");
    assert.equal(f.latest().streamSimple, originalStream, "the completed shutdown must not evict an engine with surviving hosts");
    const current = await turn(f, newcomer, "new host after scoped teardown");
    assert.notEqual(current.sessionId, retiring.sessionId);
  } finally {
    gate.release();
    await closing;
  }
});

test("a last scoped shutdown with no concurrent attach stops cleanup and retires the engine", async t => {
  const f = await sharedHostFixture(t);
  const stop = t.mock.method(SessionCleanup.prototype, "stop");
  const parent = await f.attach("parent");
  const retiring = await turn(f, parent, "last scoped runtime");
  const originalStream = f.latest().streamSimple;
  await parent.event("session_shutdown");
  assert.equal(retiring.closed, true);
  assert.equal(stop.mock.callCount(), 1);
  const newcomer = await f.attach("replacement");
  assert.notEqual(f.latest().streamSimple, originalStream);
  const current = await turn(f, newcomer, "turn after final scoped shutdown");
  assert.notEqual(current.sessionId, retiring.sessionId);
});

test("a child's model switch and detach leave the parent's standby warm until it also switches", { timeout: 5000 }, async t => {
  const f = await sharedHostFixture(t);
  const parent = await f.attach("parent", { shared: true, warmup: true });
  const child = await f.attach("child", { shared: true, warmup: true });
  const creating = f.nextConnection();
  await parent.event("model_select", { provider: providerId });
  const standby = await creating;
  await setImmediate(); // Let the initialized connection publish as a standby.
  assert.equal(standby.newSessions, 0);

  await child.event("model_select", { provider: "openai" });
  await setImmediate();
  assert.equal(standby.closed, false, "the parent still has Antigravity selected");
  await noId(child);
  assert.equal(standby.closed, false, "detaching a non-final host must not stop warmup");

  await parent.event("model_select", { provider: "openai" });
  await standby.exit.promise;
  assert.equal(standby.closed, true);
});

test("credential callbacks use the surviving host after repeated child contexts and a child command", async t => {
  const f = await sharedHostFixture(t);
  const parent = await f.attach("parent"), child = await f.attach("child");
  const creds = credentialsFixture();
  await parent.event("session_start", {}, creds.context(parent, "parent start"));
  await child.event("session_start", {}, creds.context(child, "child first start"));
  await child.event("session_start", {}, creds.context(child, "child second start"));
  await child.command("status", creds.context(child, "child status"));
  assert.match(child.notices.at(-1)!, /Antigravity ACP \(OMP adapter\)/);

  creds.reads.clear();
  creds.signalGeneration();
  assert.deepEqual(creds.reads, new Set(["child status"]));
  await child.event("session_shutdown", {}, creds.context(child, "child shutdown"));
  creds.reads.clear();
  creds.signalGeneration();
  assert.deepEqual(creds.reads, new Set(["parent start"]), "the child can no longer supply credentials after shutdown");
});

test("a child's explicit logout drains both runtimes and updates all hosts without evicting the engine", async t => {
  const f = await sharedHostFixture(t);
  const reasons = closeReasons(t);
  const parent = await f.attach("parent"), child = await f.attach("child");
  const creds = credentialsFixture();
  const childContext = creds.context(child, "child logout/login");
  await parent.event("session_start", {}, creds.context(parent, "parent start"));
  await child.event("session_start", {}, creds.context(child, "child start"));
  const parentAcp = await turn(f, parent, "parent before logout");
  const childAcp = await turn(f, child, "child before logout");
  assert.notEqual(parentAcp.sessionId, childAcp.sessionId);
  assert.equal(parent.registrations.at(-1)?.apiKey, MARKER);
  assert.equal(child.registrations.at(-1)?.apiKey, MARKER);

  await child.command("logout", childContext);
  assert.equal(creds.marker, undefined);
  assert.equal(parentAcp.closed, true);
  assert.equal(childAcp.closed, true);
  assert.equal(parent.registrations.at(-1)?.apiKey, undefined);
  assert.equal(child.registrations.at(-1)?.apiKey, undefined);
  assert.deepEqual(reasons(), ["pool-close", "pool-close"]);
  const newcomer = await f.attach("later");
  assert.equal(newcomer.registrations.at(-1)?.apiKey, undefined, "attach must reuse the logged-out engine state");

  await child.command("login", childContext);
  assert.deepEqual(f.connections.flatMap(connection => connection.authentications), ["oauth-personal"]);
  for (const host of [parent, child, newcomer]) assert.equal(host.registrations.at(-1)?.apiKey, MARKER);
});

test("scoped runtime close failures preserve their exact rejection after finalization; full-pool close settles", async t => {
  const f = await sharedHostFixture(t);
  const events: string[] = [];
  const close = AntigravityRuntime.prototype.close;
  const flush = AcpSessionStore.prototype.flush;
  const flushNotes = SessionCleanup.prototype.flushStoreNotes;
  const stop = SessionCleanup.prototype.stop;
  let failClose: Error | undefined;
  t.mock.method(AntigravityRuntime.prototype, "close", async function (this: AntigravityRuntime) {
    const error = failClose;
    failClose = undefined;
    await close.call(this);
    if (error) { events.push("close failed"); throw error; }
  });
  t.mock.method(AcpSessionStore.prototype, "flush", async function (this: AcpSessionStore) {
    await flush.call(this);
    events.push("store flushed");
  });
  t.mock.method(SessionCleanup.prototype, "flushStoreNotes", async function (this: SessionCleanup) {
    await flushNotes.call(this);
    events.push("notes flushed");
  });
  t.mock.method(SessionCleanup.prototype, "stop", async function (this: SessionCleanup) {
    await stop.call(this);
    events.push("cleanup stopped");
  });
  function assertFinalized(stopped: boolean) {
    const failed = events.indexOf("close failed");
    assert.notEqual(failed, -1, "shutdown must reach the injected runtime rejection");
    const finalized = events.slice(failed + 1);
    assert.ok(finalized.includes("store flushed"), "session-store flush must finish after the close failure");
    assert.ok(finalized.includes("notes flushed"), "cleanup notes must flush after the close failure");
    assert.equal(finalized.includes("cleanup stopped"), stopped);
  }
  const parent = await f.attach("parent"), child = await f.attach("child");
  const parentAcp = await turn(f, parent, "parent before runtime failure");
  const childAcp = await turn(f, child, "child before runtime failure");

  const childError = new Error("child runtime teardown failed");
  failClose = childError;
  await assert.rejects(child.event("session_shutdown"), error => error === childError);
  assertFinalized(false);
  assert.equal(childAcp.closed, true);
  assert.equal(await turn(f, parent, "parent after child runtime failure"), parentAcp);

  events.length = 0;
  const parentError = new Error("parent runtime teardown failed");
  failClose = parentError;
  await assert.rejects(parent.event("session_shutdown"), error => error === parentError);
  assertFinalized(true);
  assert.equal(parentAcp.closed, true);

  const replacement = await f.attach("replacement");
  const replacementAcp = await turn(f, replacement, "runtime before draining full pool");
  events.length = 0;
  failClose = new Error("runtime teardown failed while draining pool");
  await noId(replacement);
  assertFinalized(true);
  assert.equal(replacementAcp.closed, true);
});
