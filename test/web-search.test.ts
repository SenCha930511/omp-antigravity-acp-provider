import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { OmpCommandContext } from "../extension/auth-sync.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import { TierConnection } from "../extension/runtime.mjs";
import { runWebSearch } from "../extension/web-search.ts";

const fixture = fileURLToPath(new URL("../../test/fixtures/web-search-acp.mjs", import.meta.url));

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
