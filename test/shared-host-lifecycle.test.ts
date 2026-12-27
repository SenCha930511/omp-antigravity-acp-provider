import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantMessageEvent, Tool } from "@earendil-works/pi-ai";
import { logoutFollow, MARKER, type OmpCommandContext } from "../extension/auth-sync.ts";
import { CatalogStore } from "../extension/catalog-store.ts";
import { Diagnostics } from "../extension/diagnostics.ts";
import { AcpSessionStore, AntigravityRuntime, SessionCleanup, TierConnection } from "../extension/runtime.mjs";
import { sharedHostFixture } from "./fixtures/shared-host.ts";

type Fixture = Awaited<ReturnType<typeof sharedHostFixture>>;
type Host = Awaited<ReturnType<Fixture["attach"]>>;
type Connection = Fixture["connections"][number];

const providerId = "antigravity-acp-provider";
const noId = (host: Host) => host.event("session_shutdown", {}, { ui: host.context.ui });

async function turn(f: Fixture, host: Host, text: string, routingId?: string, tools: Tool[] = []): Promise<Connection> {
  const counts = new Map(f.connections.map(connection => [connection, connection.prompts.length]));
  await host.turn(text, routingId, tools);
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
  const setOAuth = (credential: typeof marker) => {
    marker = credential;
    signalGeneration();
  };
  return {
    reads,
    signalGeneration,
    setOAuth,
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
          setOAuth(undefined);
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

function oneOff(f: Fixture, text: string, options: object = {}, tools?: Tool[]) {
  return f.latest().streamSimple({ id: "gemini-3.8-flash" }, {
    messages: [{ role: "user", content: text, timestamp: 1 }], tools,
  }, { oneOff: true, ...options });
}

async function result(stream: AsyncIterable<AssistantMessageEvent>) {
  const events = await Array.fromAsync(stream);
  const terminals = events.filter(event => event.type === "done" || event.type === "error");
  assert.equal(terminals.length, 1);
  const terminal = terminals[0]!;
  return terminal.type === "done" ? terminal.message : terminal.error;
}

test("concurrent one-offs sharing the foreground ID leave its scope, checkpoint and idle slot untouched", { timeout: 5000 }, async t => {
  const f = await sharedHostFixture(t);
  process.env.OMP_ACP_MAX_IDLE_RUNTIMES = "1";
  const host = await f.attach("main");
  const main = await turn(f, host, "keep this conversation warm");
  const file = path.join(f.state, "sessions.json");
  const store = new AcpSessionStore(file);
  const saved = await store.get("main");
  assert.equal(saved?.acpSessionId, main.sessionId);
  const scope = host.owner.get(providerId);
  const options = Object.freeze({ sessionId: "main", providerSessionState: host.owner });
  const created = f.nextConnection();
  const first = result(oneOff(f, "summary A", options));
  const a = await created;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const prompt = a.prompt.bind(a);
  a.prompt = async request => { entered.resolve(); await resume.promise; return prompt(request); };
  try {
    await entered.promise;
    const second = await result(oneOff(f, "summary B", options));
    assert.equal(second.stopReason, "stop", second.errorMessage);
    const b = f.connections.find(c => c.prompts.some(p => p.includes("summary B")))!;
    assert.equal(new Set([a.sessionId, b.sessionId, main.sessionId]).size, 3);
    await b.process.exited;
    assert.equal(a.closed, false);
    assert.equal(main.closed, false);
  } finally { resume.resolve(); }
  assert.equal((await first).stopReason, "stop");
  await a.process.exited;
  assert.equal(host.owner.get(providerId), scope);
  assert.deepEqual(await store.get("main"), saved);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).map((row: { piSessionId: string }) => row.piSessionId), ["main"]);
  assert.equal(await turn(f, host, "continue in the same ACP conversation"), main);
});

