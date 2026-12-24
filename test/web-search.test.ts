import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { OmpCommandContext } from "../extension/auth-sync.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import { TierConnection } from "../extension/runtime.mjs";
import { createWarmRolePool, type WarmRoleEntry } from "../extension/warm-role-pool.ts";
import { isNonPublicHost, runWebSearch } from "../extension/web-search.ts";

const fixture = path.resolve("test/fixtures/web-search-acp.mjs");

test("OMP's registered web hook runs an isolated, grounded ACP search", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-web-"));
  const callsFile = path.join(root, "calls.jsonl");
  const stateDir = path.join(root, "adapter");
  const testEnv = {
    HOME: root, USERPROFILE: root,
    AGY_ACP_BIN: process.execPath, GEMINI_HOME: path.join(root, "gemini"), GEMINI_API_KEY: "offline-fixture",
    OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS: "1", OMP_ACP_SHARED_DAEMON: "1",
  };
  const previous = Object.keys(testEnv).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, testEnv);
  const events = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  t.after(async () => {
    try { await events.get("session_shutdown")?.({}, {} as OmpCommandContext); }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  type Provider = {
    models: Array<{ id: string; kind?: string; api?: string }>;
    fetchDynamicModels: () => Promise<Provider["models"]>;
    webSearch: (params: Record<string, unknown>) => Promise<unknown>;
  };
  let provider: Provider | undefined;
  let refresh: ((args: string, ctx: OmpCommandContext) => Promise<void>) | undefined;
  let fixtureMode = "grounded";
  const connections: TierConnection[] = [];
  await registerOmpAdapter({
    on: (name, handler) => { events.set(name, handler); },
    registerProvider(name, config) {
      assert.equal(name, "antigravity-acp-provider");
      provider = config as Provider;
    },
    registerTool() {},
    registerCommand(_name, command) { refresh = command.handler; },
  }, stateDir, options => {
    if (options.ompNativeTools === "search") {
      assert.equal(options.sharedDaemon, undefined);
      assert.equal(options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
    }
    const connection = new TierConnection({
      ...options, launch: undefined, sharedDaemon: undefined,
      command: process.execPath, args: [fixture, callsFile, fixtureMode],
    });
    connections.push(connection);
    return connection;
  });
  assert.ok(provider);
  const role = { id: "google", kind: "search", api: "web-search" };
  const roleShape = ({ id, kind, api }: Provider["models"][number]) => ({ id, kind, api });
  assert.deepEqual(provider.models.filter(model => model.kind === "search").map(roleShape), [role]);
  assert.deepEqual((await provider.fetchDynamicModels()).filter(model => model.kind === "search").map(roleShape), [role]);
  assert.ok(provider.models.some(model => model.id === "gemini-4-hydrogen"));
  assert.equal(connections.length, 0, "just loading models must not start ACP");
  const authStorage = {
    async getApiKey(providerId: string, sessionId: string) {
      assert.equal(providerId, "antigravity-acp-provider");
      assert.equal(sessionId, "another-provider-chat");
      return "fixture-only-api-key";
    },
  };
  const params = { model: { ...role, provider: "antigravity-acp-provider" }, authStorage, sessionId: "another-provider-chat" };
  const search = (query: string, extra: Record<string, unknown> = {}) => provider!.webSearch({ ...params, query, ...extra });
  // The synthetic fixture writes these JSON-RPC messages verbatim.
  type WireFrame = {
    method?: string; id?: number; result?: unknown;
    params?: { cwd?: string; mcpServers?: unknown; _meta?: { antigravity?: { enabledTools?: string[] } };
      prompt?: Array<{ text: string }> };
  };
  async function calls(): Promise<WireFrame[]> {
    return (await fs.readFile(callsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  }

  await assert.rejects(search(" \t"), /query.*empty/i);
  await assert.rejects(search("query", { signal: AbortSignal.abort() }), /cancel/i);
  assert.equal(connections.length, 0);
  const result = await search("adapter fixture", {
    limit: 4, numSearchResults: 1, recency: "week", systemPrompt: "PRIVATE CHAT INSTRUCTIONS",
    parsedQuery: {
      sites: ["example.org"], excludedSites: ["blocked.example.org"],
      after: "2026-12-01", before: "2026-12-14", lang: "en", filetypes: ["pdf"],
    },
  });
  assert.deepEqual(result, {
    provider: "google",
    answer: "Release notes for the fixture.",
    sources: [{ title: "Fixture release notes", url: "https://docs.example.org/release.pdf", snippet: "One release.", publishedDate: "2026-12-10" }],
    citations: [{ title: "Fixture release notes", url: "https://docs.example.org/release.pdf", citedText: "One release." }],
    searchQueries: ["adapter fixture site:example.org", "adapter fixture filetype:pdf"],
    usage: { searchRequests: 1, inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  });
  const wire = await calls();
  assert.deepEqual(wire.find(call => call.method === "authenticate")?.params,
    { methodId: "api-key", _meta: { "api-key": "fixture-only-api-key" } });
  const created = wire.find(call => call.method === "session/new")?.params;
  assert.ok(created?.cwd);
  assert.match(path.basename(created.cwd), /^omp-acp-search-/);
  assert.equal(await fs.stat(created.cwd).catch(() => undefined), undefined, "temporary cwd was removed");
  assert.deepEqual(created.mcpServers, []);
  assert.deepEqual(created._meta?.antigravity?.enabledTools, ["search_web"]);
  const prompt = wire.find(call => call.method === "session/prompt")?.params?.prompt?.[0]?.text;
  assert.ok(prompt);
  assert.match(prompt, /search_web/);
  for (const filter of ["(site:): example.org", "(-site:): blocked.example.org", "2026-12-01", "2026-12-14",
    "Preferred language: en", "(filetype:): pdf", "Max sources: 1"]) {
    assert.ok(prompt.includes(filter), `prompt missing filter ${filter}`);
  }
  assert.doesNotMatch(prompt, /recency|past week/i, "ACP has no hard recency filter");
  assert.deepEqual(wire.find(call => call.method === "session/set_mode")?.params,
    { sessionId: "1b7e5ca3-8b95-489a-b685-d9cacfbc1514", modeId: "default" });
  assert.doesNotMatch(prompt, /PRIVATE CHAT INSTRUCTIONS/);
  assert.equal(wire.filter(call => call.method === "session/prompt").length, 1);
  assert.equal(wire.filter(call => call.method === "session/close").length, 1);
  assert.equal(connections[0]?.process.alive, false);
  assert.equal(await fs.stat(path.join(stateDir, "sessions.json")).catch(() => undefined), undefined);

  for (const [mode, message] of [
    ["ungrounded", /did not complete.*search_web/i],
    ["wrong-tool", /did not complete.*search_web/i],
    ["no-sources", /no verifiable.*source/i],
    ["failed", /did not complete.*search_web/i],
    ["truncated", /max_tokens/i],
    ["unsupported", /1\.4\.1/],
    ["no-mode", /permission mode/i],
    ["yolo-only", /permission mode/i],
    ["quota", { code: "quota" }],
    ["auth", { code: "auth" }],
    ["permission", /permission/i],
  ] as const) {
    fixtureMode = mode;
    await assert.rejects(search("adapter fixture"), message);
    assert.equal(connections.at(-1)?.process.alive, false);
  }
  const attemptedPermission = (await calls()).find(call => call.id === 888 && call.result);
  assert.deepEqual(attemptedPermission?.result, { outcome: { outcome: "cancelled" } });

  fixtureMode = "legacy";
  assert.deepEqual(await search("adapter fixture", { parsedQuery: { excludedSites: ["blocked.example.org"] } }), {
    provider: "google",
    sources: [
      { title: "docs.example.org", url: "https://docs.example.org/release.pdf" },
      { title: "docs.example.org", url: "https://docs.example.org/reference" },
    ],
    searchQueries: ["adapter fixture site:example.org", "adapter fixture filetype:pdf", "one more query"],
    usage: { searchRequests: 2 },
  });

  fixtureMode = "close-stall";
  await search("adapter fixture");
  assert.equal(connections.at(-1)?.process.alive, false, "a hung session/close must not keep the child alive");

  await t.test("completion discards explicitly replaced native progress snapshots", async () => {
    fixtureMode = "superseded";
    await assert.rejects(search("adapter fixture"), /no verifiable.*source/i);
  });

  await t.test("direct, resource and Markdown native URLs retain balanced parentheses", async () => {
    fixtureMode = "punctuated";
    const wiki = "https://en.wikipedia.org/wiki/Go_(programming_language)";
    assert.deepEqual(await search("adapter fixture"), {
      provider: "google", answer: "About Go.",
      sources: [
        { title: "Go", url: wiki },
        { title: "docs.example.org", url: "https://docs.example.org/resource_(one)" },
        { title: "docs.example.org", url: "https://docs.example.org/reference_(two)" },
      ],
      citations: [{ title: "Go", url: wiki }],
      usage: { searchRequests: 2 },
    });
  });

  await t.test("OMP's case-insensitive site-path prefixes apply to includes and exclusions", async () => {
    fixtureMode = "scope";
    const url = "https://github.com/AcmeLabs/Project";
    assert.deepEqual(await search("adapter fixture", { parsedQuery: {
      sites: ["github.com/acme"], excludedSites: ["github.com/acme/secret"],
    } }), {
      provider: "google",
      sources: [{ title: "Acme", url }], citations: [{ title: "Acme", url }],
      usage: { searchRequests: 1 },
    }, "keep in-scope results but do not show synthesis from mixed-scope evidence");
  });

  await t.test("opaque agy 1.5.30 search_web updates validate structured URLs and select fast low-effort model", async () => {
    fixtureMode = "opaque-agy";
    const beforeCount = (await calls()).length;
    assert.deepEqual(await search("adapter fixture"), {
      provider: "google",
      answer: "Opaque agy 1.5.30 answer.",
      sources: [{ title: "Docs release", url: "https://docs.example.org/release.pdf", snippet: "From agy 1.5.30.", verified: false }],
      citations: [{ title: "Docs release", url: "https://docs.example.org/release.pdf", citedText: "From agy 1.5.30.", verified: false }],
      provenance: "model",
      searchQueries: ["adapter fixture"],
      usage: { searchRequests: 1, inputTokens: 12, outputTokens: 18, totalTokens: 30 },
    });
    const recent = (await calls()).slice(beforeCount);
    const configChanges = recent
      .filter(call => call.method === "session/set_config_option")
      .map(call => call.params as { configId?: string; value?: string });
    assert.ok(configChanges.some(change => change.configId === "model" && change.value === "gemini-4-hydrogen"));
    assert.ok(configChanges.some(change => change.configId === "thought_level" && change.value === "low"));

    fixtureMode = "opaque-empty";
    await assert.rejects(search("adapter fixture"), /no verifiable.*source/i);
  });

  await t.test("grounding redirect URLs resolve before deduplication and site scope filtering", async () => {
    const resolvedTargets = new Map<string, string>([
      ["https://vertexaisearch.cloud.google.com/grounding-api-redirect/TOKEN_ONE", "https://docs.example.org/release.pdf"],
      ["https://vertexaisearch.cloud.google.com/grounding-api-redirect/TOKEN_DUP", "https://docs.example.org/release.pdf#top"],
      ["https://vertexaisearch.cloud.google.com/grounding-api-redirect/TOKEN_BLOCKED", "https://blocked.example.org/extra.pdf"],
    ]);
    const result = await runWebSearch(
      {
        query: "adapter fixture",
        parsedQuery: { sites: ["example.org"], excludedSites: ["blocked.example.org"] },
      },
      {
        requireAuth: async () => {},
        prepareRuntime: async () => {},
        signal: new AbortController().signal,
        connect: cwd => new TierConnection({
          cwd, command: process.execPath, args: [fixture, callsFile, "opaque-redirect"],
          ompNativeTools: "search", ompDebugToolUpdates: true,
        }),
        resolveRedirect: async url => {
          const target = resolvedTargets.get(url.href);
          if (!target) return undefined;
          const parsed = new URL(target);
          parsed.hash = "";
          return parsed;
        },
      },
    );
    assert.deepEqual(result, {
      provider: "google",
      sources: [{ title: "Docs", url: "https://docs.example.org/release.pdf", snippet: "Resolved doc.", verified: false }],
      citations: [{ title: "Docs", url: "https://docs.example.org/release.pdf", citedText: "Resolved doc.", verified: false }],
      provenance: "model",
      searchQueries: ["adapter fixture"],
      usage: { searchRequests: 1, inputTokens: 12, outputTokens: 18, totalTokens: 30 },
    });
  });

  await t.test("bounds grounding redirect fan-out and concurrency", async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const result = await runWebSearch(
      { query: "adapter fixture", numSearchResults: 5 },
      {
        requireAuth: async () => {},
        prepareRuntime: async () => {},
        signal: new AbortController().signal,
        connect: cwd => new TierConnection({
          cwd, command: process.execPath, args: [fixture, callsFile, "many-redirects"],
          ompNativeTools: "search", ompDebugToolUpdates: true,
        }),
        resolveRedirect: async url => {
          calls++;
          active++;
          maxActive = Math.max(maxActive, active);
          if (calls === 4) release();
          await gate;
          active--;
          const token = url.pathname.split("/").at(-1);
          return new URL(`https://docs.example.org/${token}`);
        },
      },
    );
    assert.equal(result.provenance, "model");
    assert.ok(calls <= 32, `resolved ${calls} redirects`);
    assert.ok(maxActive <= 4, `max concurrency ${maxActive}`);
    assert.equal(result.sources.length, 5);
    for (const source of result.sources) assert.equal(source.verified, false);
  });

  await t.test("fails closed on aggregate response text overflow", async () => {
    await assert.rejects(runWebSearch(
      { query: "adapter fixture" },
      {
        requireAuth: async () => {},
        prepareRuntime: async () => {},
        signal: new AbortController().signal,
        connect: cwd => new TierConnection({
          cwd, command: process.execPath, args: [fixture, callsFile, "overflow-text"],
          ompNativeTools: "search", ompDebugToolUpdates: true,
        }),
      },
    ), /aggregate output limit/i);
  });

  await t.test("fails closed on aggregate tool-call overflow", async () => {
    await assert.rejects(runWebSearch(
      { query: "adapter fixture" },
      {
        requireAuth: async () => {},
        prepareRuntime: async () => {},
        signal: new AbortController().signal,
        connect: cwd => new TierConnection({
          cwd, command: process.execPath, args: [fixture, callsFile, "overflow-calls"],
          ompNativeTools: "search", ompDebugToolUpdates: true,
        }),
      },
    ), /aggregate output limit/i);
  });

  fixtureMode = "pending";
  await assert.rejects(search("adapter fixture", { timeoutMs: 2_000 }), /timed out/i);
  assert.equal(connections.at(-1)?.process.alive, false);
  assert.ok((await calls()).some(call => call.method === "session/cancel"));

  fixtureMode = "grounded";
  const beforeRefresh = provider;
  assert.ok(refresh);
  await refresh("refresh", { ui: { notify(message, level) {
    assert.notEqual(level, "error", message);
  } } });
  assert.notEqual(provider, beforeRefresh, "refresh re-registers the provider");
  assert.deepEqual(provider.models.filter(model => model.kind === "search").map(roleShape), [role]);
  assert.equal(provider.webSearch, beforeRefresh.webSearch);
  await events.get("session_shutdown")?.({}, { sessionManager: { getSessionId: () => "another-provider-chat" } } as OmpCommandContext);
  events.delete("session_shutdown");
  await assert.rejects(search("after shutdown"), /adapter is closed/i);
});

test("warm isolated search connection reuses initialized ACP process across searches and closes on shutdown", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-web-warm-"));
  const callsFile = path.join(root, "calls.jsonl");
  const stateDir = path.join(root, "adapter");
  const testEnv = {
    HOME: root, USERPROFILE: root,
    AGY_ACP_BIN: process.execPath, GEMINI_HOME: path.join(root, "gemini"), GEMINI_API_KEY: "offline-fixture",
  };
  const previous = Object.keys(testEnv).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, testEnv);
  const events = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  const connections: Array<{ connection: TierConnection; cwd?: string }> = [];
  t.after(async () => {
    try { await events.get("session_shutdown")?.({}, {} as OmpCommandContext); }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  type Provider = { webSearch: (params: Record<string, unknown>) => Promise<unknown> };
  let provider: Provider | undefined;
  await registerOmpAdapter({
    on: (name, handler) => { events.set(name, handler); },
    registerProvider(_name, config) { provider = config as Provider; },
    registerTool() {},
    registerCommand() {},
  }, stateDir, options => {
    const connection = new TierConnection({
      ...options, launch: undefined, sharedDaemon: undefined,
      command: process.execPath, args: [fixture, callsFile, "opaque-agy"],
    });
    connections.push({ connection, cwd: options.cwd });
    return connection;
  }, { warmup: true });
  assert.ok(provider);

  const first = await provider.webSearch({ query: "first query" });
  const second = await provider.webSearch({ query: "second query" });
  assert.ok(first && second);
  assert.equal(connections.length, 1, "second search should reuse the warm isolated connection");
  assert.equal(connections[0]?.connection.process.alive, true, "warm connection stays ready while idle");

  const wire = (await fs.readFile(callsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method?: string; params?: { cwd?: string } });
  assert.equal(wire.filter(call => call.method === "initialize").length, 1);
  assert.equal(wire.filter(call => call.method === "session/new").length, 2);
  assert.equal(wire.filter(call => call.method === "session/close").length, 2);
  for (const created of wire.filter(call => call.method === "session/new")) {
    assert.ok(created.params?.cwd);
    assert.equal(await fs.stat(created.params.cwd).catch(() => undefined), undefined, "ephemeral session cwd removed");
  }

  await events.get("session_shutdown")?.({}, { sessionManager: { getSessionId: () => "warm-chat" } } as OmpCommandContext);
  events.delete("session_shutdown");
  assert.equal(connections[0]?.connection.process.alive, false, "shutdown closes the warm search connection");
  assert.equal(await fs.stat(connections[0]!.cwd!).catch(() => undefined), undefined, "warm connection cwd removed on shutdown");
});

async function poolFixture(t: TestContext, ttlMs = 0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-role-pool-test-"));
  const pool = createWarmRolePool({ enabled: () => true, disposed: () => false, ttlMs });
  t.after(async () => {
    await pool.drain();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { pool, async entry(credentialKey = "managed", beforeClose?: () => Promise<void>) {
    const cwd = await fs.mkdtemp(path.join(root, "connection-"));
    const exit = Promise.withResolvers<void>();
    const watch = t.mock.method(exit.promise, "finally");
    const process = { alive: true, exited: exit.promise };
    const simulateExit = () => { process.alive = false; exit.resolve(); };
    const closed = Promise.withResolvers<void>();
    const connection = { process, async close() {
      await beforeClose?.();
      simulateExit();
      closed.resolve();
    } } as unknown as TierConnection;
    const entry: WarmRoleEntry = { connection, cwd, credentialKey, generation: pool.generation() };
    return { entry, simulateExit, watch, closed: closed.promise };
  } };
}

test("warm pool is bounded, rejects duplicate and stale returns, and drains in-progress cleanup", async t => {
  const { pool, entry } = await poolFixture(t);
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const a = await entry("a", async () => { closing.resolve(); await release.promise; });
  const b = await entry("b");
  const c = await entry("c");
  const generation = pool.generation();
  let drained = false;
  let draining: Promise<void> | undefined;
  try {
    assert.equal(pool.put(a.entry), true);
    assert.equal(pool.put(a.entry), false);
    assert.equal(pool.put(b.entry), true);
    assert.equal(pool.put(c.entry), false, "default cap is two idle processes");
    assert.equal(pool.size, 2);
    assert.equal(pool.take("b", generation), b.entry);
    pool.invalidate();
    assert.equal(pool.size, 0);
    assert.equal(pool.generation(), generation + 1);
    assert.equal(pool.put(b.entry), false, "invalidation fences a checked-out connection");
    assert.equal(pool.put({ ...c.entry, generation: pool.generation() }), true);
    assert.equal(pool.take("c", generation), undefined, "stale callers cannot take a newer entry");
    draining = pool.drain().then(() => { drained = true; });
    await closing.promise;
    await c.closed;
    await setImmediate();
    assert.equal(drained, false, "drain must also await cleanup started by invalidate");
    assert.ok((await fs.stat(a.entry.cwd)).isDirectory());
  } finally {
    release.resolve();
    await draining;
  }
  assert.equal(pool.size, 0);
  await assert.rejects(fs.stat(a.entry.cwd), { code: "ENOENT" });
  await assert.rejects(fs.stat(c.entry.cwd), { code: "ENOENT" });
  assert.ok((await fs.stat(b.entry.cwd)).isDirectory());
  await b.entry.connection.close();
});

test("warm pool expires idle slots at their TTL and leaves zero-TTL slots idle", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expiring = await poolFixture(t, 100);
  const indefinite = await poolFixture(t, 0);
  const a = await expiring.entry();
  const b = await indefinite.entry();
  assert.equal(expiring.pool.put(a.entry), true);
  assert.equal(indefinite.pool.put(b.entry), true);
  t.mock.timers.tick(99);
  assert.equal(expiring.pool.size, 1);
  t.mock.timers.tick(1);
  assert.equal(expiring.pool.size, 0);
  await expiring.pool.drain();
  await a.closed;
  await assert.rejects(fs.stat(a.entry.cwd), { code: "ENOENT" });
  assert.equal(indefinite.pool.size, 1);
  assert.equal(b.entry.connection.process.alive, true);
  assert.ok((await fs.stat(b.entry.cwd)).isDirectory());
});

test("warm pool watches process exit once across reuses and removes only idle workspaces", async t => {
  const { pool, entry } = await poolFixture(t);
  const idle = await entry("idle");
  const active = await entry("active");
  for (const role of [idle, active]) {
    for (let i = 0; i < 3; i++) {
      assert.equal(pool.put(role.entry), true);
      assert.equal(pool.take(role.entry.credentialKey), role.entry);
    }
    assert.equal(role.watch.mock.callCount(), 1);
  }
  assert.equal(pool.put(idle.entry), true);
  idle.simulateExit();
  active.simulateExit();
  await Promise.all([idle.entry.connection.process.exited, active.entry.connection.process.exited]);
  assert.equal(pool.size, 0, "idle exit removes the slot without checkout or invalidation");
  await pool.drain();
  await assert.rejects(fs.stat(idle.entry.cwd), { code: "ENOENT" });
  assert.ok((await fs.stat(active.entry.cwd)).isDirectory(), "a checked-out cwd still belongs to its caller");
});

function warmSearchFixture(t: TestContext, controls: {
  closeSession?: () => Promise<boolean>;
  discardSession?: () => Promise<void>;
} = {}) {
  const pool = createWarmRolePool({ enabled: () => true, disposed: () => false, ttlMs: 0 });
  const records: { cwd: string; closed: boolean; discarded: boolean }[] = [];
  const sessionDirs: string[] = [];
  const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
  t.after(async () => {
    await pool.drain();
    await Promise.all([...records.map(record => record.cwd), ...sessionDirs]
      .map(cwd => fs.rm(cwd, { recursive: true, force: true })));
  });
  const connect = (cwd: string) => {
    const record = { cwd, closed: false, discarded: false };
    records.push(record);
    const exit = Promise.withResolvers<void>();
    const process = { alive: true, exited: exit.promise };
    let handlers: Parameters<TierConnection["rebindHandlers"]>[0];
    const sessionId = `search-${records.length}`;
    return {
      process,
      async initialize() { return { protocolVersion: 1 }; },
      async newSession(sessionCwd: string) { sessionDirs.push(sessionCwd); return { sessionId, modes }; },
      getSessionState() { return { modes }; },
      rebindHandlers(next: typeof handlers) { handlers = next; },
      async promptWithoutUsageDeltas() {
        await handlers?.onUpdate?.({ sessionId, update: {
          sessionUpdate: "tool_call", toolCallId: "search", title: "search_web", kind: "search", status: "completed",
          rawOutput: [{ url: "https://example.org/source" }],
        } });
        return { stopReason: "end_turn" };
      },
      consumeNoticeCapture() {},
      async closeSession() { return controls.closeSession ? controls.closeSession() : true; },
      async discardSession() { record.discarded = true; await controls.discardSession?.(); },
      async close() { record.closed = true; process.alive = false; exit.resolve(); },
    } as unknown as TierConnection;
  };
  return { pool, records, sessionDirs, search(prepareRuntime: () => Promise<void> = async () => {}) {
    return runWebSearch({ query: "offline fixture" }, {
      signal: new AbortController().signal,
      reuse: pool,
      credentialKey: () => "credential-fixture",
      requireAuth: async () => {},
      prepareRuntime,
      connect,
    });
  } };
}

test("web search never pools a connection when session/close returns false or discard rejects", async t => {
  for (const [label, controls] of [
    ["close false", { closeSession: async () => false }],
    ["discard rejects", { discardSession: async () => { throw new Error("discard failed"); } }],
  ] as const) {
    await t.test(label, async t => {
      const f = warmSearchFixture(t, controls);
      assert.equal((await f.search()).sources[0].url, "https://example.org/source");
      assert.equal(f.pool.size, 0);
      assert.equal(f.records[0].discarded, true);
      assert.equal(f.records[0].closed, true);
      await assert.rejects(fs.stat(f.records[0].cwd), { code: "ENOENT" });
      await assert.rejects(fs.stat(f.sessionDirs[0]), { code: "ENOENT" });
    });
  }
});

test("web search fences checkout and return across invalidation during startup", async t => {
  const f = warmSearchFixture(t);
  const preparing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stale = f.search(async () => { preparing.resolve(); await release.promise; });
  try {
    await preparing.promise;
    f.pool.invalidate();
    await f.search();
    assert.equal(f.pool.size, 1);
  } finally {
    release.resolve();
    await stale.catch(() => undefined);
  }
  assert.equal((await stale).sources[0].url, "https://example.org/source");
  assert.equal(f.records.length, 2, "stale search must not take the new generation's connection");
  assert.equal(f.pool.size, 1, "stale connection must not refill the pool");
  assert.equal(f.records[0].closed, false);
  assert.equal(f.records[1].closed, true);
  await assert.rejects(fs.stat(f.records[1].cwd), { code: "ENOENT" });
  const fresh = f.pool.take("credential-fixture");
  assert.ok(fresh, "the custom credential identifies the retained connection");
  assert.equal(fresh.cwd, f.records[0].cwd);
  assert.equal(f.pool.put(fresh), true);
});

test("isNonPublicHost rejects IPv4-mapped IPv6 and CGNAT addresses while allowing public hosts", () => {
  for (const host of [
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "169.254.169.254",
    "192.0.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "localhost.",
    "sub.localhost.",
    "printer.local.",
    "metadata.google.internal.",
    "host.docker.internal",
    "printer.localdomain",
    "router.home.arpa",
    "metadata",
    "192.0.2.10",
    "198.51.100.20",
    "203.0.113.30",
    "[::ffff:7f00:1]",
    "[::ffff:a9fe:a9fe]",
    "::ffff:127.0.0.1",
    "[::ffff:198.18.0.1]",
    "[0:0:0:0:0:0:0:1]",
    "[::1]",
  ]) {
    assert.equal(isNonPublicHost(host), true, `expected ${host} to be non-public`);
  }
  for (const host of ["example.org", "8.8.8.8", "100.63.255.254", "100.128.0.1", "192.0.1.1", "198.17.255.254", "[::ffff:0808:0808]"]) {
    assert.equal(isNonPublicHost(host), false, `expected ${host} to be public`);
  }
});

test("runWebSearch excludes grounding redirects whose destination is rejected as non-public", async () => {
  await assert.rejects(
    runWebSearch({ query: "redirect to metadata" }, {
      requireAuth: async () => {},
      prepareRuntime: async () => {},
      signal: new AbortController().signal,
      resolveRedirect: async () => null,
      connect: cwd => {
        let handlers: {
          onUpdate?: (n: { sessionId: string; update: Record<string, unknown> }) => void;
          onPermission?: (p: Record<string, unknown>) => Promise<unknown>;
        } = {};
        return {
          process: { alive: true, exited: new Promise(() => {}) },
          async initialize() {
            return { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
          },
          async newSession(dir: string) {
            assert.equal(dir, cwd);
            return { sessionId: "s-redirect", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } };
          },
          getSessionState() { return { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }; },
          rebindHandlers(next: typeof handlers) { handlers = next ?? {}; },
          async promptWithoutUsageDeltas() {
            handlers.onUpdate?.({
              sessionId: "s-redirect",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "ws-redirect",
                title: "search_web",
                kind: "search",
                status: "completed",
                rawInput: { query: "redirect to metadata" },
                rawOutput: { content: "Found https://vertexaisearch.cloud.google.com/grounding-api-redirect/TOKEN_BAD" },
              },
            });
            return { stopReason: "end_turn" };
          },
          consumeNoticeCapture() { return undefined; },
          async closeSession() { return true; },
          async discardSession() {},
          async close() {},
        } as unknown as ReturnType<Parameters<typeof runWebSearch>[1]["connect"]>;
      },
    }),
    /no.*source|did not return/i,
  );
});

test("runWebSearch rejects non-public direct source URLs", async () => {
  await assert.rejects(
    runWebSearch({ query: "internal metadata" }, {
      requireAuth: async () => {},
      prepareRuntime: async () => {},
      signal: new AbortController().signal,
      connect: cwd => {
        let handlers: {
          onUpdate?: (n: { sessionId: string; update: Record<string, unknown> }) => void;
          onPermission?: (p: Record<string, unknown>) => Promise<unknown>;
        } = {};
        return {
          process: { alive: true, exited: new Promise(() => {}) },
          async initialize() {
            return { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
          },
          async newSession(dir: string) {
            assert.equal(dir, cwd);
            return { sessionId: "s-nonpublic", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } };
          },
          getSessionState() { return { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }; },
          rebindHandlers(next: typeof handlers) { handlers = next ?? {}; },
          async promptWithoutUsageDeltas() {
            handlers.onUpdate?.({
              sessionId: "s-nonpublic",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "ws-1",
                title: "search_web",
                kind: "search",
                status: "completed",
                rawInput: { query: "internal metadata" },
                rawOutput: { content: "Found http://127.0.0.1:8080/internal and http://169.254.169.254/latest/meta-data/" },
              },
            });
            return { stopReason: "end_turn" };
          },
          consumeNoticeCapture() { return undefined; },
          async closeSession() { return true; },
          async discardSession() {},
          async close() {},
        } as unknown as ReturnType<Parameters<typeof runWebSearch>[1]["connect"]>;
      },
    }),
    /no.*source|did not return/i,
  );
});

test("isNonPublicHost blocks non-public IPv6 transition/special forms and allows public equivalents", () => {
  for (const host of [
    "::7f00:1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::808:808",
    "2002:7f00:1::",
    "ff02::1",
    "fec0::1",
    "100::1",
    "::ffff:0:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
  ]) {
    assert.equal(isNonPublicHost(host), true, `expected ${host} to be blocked`);
  }
  for (const host of [
    "2001:4860:4860::8888",
    "64:ff9b::808:808",
    "2002:0808:0808::",
  ]) {
    assert.equal(isNonPublicHost(host), false, `expected ${host} to be allowed`);
  }
});

test("runWebSearch never follows grounding redirects on a non-default port", async t => {
  let fetches = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetches++;
    throw new Error("fetch must not be called for non-default port");
  });
  await runWebSearch({ query: "non-default port redirect" }, {
    requireAuth: async () => {},
    prepareRuntime: async () => {},
    signal: new AbortController().signal,
    connect: cwd => {
      let handlers: {
        onUpdate?: (n: { sessionId: string; update: Record<string, unknown> }) => void;
      } = {};
      return {
        process: { alive: true, exited: new Promise(() => {}) },
        async initialize() {
          return { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
        },
        async newSession(dir: string) {
          assert.equal(dir, cwd);
          return { sessionId: "s-port", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } };
        },
        getSessionState() { return { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }; },
        rebindHandlers(next: typeof handlers) { handlers = next ?? {}; },
        async promptWithoutUsageDeltas() {
          handlers.onUpdate?.({
            sessionId: "s-port",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "ws-port",
              title: "search_web",
              kind: "search",
              status: "completed",
              rawInput: { query: "non-default port redirect" },
              rawOutput: { content: "Found https://vertexaisearch.cloud.google.com:8443/grounding-api-redirect/PORT_TOKEN" },
            },
          });
          return { stopReason: "end_turn" };
        },
        consumeNoticeCapture() { return undefined; },
        async closeSession() { return true; },
        async discardSession() {},
        async close() {},
      } as unknown as ReturnType<Parameters<typeof runWebSearch>[1]["connect"]>;
    },
  });
  assert.equal(fetches, 0);
});

