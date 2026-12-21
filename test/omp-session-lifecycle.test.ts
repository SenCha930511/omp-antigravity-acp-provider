import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message } from "@earendil-works/pi-ai";
import { OmpSessionLifecycle, type LifecycleCloseEvent, type OmpProviderSessionState, type ServerManagedSessionMark } from "../extension/omp-session-lifecycle.ts";
import type { RuntimePoolCloseReason } from "../extension/runtime-pool.ts";
import { toolDeclarations, normalizeOmpSystemDeltas } from "../extension/omp-context.ts";
import { Type } from "../extension/runtime.mjs";
import { messageFingerprint } from "../extension/runtime/history-boundary.ts";
import { ownerRoutingId, resolveSessionRoute, sessionOwnerId } from "../extension/runtime/routing.ts";
import { TranscriptRouting } from "../extension/transcript-routing.ts";

function fixture(ownerOf?: (id: string | undefined) => string | undefined, onClose?: (event: LifecycleCloseEvent) => void) {
  const bundles = new Map<string | undefined, object>(), closed: Array<string | undefined> = [];
  const gates = new Map<string | undefined, Promise<void>>();
  const released: Array<string | undefined> = [], releaseGates = new Map<string | undefined, Promise<void>>();
  const closeEvents: LifecycleCloseEvent[] = [];
  const lifecycle = new OmpSessionLifecycle(async id => {
    const bundle = bundles.get(id);
    if (!bundle) return;
    bundles.delete(id); closed.push(id);
    await lifecycle.disposeRuntime(id, bundle, () => gates.get(id) ?? Promise.resolve());
  }, async id => { released.push(id); await releaseGates.get(id); }, ownerOf, event => {
    closeEvents.push(event);
    onClose?.(event);
  }, (_id, modelId, retained) => retained?.catalogModelId === modelId && retained.cwd === "/workspace" && retained.wireMode === "yolo");
  const scope = () => new Map<string, OmpProviderSessionState>();
  function bind(id: string, host: Map<string, OmpProviderSessionState>) {
    const ticket = lifecycle.capture(id, host), bundle = {};
    bundles.set(id, bundle); lifecycle.attach(ticket, bundle); lifecycle.finish(ticket);
    return ticket;
  }
  return { lifecycle, bundles, closed, released, gates, releaseGates, scope, bind, closeEvents };
}

test("OMP closing a planning scope cannot close the main scope or its provider identity", async () => {
  const f = fixture(), main = f.scope(), plan = f.scope();
  f.bind("main", main); f.bind("plan", plan);
  plan.get("antigravity-acp-provider")!.close();
  assert.deepEqual(f.closed, ["plan"]);
  const request = f.lifecycle.capture("main", main);
  await f.lifecycle.ready(request); f.lifecycle.finish(request);
  assert.ok(f.bundles.has("main"));
  await f.lifecycle.closeAll();
});