test("oneOff takes precedence over side and parent IDs and cannot borrow the chat standby", { timeout: 5000 }, async t => {
  const f = await sharedHostFixture(t);
  const host = await f.attach("main", { shared: true, warmup: true });
  const ready = f.nextConnection();
  await host.event("model_select", { provider: providerId });
  const standby = await ready;
  await setImmediate();
  for (const sessionId of ["main:side:turn", undefined]) {
    const message = await result(oneOff(f, "fixture-permission-probe", {
      sessionId, parentSessionId: "main", providerSessionState: host.owner,
    }));
    assert.equal(message.stopReason, "stop", message.errorMessage);
    const temporary = f.connections.at(-1)!;
    assert.notEqual(temporary, standby);
    assert.equal(temporary.options.sharedDaemon, undefined);
    assert.equal(temporary.options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
    assert.deepEqual(await temporary.permissionProbes[0], { outcome: { outcome: "cancelled" } });
    await temporary.process.exited;
    assert.equal(host.owner.size, 0);
  }
  assert.equal(await turn(f, host, "use the warm standby"), standby);
});

for (const stage of ["newSession", "prompt"] as const) {
  test(`a one-off ${stage} failure releases its connection without replacing the main checkpoint`, { timeout: 5000 }, async t => {
    const f = await sharedHostFixture(t);
    const host = await f.attach("main");
    const main = await turn(f, host, "original");
    const store = new AcpSessionStore(path.join(f.state, "sessions.json"));
    const original = await store.get("main");
    assert.equal(original?.acpSessionId, main.sessionId);
    const created = f.nextConnection();
    const attempt = result(oneOff(f, "temporary", { sessionId: "main", providerSessionState: host.owner }));
    const temporary = await created;
    temporary[stage] = async () => { throw new Error(`fixture ${stage} failure`); };
    const error = await attempt;
    assert.equal(error.stopReason, "error");
    assert.match(error.errorMessage!, new RegExp(`fixture ${stage} failure`));
    await temporary.process.exited;
    assert.deepEqual(await store.get("main"), original);
    assert.equal(await turn(f, host, "continue"), main);
  });
}

for (const shutdown of [false, true]) {
  test(`one-off waiting on discovery detaches on ${shutdown ? "engine shutdown" : "caller abort"}`, { timeout: 5000 }, async t => {
    const f = await sharedHostFixture(t);
    await fs.rm(path.join(f.state, "models-cache.json"));
    const host = await f.attach("main");
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const discover = CatalogStore.prototype.discoverModels;
    const paused = t.mock.method(CatalogStore.prototype, "discoverModels", async function (this: CatalogStore, apiKey?: string) {
      entered.resolve();
      await resume.promise;
      return discover.call(this, apiKey);
    });
    const controller = new AbortController();
    const attempt = result(oneOff(f, "abandoned summary", { signal: controller.signal }));
    await entered.promise;
    const survivor = shutdown ? undefined : result(oneOff(f, "other consumer"));
    try {
      if (shutdown) await noId(host);
      else controller.abort();
      assert.equal((await attempt).stopReason, "aborted");
      assert.equal(f.connections.length, 0);
    } finally { resume.resolve(); }
    if (survivor) {
      const answer = await survivor;
      assert.equal(answer.stopReason, "stop", answer.errorMessage);
      assert.equal(paused.mock.callCount(), 1);
      assert.equal(f.connections.flatMap(c => c.prompts).length, 1);
      assert.match(f.connections.flatMap(c => c.prompts)[0]!, /other consumer/);
    } else {
      await Promise.allSettled(paused.mock.calls.map(call => call.result));
      assert.equal(f.connections.length, 0, "a retired engine must not start the delayed discovery connection");
    }
  });
}

test("last-host shutdown stops waiting for a slow one-off close without abandoning teardown", { timeout: 5000 }, async t => {
  const f = await sharedHostFixture(t);
  const parent = await f.attach("parent"), child = await f.attach("child");
  const created = f.nextConnection();
  const attempt = result(oneOff(f, "delayed exit", {}, [
    { name: "extract", description: "Extract a field", parameters: { type: "object", properties: {} } },
  ]));
  const temporary = await created;
  const gate = closeGate(temporary);
  const originalStream = f.latest().streamSimple;
  const credentials = credentialsFixture();
  let replacement: Host;
  try {
    await gate.entered;
    await noId(child);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const closing = parent.event("session_shutdown");
    t.mock.timers.tick(1500);
    await closing;
    t.mock.timers.reset();
    assert.equal(temporary.closed, false);
    replacement = await f.attach("replacement");
    assert.equal(f.latest().streamSimple, originalStream, "the new host observes the same draining engine");
    await assert.rejects(replacement.command("logout", credentials.context(replacement, "busy")), /active Antigravity requests/);
    assert.ok(credentials.marker, "logout must remain blocked until process exit");
  } finally {
    t.mock.timers.reset();
    gate.release();
  }
  await temporary.process.exited;
  assert.equal((await attempt).stopReason, "stop");
  await setImmediate();
  const bridge = temporary.sessionRequests[0]!.mcpServers[0] as { url: string };
  assert.ok(bridge.url);
  await assert.rejects(fetch(bridge.url), (e: TypeError) => (e.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED");
  await replacement.command("logout", credentials.context(replacement, "idle"));
  assert.equal(credentials.marker, undefined, "completed teardown must not leave the engine busy");
});

test("reasonless one-off abort sends session/cancel even in queue mode and closes an unresponsive ACP peer",
  { timeout: 10000 }, async t => {
    const controller = new AbortController();
    let connection!: TierConnection;
    const f = await sharedHostFixture(t, options => {
      connection = new TierConnection({
        ...options, launch: undefined, command: process.execPath,
        args: [path.resolve("test/fixtures/system-prompt-wire-agent.mjs"), path.join(f.state, "wire.jsonl"),
          JSON.stringify({ onPrompt: [{ text: "started", hold: true }], ignoreCancel: true })],
      });
      return connection;
    });
    const host = await f.attach("main");
    const reasons: string[] = [];
    try {
      for await (const e of oneOff(f, "wait for cancellation", { signal: controller.signal })) {
        if (e.type === "text_delta") {
          const close = t.mock.method(connection, "close");
          const cancel = t.mock.method(connection, "cancel");
          t.mock.timers.enable({ apis: ["setTimeout"] });
          try {
            controller.abort();
            assert.equal(cancel.mock.callCount(), 1, "queue steering must not delay cancellation");
            await cancel.mock.calls[0]!.result;
            t.mock.timers.tick(1499);
            assert.equal(close.mock.callCount(), 0);
            t.mock.timers.tick(1);
            assert.equal(close.mock.callCount(), 1);
          } finally { t.mock.timers.reset(); }
        }
        if (e.type === "error" || e.type === "done") reasons.push(e.reason);
      }
      assert.deepEqual(reasons, ["aborted"]);
      await connection.process.exited;
      const methods = (await fs.readFile(path.join(f.state, "wire.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line).method);
      assert.equal(methods.filter(method => method === "session/cancel").length, 1);
      assert.equal(methods.filter(method => method === "session/prompt").length, 1);
    } finally { await noId(host); }
  });

for (const removal of ["remove", "clear", "cleanup"] as const) {
  test(`${removal} clears the retained mark after idle eviction`, async t => {
    const f = await sharedHostFixture(t);
    process.env.OMP_ACP_MAX_IDLE_RUNTIMES = "1";
    const host = await f.attach("main");
    const conn = await turn(f, host, "start the foreground");
    Object.assign(conn, {
      async promptWithMinUsageRev(request: Parameters<Connection["prompt"]>[0]) {
        return { ...await conn.prompt(request), _meta: { ompContextTokens: 55_000 } };
      },
    });
    await turn(f, host, "publish fresh occupancy");
    const scope = host.owner.get(providerId)!;
    const query = { sessionId: "main", model: { provider: providerId, api: providerId, id: "gemini-3.8-flash" } };
    const store = new AcpSessionStore(path.join(f.state, "sessions.json"));
    const cleanup = conn.options.ompCleanup!;
    if (removal === "cleanup") await cleanup.release(await cleanup.acquire(conn.sessionId, true, process.pid));
    await turn(f, host, "evict the foreground", "other");
    await conn.process.exited;
    assert.equal(scope.managesServerContext!(query), true, "an idle-evicted route uses its saved mark");
    if (removal === "remove") await store.remove("main");
    else if (removal === "clear") await store.clear();
    else await cleanup.releaseSession("main");
    assert.equal(scope.managesServerContext!(query), false, "retained eligibility is lost without another store read");
  });
}

for (const queuedDuplicate of [false, true]) {
  test(`terminal checkpoint eviction preserves ${queuedDuplicate ? "queued duplicate rejection after process exit" : "only live occupancy"}`,
    { timeout: 3000 }, async t => {
      const f = await sharedHostFixture(t);
      process.env.OMP_ACP_MAX_IDLE_RUNTIMES = "1";
      const host = await f.attach("main");
      const modelId = "gemini-3.8-flash";
      const query = { sessionId: "main", model: { provider: providerId, api: providerId, id: modelId } };
      const store = new AcpSessionStore(path.join(f.state, "sessions.json"));
      const now = Date.now();

      const evicted = Promise.withResolvers<void>(), finishSave = Promise.withResolvers<void>();
      const save = AcpSessionStore.prototype.save;
      const capture = t.mock.method(AcpSessionStore.prototype, "save", async function (
        this: AcpSessionStore, row: Parameters<AcpSessionStore["save"]>[0],
      ) {
        const retained = await save.call(this, row);
        if (row.piSessionId === "main" && row.ompInFlight === false && row.messageCount > 0) {
          // Losing a terminal row is different from failing to install the
          // pre-dispatch marker, which must prevent the prompt altogether.
          assert.ok(retained);
          assert.ok(await this.removeIfMatches(row.piSessionId, row.acpSessionId));
          evicted.resolve();
          if (queuedDuplicate) await finishSave.promise;
          return false;
        }
        return retained;
      });

      const messages = [{ role: "user", content: "complete this prompt only once", timestamp: now }] as const;
      async function request() {
        const provider = f.latest();
        for await (const event of provider.streamSimple(provider.models.find(model => model.id === modelId)!, { messages: [...messages] },
          { sessionId: "main", providerSessionState: host.owner })) {
          if (event.type === "done" || event.type === "error") return event;
        }
      }

      const connected = f.nextConnection();
      const owner = request();
      let duplicate: ReturnType<typeof request> | undefined;
      try {
        const conn = await connected;
        Object.assign(conn, {
          async promptWithMinUsageRev(request: Parameters<Connection["prompt"]>[0]) {
            return { ...await conn.prompt(request), _meta: { ompContextTokens: 55_000 } };
          },
        });
        await evicted.promise;
        assert.equal(await store.get("main"), undefined);
        const scope = host.owner.get(providerId)!;
        if (queuedDuplicate) {
          // Observe the real duplicate stream entering the runtime while the preceding
          // turn is still holding its queue slot, then take away its in-memory binding.
          const entered = Promise.withResolvers<void>();
          const stream = AntigravityRuntime.prototype.stream;
          const observe = t.mock.method(AntigravityRuntime.prototype, "stream", function (
            this: AntigravityRuntime, ...args: Parameters<AntigravityRuntime["stream"]>
          ) {
            const writer = stream.apply(this, args);
            entered.resolve();
            return writer;
          });
          try { duplicate = request(); await entered.promise; }
          finally { observe.mock.restore(); }
          const connections = f.connections.length;
          await conn.close();
          finishSave.resolve();
          assert.equal((await owner)?.type, "done");
          const rejection = await duplicate;
          assert.equal(rejection?.type, "error");
          assert.match(rejection.error.errorMessage, /already processed.*refusing duplicate dispatch/);
          assert.equal(f.connections.length, connections, "the duplicate must not open a replacement ACP session");
          assert.equal(conn.prompts.length, 1);
        } else {
          assert.equal((await owner)?.type, "done");
          assert.equal(scope.managesServerContext!(query), true, "live ACP occupancy does not depend on disk capacity");
          await turn(f, host, "evict warm connection", "other");
          await conn.process.exited;
          assert.equal(scope.managesServerContext!(query), false, "terminal eviction did not authorize a retained mark");
        }
      } finally {
        finishSave.resolve();
        capture.mock.restore();
        await Promise.all([owner, duplicate]);
      }
    });
}

test("a scope cannot claim occupancy measured by another owner of the same routing ID", async t => {
  const f = await sharedHostFixture(t);
  const oldHost = await f.attach("main");
  const oldConnection = await turn(f, oldHost, "original transcript");
  Object.assign(oldConnection, {
    async promptWithMinUsageRev(request: Parameters<Connection["prompt"]>[0]) {
      return { ...await oldConnection.prompt(request), _meta: { ompContextTokens: 55_000 } };
    },
  });
  await turn(f, oldHost, "measure the original transcript");
  const query = { sessionId: "main", model: { provider: providerId, api: providerId, id: "gemini-3.8-flash" } };
  const oldScope = oldHost.owner.get(providerId)!;
  assert.equal(oldScope.managesServerContext!(query), true);

  const newHost = await f.attach("replacement-host");
  const created = f.nextConnection();
  const replacement = turn(f, newHost, "different transcript", "main");
  const connection = await created;
  Object.assign(connection, {
    async promptWithMinUsageRev(request: Parameters<Connection["prompt"]>[0]) {
      return { ...await connection.prompt(request), _meta: { ompContextTokens: 40_000 } };
    },
  });
  assert.equal(await replacement, connection);
  assert.equal(newHost.owner.get(providerId)!.managesServerContext!(query), true);
  assert.equal(oldScope.managesServerContext!(query), false);
});

test("the read-only probe keeps a valid retained mark until separate cleanup retires it", { timeout: 3000 }, async t => {
  const f = await sharedHostFixture(t);
  process.env.OMP_ACP_MAX_IDLE_RUNTIMES = "2";
  const host = await f.attach("main");
  const connection = await turn(f, host, "warm without measured occupancy");
  const modelId = f.latest().models.find(model => model.id === "gemini-3.8-flash")!.id;
  const scope = host.owner.get(providerId)!;
  const query = { sessionId: "main", model: { provider: providerId, api: providerId, id: modelId } };
  assert.equal(scope.managesServerContext!(query), false);
  Object.assign(connection, {
    async promptWithMinUsageRev(request: Parameters<Connection["prompt"]>[0]) {
      return { ...await connection.prompt(request), _meta: { ompContextTokens: 55_000 } };
    },
  });
  const recent = Date.now() - 10_000;
  const clock = t.mock.method(Date, "now", () => recent);
  try { assert.equal(await turn(f, host, "publish an earlier clean checkpoint"), connection); }
  finally { clock.mock.restore(); }
  assert.equal(scope.managesServerContext!(query), true);
  const store = new AcpSessionStore(path.join(f.state, "sessions.json"));
  const saved = await store.get("main");
  assert.equal(saved?.acpSessionId, connection.sessionId);
  for (let i = 0; i < 256; i++) {
    await store.save({ piSessionId: `other-${i}`, acpSessionId: `acp-${i}`, lastActive: recent + 1,
      cwd: process.cwd(), acpModelId: modelId, messageCount: 1, historyFingerprint: "existing" });
  }
  assert.equal((await store.get("main"))?.acpSessionId, connection.sessionId, "capacity protects the leased route");
  assert.equal(scope.managesServerContext!(query), true, "evicting other routes does not discard live occupancy");
  assert.equal(await turn(f, host, "publish a new checkpoint on the same ACP session"), connection);
  const replacement = await store.get("main");
  assert.equal(replacement?.acpSessionId, connection.sessionId);
  assert.ok(replacement.lastActive > saved!.lastActive);
  const cleanup = connection.options.ompCleanup!;
  await cleanup.release(await cleanup.acquire(connection.sessionId, true, process.pid));

  await turn(f, host, "fill the second idle slot", "middle");
  assert.equal(scope.managesServerContext!(query), true);
  await turn(f, host, "evict the oldest idle pool entry", "newest");
  // The probe must not touch the LRU: the main process, not middle, exits.
  await connection.process.exited;
  assert.equal(scope.managesServerContext!(query), true);
  const cwd = t.mock.method(process, "cwd", () => f.state);
  try {
    assert.equal(scope.managesServerContext!(query), false, "retained occupancy does not cross working directories");
  } finally { cwd.mock.restore(); }
  await cleanup.releaseSession("main");
  assert.equal(await store.get("main"), undefined);
  assert.equal(scope.managesServerContext!(query), false, "the cleanup instance notified the retained scope");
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

test("replacing a child host's lent accounts does not re-register the provider", async t => {
  const f = await sharedHostFixture(t);
  const parent = await f.attach("parent"), child = await f.attach("child");
  const creds = credentialsFixture();
  const lent = { refresh: "remote-refresh-sentinel" };
  creds.setOAuth(lent);
  await parent.event("session_start", {}, creds.context(parent, "parent"));
  await child.event("session_start", {}, creds.context(child, "child"));
  const registrations = () => [parent.registrations.length, child.registrations.length];
  const before = registrations();

  // OMP withdraws the old source before listing the replacement. Reacting
  // to either generation by registering again would restart the same cycle.
  creds.setOAuth(undefined);
  assert.equal(parent.registrations.at(-1)?.apiKey, MARKER);
  creds.setOAuth(lent);
  assert.deepEqual(registrations(), before);
});

test("removing a stored marker while another account remains does not log out the provider", async t => {
  const f = await sharedHostFixture(t);
  const parent = await f.attach("parent");
  const creds = credentialsFixture();
  await parent.event("session_start", {}, creds.context(parent, "parent"));
  const acp = await turn(f, parent, "using the remaining account");
  t.mock.timers.enable({ apis: ["setTimeout"] });

  // OMP lists persisted rows first. Removing the marker exposes the next
  // account, which can itself disappear transiently during a source refresh.
  creds.setOAuth({ refresh: "remote-refresh-sentinel" });
  creds.setOAuth(undefined);
  t.mock.timers.tick(logoutFollow.delayMs);
  await setImmediate();
  assert.equal(parent.registrations.at(-1)?.apiKey, MARKER);
  assert.equal(acp.closed, false);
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
  assert.deepEqual((await fs.readFile(f.loginLog, "utf8")).replace(/\r\n?/g, "\n").trim().split("\n"), ["login --status", "login"]);
  const loginConnection = f.connections.at(-1)!;
  assert.equal(loginConnection.authentications.length, 0);
  assert.equal(loginConnection.newSessions, 1);
  assert.equal(loginConnection.closed, true);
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