test("runWebSearch throws cancelled when aborted during redirect resolution", async () => {
  const controller = new AbortController();
  await assert.rejects(
    runWebSearch({ query: "abort during redirect" }, {
      requireAuth: async () => {},
      prepareRuntime: async () => {},
      signal: controller.signal,
      resolveRedirect: async () => {
        controller.abort();
        return new URL("https://example.com/result");
      },
      connect: cwd => {
        let handlers: {
          onUpdate?: (n: { sessionId: string; update: Record<string, unknown> }) => void;
        } = {};
        return {
          process: { alive: true, exited: new Promise(() => {}) },
          async initialize() {
            return { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
          },
          async newSession(dir: string) {
            assert.equal(dir, cwd);
            return { sessionId: "s-abort", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } };
          },
          getSessionState() { return { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }; },
          rebindHandlers(next: typeof handlers) { handlers = next ?? {}; },
          async promptWithoutUsageDeltas() {
            handlers.onUpdate?.({
              sessionId: "s-abort",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "ws-abort",
                title: "search_web",
                kind: "search",
                status: "completed",
                rawInput: { query: "abort during redirect" },
                rawOutput: { content: "Found https://vertexaisearch.cloud.google.com/grounding-api-redirect/ABORT_TOKEN" },
              },
            });
            return { stopReason: "end_turn" };
          },
          consumeNoticeCapture() { return undefined; },
          async closeSession() { return true; },
          async discardSession() {},
          async close() {},
        } as unknown as ReturnType<Parameters<typeof runWebSearch>[1]["connect"]>;
      },
    }),
    /cancel|abort/i,
  );
});