test("OMP /fresh closes old deferred work; a same-id replacement waits for teardown before dispatch", async () => {
  const f = fixture(), scope = f.scope(), gate = Promise.withResolvers<void>();
  f.bind("same-routing-id", scope);
  const old = f.lifecycle.capture("same-routing-id", scope);
  f.gates.set("same-routing-id", gate.promise);
  scope.get("antigravity-acp-provider")!.close();
  const rejected = assert.rejects(f.lifecycle.ready(old), /closed before ACP dispatch/);
  let replacedOwner: OmpProviderSessionState | undefined;
  const next = f.lifecycle.capture("same-routing-id", scope, previous => { replacedOwner = previous; });
  assert.equal(replacedOwner, old.scope, "replacement reports the actual closed owner scope");
  assert.notEqual(next.scope, old.scope, "the candidate belongs to a new owner generation");
  let ready = false;
  const waiting = f.lifecycle.ready(next).then(() => { ready = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(ready, false);
  gate.resolve(); await Promise.all([rejected, waiting]);
  f.lifecycle.finish(old); f.lifecycle.finish(next);
  assert.deepEqual(f.closed, ["same-routing-id"]);
  assert.deepEqual(f.closeEvents, [{ reason: "scope-close", hasRoutingId: true, released: false, sharedOwner: false }]);
});

test("idle eviction during preparation preserves the next request and waits for its predecessor", async () => {
  const f = fixture(), scope = f.scope(), gate = Promise.withResolvers<void>();
  f.bind("idle", scope);
  const waiting = f.lifecycle.capture("idle", scope), old = f.bundles.get("idle")!;
  f.bundles.delete("idle");
  const eviction = f.lifecycle.disposeRuntime("idle", old, () => gate.promise);
  let ready = false;
  const restoring = f.lifecycle.ready(waiting).then(() => { ready = true; });
  await Promise.resolve(); await Promise.resolve(); assert.equal(ready, false);
  gate.resolve(); await Promise.all([eviction, restoring]);
  const replacement = {}; f.bundles.set("idle", replacement);
  f.lifecycle.attach(waiting, replacement); f.lifecycle.finish(waiting);
  scope.get("antigravity-acp-provider")!.close();
  assert.deepEqual(f.closed, ["idle"], "The scope still owns the replacement after eviction");
  await f.lifecycle.closeAll();
  assert.deepEqual(f.closeEvents.map(event => event.reason), ["idle-evict", "scope-close"]);
});

test("releaseSession retires only the side request and failed preparation retains no lifecycle ownership", async () => {
  const f = fixture(), scope = f.scope();
  f.bind("main", scope); f.bind("main:side:1", scope);
  scope.get("antigravity-acp-provider")!.releaseSession!("main:side:1");
  assert.deepEqual(f.closed, ["main:side:1"]);
  for (let i = 0; i < 32; i++) f.lifecycle.finish(f.lifecycle.capture(`failed-${i}`, scope));
  scope.get("antigravity-acp-provider")!.close();
  assert.deepEqual(f.closed, ["main:side:1", "main"]);
  await f.lifecycle.closeAll();
});

test("releasing a side routing id keeps the parent-owned shadow runtime and its bundle alive", async () => {
  const f = fixture(ownerRoutingId), scope = f.scope();
  f.bind("main", scope); f.bind("main:side:1", scope);
  scope.get("antigravity-acp-provider")!.releaseSession!("main:side:1");
  assert.deepEqual(f.closed, [], "a one-shot release must not tear the parent runtime down");
  for (let i = 0; i < 8 && !f.released.length; i++) await Promise.resolve();
  assert.deepEqual(f.released, ["main:side:1"], "only the released id's mapping is retired");
  assert.ok(f.bundles.has("main"), "the parent bundle still owns the warm shadow");
  assert.deepEqual(f.closeEvents, [{ reason: "session-release", hasRoutingId: true, released: true, sharedOwner: true }]);

  // A later one-shot id resolves to the same parent owner and dispatches warm.
  const next = f.lifecycle.capture("main:side:2", scope);
  await f.lifecycle.ready(next);
  assert.ok(f.bundles.has("main"));
  f.lifecycle.finish(next);

  scope.get("antigravity-acp-provider")!.close();
  assert.deepEqual(f.closed, ["main"], "parent teardown closes the owner runtime exactly once");
  await f.lifecycle.closeAll();
});

test("global shutdown also closes a provider identity with no initialized runtime", async () => {
  const f = fixture(), ticket = f.lifecycle.capture("preparing", f.scope());
  await f.lifecycle.closeAll();
  await assert.rejects(f.lifecycle.ready(ticket), /closed before ACP dispatch/);
  f.lifecycle.finish(ticket);
});

test("final side release waits for process exit and mapping cleanup before a reused routing ID dispatches", async () => {
  const f = fixture(), scope = f.scope(), exit = Promise.withResolvers<void>(), cleanup = Promise.withResolvers<void>();
  f.bind("main", scope); f.bind("side", scope);
  f.gates.set("side", exit.promise); f.releaseGates.set("side", cleanup.promise);
  scope.get("antigravity-acp-provider")!.releaseSession!("side");
  assert.deepEqual(f.released, []);
  const next = f.lifecycle.capture("side", scope); let ready = false;
  const waiting = f.lifecycle.ready(next).then(() => { ready = true; });
  exit.resolve();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(f.released, ["side"]); assert.equal(ready, false);
  cleanup.resolve(); await waiting; f.lifecycle.finish(next);
  assert.ok(f.bundles.has("main"));
  await f.lifecycle.closeAll(); assert.deepEqual(f.released, ["side"], "Ordinary shutdown must preserve saved mappings");
});

test("final release still retires saved state after idle eviction, and another scope cannot release it", async () => {
  const f = fixture(), scope = f.scope(), stranger = f.scope();
  f.bind("side", scope); f.bind("other", stranger);
  const bundle = f.bundles.get("side")!; f.bundles.delete("side");
  await f.lifecycle.disposeRuntime("side", bundle, async () => {});
  stranger.get("antigravity-acp-provider")!.releaseSession!("side");
  await Promise.resolve(); assert.deepEqual(f.released, []);
  scope.get("antigravity-acp-provider")!.releaseSession!("side");
  await f.lifecycle.closeAll(); assert.deepEqual(f.released, ["side"]);
});

test("reloading the adapter closes the prior generation and waits before dispatching its replacement", async () => {
  const old = fixture(), next = fixture(), scope = old.scope(), gate = Promise.withResolvers<void>();
  old.bind("same-id", scope); old.gates.set("same-id", gate.promise);
  const replacement = next.lifecycle.capture("same-id", scope);
  assert.deepEqual(old.closed, ["same-id"]);
  assert.deepEqual(next.closeEvents, [{ reason: "owner-replaced", hasRoutingId: true, released: false, sharedOwner: false }]);
  assert.deepEqual(old.closeEvents.map(event => event.reason), ["scope-close"]);
  let ready = false;
  const waiting = next.lifecycle.ready(replacement).then(() => { ready = true; });
  await Promise.resolve(); await Promise.resolve(); assert.equal(ready, false);
  gate.resolve(); await waiting;
  next.lifecycle.finish(replacement);
  await Promise.all([old.lifecycle.closeAll(), next.lifecycle.closeAll()]);
});

test("waitClosing awaits synchronous scope.close teardowns from previously visited sessions", async () => {
  const f = fixture(), scope = f.scope(), gate = Promise.withResolvers<void>();
  f.bind("session-a", scope); f.bind("session-b", scope); f.gates.set("session-a", gate.promise);
  void scope.get("antigravity-acp-provider")!.close();
  let drained = false;
  const waiting = f.lifecycle.waitClosing().then(() => { drained = true; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(drained, false);
  gate.resolve(); await waiting;
  assert.equal(drained, true);
});

test("normalization reuses ordinary message arrays and only allocates for system deltas", () => {
  const messages = [{ role: "user", content: "question" }, { role: "assistant", content: "answer" }, null, "raw"];
  assert.equal(normalizeOmpSystemDeltas(messages), messages);
  const withSystem = [...messages, { role: "system", content: "rules", toolsAdded: [{ name: "read", host: {} }] }];
  const normalized = normalizeOmpSystemDeltas(withSystem);
  assert.notEqual(normalized, withSystem);
  assert.equal(normalized[0], messages[0]);
  assert.deepEqual(normalized.at(-1), { role: "system", content: "rules", toolsAdded: [{ name: "read", description: undefined, parameters: undefined }] });
});

test("OMP tool host state and cycles cannot change accepted history, but schema changes still do", () => {
  const host: { requests: number; self?: object } = { requests: 1 }; host.self = host;
  const tool = { name: "read", description: "read", parameters: Type.Object({ path: Type.String() }), host };
  const messages: Message[] = [{ role: "system", content: "rules", timestamp: 1, toolsAdded: [tool] }];
  const fingerprint = () => messageFingerprint(normalizeOmpSystemDeltas(messages)[0]);
  const initial = fingerprint(); host.requests++;
  assert.equal(fingerprint(), initial);
  Object.assign(tool.parameters.properties.path, { description: "changed schema" });
  assert.notEqual(fingerprint(), initial);
  assert.deepEqual(Object.keys(toolDeclarations([tool])[0]), ["name", "description", "parameters"]);
});

test("a failed runtime teardown still releases the one-shot registration", async () => {
  const f = fixture(), scope = f.scope();
  f.bind("sid", scope);
  const gate = Promise.withResolvers<void>();
  f.gates.set("sid", gate.promise);
  const closing = f.lifecycle.closeSession("sid", true);
  gate.reject(new Error("synthetic teardown failure"));
  await assert.rejects(closing, /synthetic teardown failure/);
  assert.deepEqual(f.released, ["sid"], "unbinding must not depend on teardown success");
});

test("a rejected predecessor cannot release the next disposal guard before its own teardown settles", async () => {
  const f = fixture(), nextTeardown = Promise.withResolvers<void>();
  f.bind("sid", f.scope());
  const original = new Error("original close failure");
  f.gates.set("sid", Promise.reject(original));
  const previous = f.lifecycle.closeSession("sid");
  void previous.catch(() => {});
  const disposed = f.lifecycle.disposeRuntime("sid", {}, () => nextTeardown.promise);
  let drained = false;
  const waiting = f.lifecycle.waitClosing().finally(() => { drained = true; });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(drained, false, "cleanup waits for the next disposal despite an older rejection");
  nextTeardown.resolve();
  await waiting;
  const [result] = await Promise.allSettled([disposed]);
  assert.equal(result.status, "rejected");
  if (result.status === "rejected") assert.equal(result.reason, original);
});

test("a release failure does not mask the original close failure", async () => {
  const f = fixture(), scope = f.scope();
  f.bind("sid", scope);
  const original = new Error("original close failure");
  f.gates.set("sid", Promise.reject(original));
  f.releaseGates.set("sid", Promise.reject(new Error("release failure")));
  const closing = f.lifecycle.closeSession("sid", true);
  await assert.rejects(closing, error => error === original);
  assert.deepEqual(f.released, ["sid"]);
});

test("scoped shutdown and a settled global drain each report only the initiating close", async () => {
  const f = fixture();
  f.bind("scoped", f.scope()); f.bind("drained", f.scope());
  await f.lifecycle.closeSession("scoped");
  const exit = Promise.withResolvers<void>();
  f.gates.set("drained", exit.promise);
  const closing = f.lifecycle.closeAll();
  exit.reject(new Error("runtime teardown failed while draining the pool"));
  await closing;
  assert.deepEqual(f.closed, ["scoped", "drained"]);
  assert.deepEqual(f.closeEvents.map(event => event.reason), ["session-shutdown", "pool-close"]);
});

test("unticketed runtime disposal reports the close that initiated it without exposing its routing id", async () => {
  const cases: Array<[RuntimePoolCloseReason, LifecycleCloseEvent["reason"]]> = [
    ["idle-timeout", "idle-evict"],
    ["idle-cap", "idle-evict"],
    ["idle-sweep", "session-shutdown"],
    ["explicit", "session-shutdown"],
    ["pool-close", "pool-close"],
  ];
  for (const [poolReason, reason] of cases) {
    const f = fixture();
    await f.lifecycle.disposeRuntime("private-routing-id", {}, async () => {}, poolReason);
    assert.deepEqual(f.closeEvents, [{ reason, hasRoutingId: true, released: false, sharedOwner: false }]);
  }
});

test("a failing close observer cannot block disposal or replace the scoped teardown rejection", async () => {
  const f = fixture(undefined, () => { throw new Error("observer failed"); });
  f.bind("sid", f.scope());
  const original = new Error("original runtime close failure");
  const exit = Promise.withResolvers<void>();
  f.gates.set("sid", exit.promise);
  const closing = f.lifecycle.closeSession("sid");
  exit.reject(original);
  await assert.rejects(closing, error => error === original);
  assert.deepEqual(f.closed, ["sid"]);
  assert.deepEqual(f.closeEvents.map(event => event.reason), ["session-shutdown"]);
});

test("even a mixed side/compaction ID is admitted and retired under its own routing owner", async () => {
  const f = fixture(ownerRoutingId), main = f.scope();
  const id = "main:side:foo:compact:summary";
  for (const summary of [id, "main:compact:summary:prefix", "compact:summary"]) {
    assert.deepEqual(resolveSessionRoute(summary, "main"), { kind: "main", routingId: summary });
    assert.equal(sessionOwnerId(summary, "main"), summary);
    assert.equal(ownerRoutingId(summary), summary);
  }
  f.bind("main", main);
  const releasing = f.scope(), closing = f.scope();
  f.bind(id, releasing).scope.releaseSession!(id);
  await f.lifecycle.waitClosing();
  assert.deepEqual(f.released, [id]);
  assert.deepEqual(f.closed, [id]);
  assert.ok(f.bundles.has("main"));

  f.bind(id, closing).scope.close();
  await f.lifecycle.waitClosing();
  assert.deepEqual(f.released, [id], "ordinary scope close preserves saved mappings");
  assert.deepEqual(f.closed, [id, id]);
  assert.ok(f.bundles.has("main"));
  await f.lifecycle.closeAll();
});

for (const rotateTwice of [false, true]) {
  test(`compaction summary cannot claim the transcript across ${rotateTwice ? "repeated" : "one"} /fresh rotation`, async () => {
    const f = fixture(ownerRoutingId), host = f.scope(), routing = new TranscriptRouting();
    function dispatch(id: string, foreground: boolean) {
      let predecessor: OmpProviderSessionState | undefined;
      const ticket = f.lifecycle.capture(id, host, previous => { predecessor = previous; }, { foreground });
      routing.noteStream(id, ticket.scope, predecessor);
      f.bundles.set(id, {});
      f.lifecycle.attach(ticket, f.bundles.get(id)!);
      f.lifecycle.finish(ticket);
      return ticket.scope;
    }
    const old = dispatch("header", true);
    assert.equal(routing.take("header", "chat.jsonl"), "header");
    old.close();
    const temporary = dispatch("header:compact:summary", false);
    temporary.releaseSession!("header:compact:summary");
    await f.lifecycle.waitClosing();
    if (rotateTwice) temporary.close();
    const foreground = dispatch("rotated", true);
    assert.equal(routing.take("header", "chat.jsonl"), "rotated");
    assert.equal(routing.ownerOfTranscript("header"), foreground);
    await f.lifecycle.closeSession(routing.forget("header", "chat.jsonl"));
    assert.deepEqual(f.closed, ["header", "header:compact:summary", "rotated"]);
    assert.deepEqual(f.released, ["header:compact:summary"]);
  });
}

const serverModel = { api: "antigravity-acp-provider", provider: "antigravity-acp-provider", id: "server" };
const query = { model: serverModel, sessionId: "main" };
const mark = (lastActive = Date.now()): ServerManagedSessionMark =>
  ({ lastActive, catalogModelId: "server", cwd: "/workspace", wireMode: "yolo",
    acpSessionId: "acp-main", generation: 1, navigationEpoch: 0 });

test("only the owning scope can publish or clear a retained session mark", async () => {
  const f = fixture(), ticket = f.bind("main", f.scope()), other = f.bind("other", f.scope());
  const continuity = f.lifecycle.continuity(ticket), unrelated = f.lifecycle.continuity(other);
  const managed = () => ticket.scope.managesServerContext!(query);
  unrelated.setServerManagedMark("main", mark());
  assert.equal(managed(), false);
  continuity.setServerManagedMark("main", { ...mark(), navigationEpoch: 1 });
  assert.equal(managed(), false, "a publication for a different navigation must not establish occupancy");
  continuity.setServerManagedMark("main", mark());
  unrelated.clearServerManagedMark("main");
  assert.equal(managed(), true);
  assert.equal(other.scope.managesServerContext!(query), false);
  continuity.clearServerManagedMark("main");
  assert.equal(managed(), false);

  continuity.setServerManagedMark("main", mark());
  f.lifecycle.clearServerManagedMark("main");
  assert.equal(managed(), false);
  continuity.setServerManagedMark("main", mark());
  unrelated.setServerManagedMark("other", mark());
  f.lifecycle.clearAllServerManagedMarks();
  assert.equal(managed(), false);
  assert.equal(other.scope.managesServerContext!({ ...query, sessionId: "other" }), false);
  await f.lifecycle.closeAll();
});

test("idle retention checks TTL synchronously and cannot be claimed by a foreign model or routing scope", async () => {
  const f = fixture(), host = f.scope(), ticket = f.bind("main", host);
  const continuity = f.lifecycle.continuity(ticket);
  const managed = (input = query) => ticket.scope.managesServerContext!(input);
  const publication = mark();
  continuity.setServerManagedMark("main", publication);
  const bundle = f.bundles.get("main")!; f.bundles.delete("main");
  await f.lifecycle.disposeRuntime("main", bundle, async () => {}, "idle-cap");
  assert.equal(managed(), true);
  assert.equal(managed({ ...query, model: { ...serverModel, id: "another-model" } }), false);
  assert.equal(managed({ ...query, model: { ...serverModel, api: "other-api" } }), false);
  assert.equal(managed({ ...query, model: { ...serverModel, provider: "other-provider" } }), false);
  for (const sessionId of ["main:side:short", "main:compact:short"]) {
    const excluded = f.bind(sessionId, host);
    f.lifecycle.continuity(excluded).setServerManagedMark(sessionId, mark());
    assert.equal(managed({ ...query, sessionId }), false);
  }
  const unrelated = f.bind("other", f.scope());
  assert.equal(unrelated.scope.managesServerContext!(query), false);

  const clock = Date.now;
  try {
    Date.now = () => publication.lastActive + 30 * 24 * 60 * 60_000 + 1;
    assert.equal(managed(), false, "an expired checkpoint fails closed without a store read");
  } finally { Date.now = clock; }
  assert.equal(managed(), false, "an expired mark is discarded, not revived by the clock");
  await f.lifecycle.closeAll();
});

test("navigation invalidates retained occupancy even after idle eviction and discards stale publishers", async () => {
  const f = fixture(), host = f.scope(), initial = f.bind("main", host);
  const journal = { token: {}, manager: {}, isCurrent: () => true };
  const managed = () => initial.scope.managesServerContext!(query);
  const before = f.lifecycle.continuity(initial);
  before.setServerManagedMark("main", mark());
  const bundle = f.bundles.get("main")!;
  f.bundles.delete("main");
  await f.lifecycle.disposeRuntime("main", bundle, async () => {}, "idle-cap");
  assert.equal(managed(), true);
  f.lifecycle.commitNavigation("main", initial.scope, journal, null);
  assert.equal(managed(), false);
  const active = f.bind("main", host);
  const first = f.lifecycle.continuity(active);
  first.setServerManagedMark("main", { ...mark(), navigationEpoch: 1 });
  assert.equal(managed(), true);
  f.lifecycle.commitNavigation("main", active.scope, journal, "other-branch");
  first.setServerManagedMark("main", { ...mark(), navigationEpoch: 1 });
  assert.equal(managed(), false, "late usage cannot restore the previous branch");
  f.lifecycle.continuity(active).setServerManagedMark("main", { ...mark(), navigationEpoch: 2, acpSessionId: "acp-other" });
  first.clearServerManagedMark("main");
  assert.equal(managed(), true, "an older callback cannot erase the current usage");
  await f.lifecycle.closeAll();
});

test("closing a scope releases its marks and prevents its old owner from publishing to a replacement", async () => {
  const f = fixture(), host = f.scope(), ticket = f.bind("main", host);
  const continuity = f.lifecycle.continuity(ticket);
  continuity.setServerManagedMark("main", mark());
  await ticket.scope.close();
  const replacement = f.bind("main", host);
  continuity.setServerManagedMark("main", mark());
  assert.equal(ticket.scope.managesServerContext!(query), false);
  assert.equal(replacement.scope.managesServerContext!(query), false);
  assert.deepEqual([...f.lifecycle["activeScopes"]], [replacement.scope], "closed owners are no longer held by the lifecycle");
  await replacement.scope.close();
});

test("a pool reset clears occupancy without losing a later final release", async () => {
  const f = fixture(), ticket = f.bind("main", f.scope());
  const continuity = f.lifecycle.continuity(ticket);
  continuity.setServerManagedMark("main", mark());
  assert.equal(ticket.scope.managesServerContext!(query), true);

  await f.lifecycle.closeAll();
  assert.equal(ticket.scope.managesServerContext!(query), false);
  assert.deepEqual(f.released, [], "pool reset closes processes without retiring saved mappings");
  ticket.scope.releaseSession!("main");
  await f.lifecycle.waitClosing();
  assert.deepEqual(f.released, ["main"], "the still-open provider scope can finally release its mapping");
});
