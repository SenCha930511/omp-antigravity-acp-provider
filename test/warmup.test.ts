// Standby warmup lifecycle. Every connection here is a fake: no ACP process,
// no credential store and no model request is ever touched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { registerOmpAdapter } from "../extension/index.ts";
import { keychain, secretService } from "../extension/auth-sync.ts";
import { PROVIDER_MODEL_SELECTOR } from "../extension/omp-model-whitelist.ts";
import { AntigravityRuntime, type TierConnection } from "../extension/runtime.mjs";
const realSetTimeout = globalThis.setTimeout;

const MODEL_ID = "gemini-3.8-flash";
const QUOTA_TEXT = [
  "### Quota Limits",
  "- **Gemini Models**",
  "  - **weekly:** 96% remaining (resets Nov 14, 2026, 13:50 UTC)",
].join("\n");

async function settle(context: TestContext): Promise<void> {
  for (let iteration = 0; iteration < 8; iteration++) {
    context.mock.timers.tick(2_000);
    await Promise.resolve();
  }
}

async function waitFor(context: TestContext, predicate: () => boolean, label: string): Promise<void> {
  for (let iteration = 0; iteration < 64; iteration++) {
    if (predicate()) return;
    await settle(context);
  }
  throw new Error(`no progress waiting for ${label}`);
}

// Real I/O (the CLI version probe or the MCP server listen) needs real time as
// well as the fake clock used by the rest of the warmup harness.
async function waitForReal(context: TestContext, predicate: () => boolean, label: string): Promise<void> {
  for (let iteration = 0; iteration < 128; iteration++) {
    if (predicate()) return;
    context.mock.timers.tick(2_000);
    await new Promise<void>(resolve => realSetTimeout(resolve, 10));
  }
  throw new Error(`no progress waiting for ${label}`);
}

async function driveToSettlement(context: TestContext, pending: Promise<unknown>, label: string): Promise<void> {
  let state: "pending" | "fulfilled" | "rejected" = "pending";
  void pending.then(
    () => { state = "fulfilled"; },
    () => { state = "rejected"; },
  );
  for (let iteration = 0; iteration < 128; iteration++) {
    await Promise.resolve();
    if (state === "fulfilled") return;
    if (state === "rejected") {
      await pending;
      return;
    }
    context.mock.timers.tick(2_000);
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => realSetTimeout(resolve, 1));
  }
  throw new Error(`no settlement for ${label} after bounded fake-clock advance`);
}

interface FakeHandlers {
  onUpdate?: (notification: unknown) => unknown;
  onPermission?: (request: unknown) => unknown;
}

type FakeOptions = Record<string, unknown> & { handlers?: FakeHandlers; ompPurpose?: string; ompNativeTools?: string };

let sessionCounter = 0;
const fakeClockContexts = new WeakSet<TestContext>();

class FakeConnection {
  readonly options: FakeOptions;
  handlers: FakeHandlers | undefined;
  private readonly exited = Promise.withResolvers<void>();
  readonly closedPromise = Promise.withResolvers<void>();
  readonly process = { alive: true, pid: 4_242, generation: 1, exited: this.exited.promise };
  activePrompts = 0;
  initializeCalls = 0;
  newSessionCalls = 0;
  promptCalls = 0;
  closeCalls = 0;
  rebound = 0;
  closed = false;
  failInitialize = false;
  hangInitialize = false;
  sessionGate: Promise<void> | undefined;
  sessionId = `warmup-fixture-${++sessionCounter}`;
  currentModel = MODEL_ID;
  currentMode = "yolo";
  mcpHttp = false;
  mcpServers: unknown[] = [];
  promptGate?: Promise<void>;
  private readonly settled = Promise.withResolvers<void>();
  private abortInitialize?: () => void;

  constructor(options: FakeOptions) {
    this.options = options;
    this.handlers = options.handlers;
  }

  initialized(): Promise<void> {
    return this.settled.promise;
  }

  private state() {
    return {
      configOptions: [
        {
          id: "model", name: "Model", category: "model", type: "select", currentValue: this.currentModel,
          options: [{ value: MODEL_ID, name: "Gemini 3.8 Flash" }],
        },
        {
          id: "mode", name: "Mode", category: "mode", type: "select", currentValue: this.currentMode,
          options: [{ value: "yolo", name: "Yolo" }, { value: "default", name: "Default" }],
        },
      ],
    };
  }

  async initialize(signal?: AbortSignal) {
    this.initializeCalls += 1;
    if (this.failInitialize) {
      this.settled.resolve();
      throw new Error("synthetic initialize failure");
    }
    if (this.hangInitialize) {
      const pending = Promise.withResolvers<never>();
      const onAbort = () => pending.reject(new Error("synthetic initialize abort"));
      this.abortInitialize = onAbort;
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      try {
        await pending.promise;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        if (this.abortInitialize === onAbort) this.abortInitialize = undefined;
      }
    }
    this.settled.resolve();
    return {
      protocolVersion: 1,
      agentCapabilities: this.mcpHttp ? { mcpCapabilities: { http: true } } : {},
    };
  }

  async newSession(_cwd?: string, _signal?: AbortSignal, mcpServers: unknown[] = []) {
    this.newSessionCalls += 1;
    this.mcpServers = mcpServers;
    await this.sessionGate;
    return { sessionId: this.sessionId, ...this.state() };
  }

  getSessionState() {
    return this.state();
  }

  async setModel(_sessionId: string, modelId: string) {
    this.currentModel = modelId;
  }

  async setMode(_sessionId: string, mode: string) {
    this.currentMode = mode;
  }

  async prompt(request: { sessionId: string }) {
    this.promptCalls += 1;
    await this.promptGate;
    this.handlers?.onUpdate?.({
      sessionId: request.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ANSWER" } },
    });
    return { stopReason: "end_turn" };
  }

  async waitForUsageCommand() {
    return true;
  }

  async promptWithoutUsageDeltas(request: { sessionId: string }) {
    this.handlers?.onUpdate?.({
      sessionId: request.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: QUOTA_TEXT } },
    });
    return { stopReason: "end_turn" };
  }

  // The adapter rebinds the OMP handlers in place instead of respawning.
  rebindHandlers(next: FakeHandlers | undefined) {
    this.handlers = next;
    this.rebound += 1;
  }

  async discardSession() {}
  async confirmReplacement() {}
  async retireForReplacement() {}
  setOmpContextWindow() {}
  setOmpSystemInstructions() {}
  setOmpSessionKind() {}
  muteSteerChunks() {}
  holdPromptWatchdog() { return () => {}; }
  takeCompactionNotices() { return []; }

  async close() {
    if (this.closed) return;
    this.closeCalls += 1;
    this.closed = true;
    this.process.alive = false;
    this.closedPromise.resolve();
    this.exited.resolve();
    const abort = this.abortInitialize;
    this.abortInitialize = undefined;
    abort?.();
  }
}

interface AdapterHandle {
  created: FakeConnection[];
  stateDir: string;
  hooks: Map<string, (event: unknown, ctx: unknown) => unknown>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  provider: { models: Array<{ id: string }>; streamSimple: (model: unknown, context: unknown, options: unknown) => AsyncIterable<unknown>; usage?: { fetchUsage: (params: { signal?: AbortSignal }) => Promise<{ limits: unknown[] } | null> } };
  providerRegistrations: () => number;
  shutdown: () => Promise<unknown>;
  restore: () => Promise<void>;
}

async function startAdapter(context: TestContext, config: {
  seedCache?: boolean;
  isolateHome?: boolean;
  env?: Record<string, string | undefined>;
  configJson?: unknown;
  contextJson?: unknown;
  configure?: (connection: FakeConnection, index: number, created: FakeConnection[]) => void;
} = {}): Promise<AdapterHandle> {
  if (!fakeClockContexts.has(context)) {
    fakeClockContexts.add(context);
    context.mock.timers.enable({ apis: ["setTimeout"] });
  }
  context.after(() => { context.mock.timers.reset(); });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-warmup-"));
  const state = path.join(root, "state");
  const geminiHome = path.join(root, "gemini");
  const home = path.join(root, "home");
  const cli = path.join(root, "agy-fixture");
  await fs.mkdir(state, { recursive: true });
  await fs.mkdir(geminiHome, { recursive: true });
  if (config.isolateHome) await fs.mkdir(home, { recursive: true });
  await fs.writeFile(cli, "#!/bin/sh\nexit 0\n");
  await fs.chmod(cli, 0o755);
  if (config.seedCache !== false) {
    await fs.writeFile(path.join(state, "models-cache.json"), JSON.stringify({
      schemaVersion: 2,
      models: [{ modelId: MODEL_ID, name: "Gemini 3.8 Flash", selector: true }],
    }));
  }
  if (config.configJson !== undefined) {
    await fs.writeFile(path.join(state, "config.json"), JSON.stringify(config.configJson));
  }
  if (config.contextJson !== undefined) {
    await fs.writeFile(path.join(state, "context.json"), JSON.stringify(config.contextJson));
  }

  const previousEnv = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined) => {
    if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const previousKeychain = keychain.present;
  const previousSecret = secretService.present;
  keychain.present = async () => false;
  secretService.present = async () => false;

  if (config.isolateHome) {
    setEnv("HOME", home);
    if (process.platform === "win32") setEnv("USERPROFILE", home);
  }
  setEnv("AGY_ACP_BIN", cli);
  setEnv("GEMINI_HOME", geminiHome);
  setEnv("GEMINI_API_KEY", "offline-fixture");
  setEnv("OMP_ACP_WARMUP", "on");
  for (const [key, value] of Object.entries(config.env ?? {})) setEnv(key, value);

  const created: FakeConnection[] = [];
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  let provider: AdapterHandle["provider"] | undefined;
  let providerRegistrations = 0;
  try {
    await registerOmpAdapter({
      on: (name, handler) => { hooks.set(name, handler as (event: unknown, ctx: unknown) => unknown); },
      registerTool() {},
      registerCommand: (name, command) => {
        commands.set(name, command as unknown as { handler: (args: string, ctx: unknown) => Promise<void> });
      },
      registerProvider: (_name, value) => {
        provider = value as AdapterHandle["provider"];
        providerRegistrations++;
      },
    }, state, (options: ConstructorParameters<typeof TierConnection>[0]) => {
      const connection = new FakeConnection(options as unknown as FakeOptions);
      const index = created.length;
      created.push(connection);
      config.configure?.(connection, index, created);
      return connection as unknown as TierConnection;
    }, { warmup: true });
  } catch (error) {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    keychain.present = previousKeychain;
    secretService.present = previousSecret;
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }

  const shutdown = async () => await hooks.get("session_shutdown")?.({}, {});
  let restored = false;
  return {
    created,
    stateDir: state,
    hooks,
    commands,
    provider: provider!,
    providerRegistrations: () => providerRegistrations,
    shutdown,
    async restore() {
      if (restored) return;
      restored = true;
      try { await shutdown(); } catch { /* A fixture teardown must not mask the test result. */ }
      keychain.present = previousKeychain;
      secretService.present = previousSecret;
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

async function streamOnce(
  handle: AdapterHandle,
  context: unknown = { messages: [{ role: "user", content: "synthetic", timestamp: 1 }], tools: [] },
): Promise<Array<{ type: string }>> {
  const model = handle.provider.models[0];
  if (!model) throw new Error("fixture catalog did not expose a model");
  const events: Array<{ type: string }> = [];
  for await (const event of handle.provider.streamSimple(model, context, {})) {
    events.push(event as { type: string });
  }
  return events;
}

async function warmStandby(context: TestContext, handle: AdapterHandle): Promise<FakeConnection> {
  handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
  await waitFor(context, () => handle.created.length === 1, "the warmup connection");
  const warm = handle.created[0]!;
  await warm.initialized();
  await settle(context);
  return warm;
}

test("no warmup when the environment disables it or the value is unknown", async t => {
  for (const value of ["off", "sometimes"]) {
    const handle = await startAdapter(t, { env: { OMP_ACP_WARMUP: value } });
    try {
      handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
      await settle(t);
      assert.equal(handle.created.length, 0, `OMP_ACP_WARMUP=${value} must not spawn`);
    } finally {
      await handle.restore();
    }
  }
});

test("another provider's same-named model never warms this adapter", async t => {
  const handle = await startAdapter(t);
  try {
    handle.hooks.get("model_select")?.({ provider: "google", modelId: MODEL_ID }, {});
    await settle(t);
    assert.equal(handle.created.length, 0, "another provider must never spawn an ACP process");
  } finally {
    await handle.restore();
  }
});

test("switching away closes standby and an active pool skips redundant warmup", async t => {
  const handle = await startAdapter(t);
  try {
    const warm = await warmStandby(t, handle);
    handle.hooks.get("model_select")?.({ provider: "openai" }, {});
    await waitFor(t, () => warm.closed, "standby close on provider switch");

    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await waitFor(t, () => handle.created.length === 2 && handle.created[1]!.initializeCalls === 1, "second warmup");
    const second = handle.created[1]!;
    await second.initialized();
    await settle(t);

    await streamOnce(handle);
    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await settle(t);
    assert.equal(handle.created.length, 2, "an active pool must not spawn a redundant standby");
  } finally {
    await handle.restore();
  }
});

test("an idle standby expires after its TTL", async t => {
  const handle = await startAdapter(t, { env: { OMP_ACP_STANDBY_TTL_MS: "1000" } });
  try {
    const warm = await warmStandby(t, handle);
    await settle(t);
    assert.equal(warm.closed, true, "an idle standby must be closed after the TTL");
  } finally {
    await handle.restore();
  }
});

test("invalid context budgets do not block provider registration", async t => {
  const handle = await startAdapter(t, { contextJson: { defaults: { maxTokens: 999_999 } } });
  try {
    assert.ok(handle.provider.models.length > 0, "the offline catalog must still register");
  } finally {
    await handle.restore();
  }
});

test("no warmup without a usable provider target", async t => {
  // No env override, no CLI on PATH, and a "cli" preference: the launch plan
  // cannot name a target, so warmup must stay silent instead of spawning.
  const handle = await startAdapter(t, {
    isolateHome: true,
    env: { PATH: "", AGY_ACP_BIN: undefined },
    configJson: { runtimeSource: "cli" },
  });
  try {
    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await settle(t);
    assert.equal(handle.created.length, 0, "a plan without a target must not spawn");
  } finally {
    await handle.restore();
  }
});

test("no warmup when no local login is ready", async t => {
  const handle = await startAdapter(t, { env: { GEMINI_API_KEY: undefined } });
  try {
    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await settle(t);
    assert.equal(handle.created.length, 0, "an unauthenticated adapter must not spawn");
  } finally {
    await handle.restore();
  }
});

test("managed catalog and turns use the isolated primary profile before and after startup", async t => {
  const handle = await startAdapter(t, {
    isolateHome: true,
    seedCache: false,
    configJson: { runtimeSource: "managed-acp" },
    env: { AGY_ACP_BIN: undefined, GEMINI_API_KEY: undefined, AGY_ACP_FORCE_FILE_STORAGE: undefined },
  });
  try {
    const runtimeDir = path.join(os.homedir(), ".local", "opt", "agy-acp", "current");
    await fs.mkdir(runtimeDir, { recursive: true });
    // Only target resolution sees this file. FakeConnection owns the transport.
    await fs.writeFile(path.join(runtimeDir, "agy_acp_server.exe"), "", { mode: 0o700 });
    const profileHome = path.join(handle.stateDir, "profiles", "primary");
    const profile = path.join(profileHome, "antigravity-acp");
    await fs.mkdir(profile, { recursive: true });
    await fs.writeFile(path.join(profile, "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }));

    // The legacy keychain entry must not satisfy the isolated profile.
    keychain.present = async macAccount => macAccount === "antigravity-acp";
    const command = handle.commands.get("antigravity-acp")!;
    const notices: string[] = [];
    const ctx = { ui: { notify: (text: string) => { notices.push(text); } } };
    await assert.rejects(command.handler("refresh", ctx), /not signed in/);
    assert.equal(handle.created.length, 0, "a CLI-only login must not open a managed session on cold start");

    await fs.writeFile(path.join(profile, "antigravity-oauth-token"),
      JSON.stringify({ auth_method: "consumer", token: { refresh_token: "fixture-refresh" } }));
    await command.handler("refresh", ctx);
    await command.handler("refresh", ctx);
    assert.ok(notices.at(-1)?.includes(MODEL_ID));
    const events = await streamOnce(handle);
    assert.ok(events.some(event => event.type === "text_delta"), "the following turn must reach the authenticated agent");
  } finally {
    await handle.restore();
  }
});

test("a successful initialize publishes the standby and the first binding reuses it", async t => {
  const handle = await startAdapter(t);
  try {
    const warm = await warmStandby(t, handle);
    assert.equal(warm.initializeCalls, 1);
    assert.equal(warm.newSessionCalls, 0, "warmup must never create a throwaway session");
    assert.equal(warm.rebound, 0);

    const events = await streamOnce(handle);
    assert.equal(handle.created.length, 1, "the standby must be reused instead of respawned");
    assert.equal(warm.rebound, 1, "the binding handlers are rebound on the warmed transport");
    assert.equal(warm.newSessionCalls, 1, "the binding creates its own session");
    assert.equal(warm.promptCalls, 1);
    assert.ok(events.some(event => event.type === "text_delta"), "the rebound handlers must carry the reply");
    assert.ok(!events.some(event => event.type === "error"), "the turn must not fail");
  } finally {
    await handle.restore();
  }
});

test("session_start warms only after the startup discovery connection closes", async t => {
  const liveAtCreation: number[] = [];
  const handle = await startAdapter(t, {
    seedCache: false,
    configure: (_connection, index, created) => {
      liveAtCreation[index] = created.slice(0, index).filter(connection => !connection.closed).length;
    },
  });
  try {
    await handle.hooks.get("session_start")?.({}, {});
    await waitFor(t, () => handle.created.length === 2, "discovery and then warmup");
    assert.equal(handle.created[0]!.newSessionCalls, 1, "discovery opens its own temporary session");
    assert.equal(handle.created[0]!.closed, true, "discovery closes before warmup starts");
    assert.equal(liveAtCreation[1], 0, "warmup must not overlap the discovery process");
    const warm = handle.created[1]!;
    await warm.initialized();
    await settle(t);
    assert.equal(warm.newSessionCalls, 0, "warmup never opens a session");
  } finally {
    await handle.restore();
  }
});

test("startup discovery adds the adapter to OMP's model whitelist", async t => {
  const handle = await startAdapter(t, { seedCache: false, env: { OMP_ACP_WARMUP: "off" } });
  const configPath = path.join(path.dirname(handle.stateDir), "config.yml");
  try {
    await fs.writeFile(configPath, "enabledModels:\n  - nchc/one\n");
    await handle.hooks.get("session_start")?.({}, {});
    await waitForReal(t, () => handle.provider.models.some(model => model.id === MODEL_ID), "startup discovery");
    await waitForReal(t, () => {
      try { return readFileSync(configPath, "utf8").includes(PROVIDER_MODEL_SELECTOR); } catch { return false; }
    }, "model whitelist update");
    assert.match(readFileSync(configPath, "utf8"), /- "antigravity-acp-provider\/\*"/);
  } finally {
    await handle.restore();
  }
});

test("session_start returns while startup discovery is still waiting on ACP", async t => {
  const gate = Promise.withResolvers<void>();
  const handle = await startAdapter(t, {
    seedCache: false,
    configure: connection => { connection.sessionGate = gate.promise; },
  });
  try {
    const start = handle.hooks.get("session_start");
    if (!start) throw new Error("the adapter did not register session_start");
    let settled = false;
    const pending = Promise.resolve(start({}, {})).then(() => { settled = true; });
    for (let iteration = 0; iteration < 64 && !settled; iteration++) {
      await Promise.resolve();
      t.mock.timers.tick(1);
    }
    // OMP fails a handler that runs past its 30-second budget, which used to
    // drop every hook this extension registers for the rest of the session.
    assert.equal(settled, true, "session_start must not await the startup discovery");
    // The refresh still runs in the background and opens its discovery
    // connection; preparation touches the filesystem, so wait on real time.
    for (let iteration = 0; iteration < 128 && handle.created.length === 0; iteration++) {
      const delay = Promise.withResolvers<void>();
      realSetTimeout(delay.resolve, 5);
      await delay.promise;
    }
    assert.equal(handle.created.length, 1, "the background refresh still starts its discovery connection");
    assert.equal(handle.created[0]!.newSessionCalls, 1);
    gate.resolve();
    await pending;
  } finally {
    gate.resolve();
    await handle.restore();
  }
});

test("account invalidation prevents an in-flight startup refresh from publishing", async t => {
  t.mock.method(AntigravityRuntime.prototype, "loginGoogle", async () => {});
  const gate = Promise.withResolvers<void>();
  const handle = await startAdapter(t, {
    seedCache: false,
    env: { OMP_ACP_WARMUP: "off" },
    configure: connection => { connection.sessionGate = gate.promise; },
  });
  const configPath = path.join(path.dirname(handle.stateDir), "config.yml");
  const previousKeychainApplicable = keychain.applicable;
  const previousSecretApplicable = secretService.applicable;
  keychain.applicable = false;
  secretService.applicable = false;
  try {
    await fs.writeFile(configPath, "enabledModels:\n  - nchc/one\n");
    const start = handle.hooks.get("session_start");
    if (!start) throw new Error("the adapter did not register session_start");
    await start({}, {});
    await waitFor(t, () => handle.created[0]?.newSessionCalls === 1, "the old account's startup discovery");

    const command = handle.commands.get("antigravity-acp");
    if (!command) throw new Error("the adapter did not register its command");
    const beforeLogin = handle.providerRegistrations();
    const login = command.handler("login", {
      ui: { notify() {}, input: async () => undefined },
    });
    const loginSettled = login.then(() => undefined, () => undefined);
    // Login invalidation crosses real filesystem work, so give it real time
    // instead of the fake-clock microtask turns used by the warmup helpers.
    let invalidated = false;
    for (let iteration = 0; iteration < 256 && !invalidated; iteration++) {
      invalidated = handle.providerRegistrations() > beforeLogin;
      if (invalidated) break;
      const delay = Promise.withResolvers<void>();
      realSetTimeout(delay.resolve, 5);
      await delay.promise;
    }
    assert.ok(invalidated, "login must invalidate the previous account's catalog");
    const publishedRegistrations = handle.providerRegistrations();
    const publishedModels = handle.provider.models.map(model => model.id);
    assert.ok(publishedModels.length > 0, "invalidation must publish the offline fallback catalog");

    gate.resolve();
    await driveToSettlement(t, loginSettled, "login after account invalidation");
    await settle(t);
    assert.equal(handle.providerRegistrations(), publishedRegistrations,
      "the stale startup refresh must not re-register providers");
    assert.deepEqual(handle.provider.models.map(model => model.id), publishedModels,
      "the stale startup refresh must not replace the invalidated catalog");
    assert.match(readFileSync(configPath, "utf8"), /- "antigravity-acp-provider\/\*"/);
  } finally {
    gate.resolve();
    keychain.applicable = previousKeychainApplicable;
    secretService.applicable = previousSecretApplicable;
    await handle.restore();
  }
});

test("an initialize failure is ignored and the next turn spawns cold", async t => {
  const handle = await startAdapter(t, { configure: (connection, index) => { if (index === 0) connection.failInitialize = true; } });
  try {
    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await waitFor(t, () => handle.created.length === 1, "the warmup connection");
    const warm = handle.created[0]!;
    await waitFor(t, () => warm.closed, "the failed warmup connection to close");
    assert.equal(warm.newSessionCalls, 0);

    const events = await streamOnce(handle);
    assert.equal(handle.created.length, 2, "a failed standby leaves the cold path intact");
    assert.equal(handle.created[1]!.newSessionCalls, 1);
    assert.ok(events.some(event => event.type === "text_delta"));
    assert.ok(!events.some(event => event.type === "error"));
  } finally {
    await handle.restore();
  }
});

test("an aborted initialize is never published or handed to a turn", async t => {
  const handle = await startAdapter(t, { configure: (connection, index) => { if (index === 0) connection.hangInitialize = true; } });
  try {
    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await waitFor(t, () => handle.created.length === 1 && handle.created[0]!.initializeCalls === 1, "the hanging warmup");
    const warm = handle.created[0]!;

    const events = await streamOnce(handle);
    assert.equal(handle.created.length, 2, "a pending standby must not be hijacked by a turn");
    assert.equal(warm.rebound, 0);
    assert.equal(warm.newSessionCalls, 0);
    assert.ok(events.some(event => event.type === "text_delta"));

    await handle.shutdown();
    assert.equal(warm.closed, true, "shutdown must stop the in-flight warmup");
    assert.equal(warm.newSessionCalls, 0, "shutdown must never create a session");
  } finally {
    await handle.restore();
  }
});

test("a tool policy change evicts the standby instead of reusing it", async t => {
  const handle = await startAdapter(t);
  try {
    const warm = await warmStandby(t, handle);
    const command = handle.commands.get("antigravity-acp");
    if (!command) throw new Error("the adapter did not register its command");
    await command.handler("native-tools disabled", { ui: { notify() {} } });
    assert.equal(warm.closed, true, "a policy change must close the stale standby");

    const events = await streamOnce(handle);
    assert.equal(handle.created.length, 2);
    assert.equal(warm.rebound, 0, "the stale standby must never serve a turn");
    assert.equal(handle.created[1]!.options.ompNativeTools, "disabled");
    assert.ok(events.some(event => event.type === "text_delta"));
  } finally {
    await handle.restore();
  }
});

test("a permission change evicts the standby", async t => {
  const handle = await startAdapter(t);
  try {
    const warm = await warmStandby(t, handle);
    const command = handle.commands.get("antigravity-acp");
    if (!command) throw new Error("the adapter did not register its command");
    await command.handler("permissions yolo", { ui: { notify() {} } });
    assert.equal(warm.closed, true, "a permission change must close the stale standby");
  } finally {
    await handle.restore();
  }
});

test("quota discovery never consumes a standby", async t => {
  const handle = await startAdapter(t);
  try {
    const warm = await warmStandby(t, handle);
    const usage = handle.provider.usage;
    if (!usage) throw new Error("the provider did not register usage");
    const controller = new AbortController();
    t.after(() => controller.abort());
    const pending = usage.fetchUsage({ signal: controller.signal });
    await settle(t);
    await waitFor(t, () => handle.created.find(connection => connection.options.ompPurpose === "quota")?.closed === true,
      "the short-lived quota connection to finish its bounded grace and close");
    const report = await pending;
    assert.ok(report && report.limits.length > 0, "the fixture quota reply must parse");
    const quota = handle.created.find(connection => connection.options.ompPurpose === "quota");
    assert.ok(quota, "quota must run on its own connection");
    assert.ok(quota.options.cwd && path.basename(quota.options.cwd).startsWith("omp-antigravity-acp-quota-"),
      "quota must run in an ephemeral directory outside the project workspace");
    await assert.rejects(fs.stat(quota.options.cwd), { code: "ENOENT" },
      "ephemeral quota working directory must be cleaned up after close");
    assert.notEqual(quota, warm);
    assert.equal(warm.rebound, 0, "quota must not take the standby handlers");
    assert.equal(warm.closed, false, "quota must leave the standby warm");

    const events = await streamOnce(handle);
    assert.equal(warm.rebound, 1, "the standby is still available to the next turn");
    assert.ok(events.some(event => event.type === "text_delta"));
  } finally {
    await handle.restore();
  }
});

test("logout waits for live discovery and quota connections before credential removal", async t => {
  for (const scenario of ["discovery", "quota"] as const) {
    const gate = Promise.withResolvers<void>();
    let source: Promise<unknown> | undefined;
    let logout: Promise<void> | undefined;
    const handle = await startAdapter(t, {
      seedCache: scenario === "quota",
      configure: connection => { connection.sessionGate = gate.promise; },
    });
    try {
      const command = handle.commands.get("antigravity-acp");
      if (!command) throw new Error("the adapter did not register its command");
      let direct: FakeConnection | undefined;
      if (scenario === "discovery") {
        const start = handle.hooks.get("session_start");
        if (!start) throw new Error("the adapter did not register session_start");
        source = Promise.resolve(start({}, {}));
        for (let iteration = 0; iteration < 64 && handle.created[0]?.newSessionCalls !== 1; iteration++) {
          t.mock.timers.tick(1);
          await Promise.resolve();
        }
        direct = handle.created[0];
      } else {
        await warmStandby(t, handle);
        const usage = handle.provider.usage;
        if (!usage) throw new Error("the provider did not register usage");
        source = usage.fetchUsage({});
        for (let iteration = 0; iteration < 64; iteration++) {
          direct = handle.created.find(connection => connection.options.ompPurpose === "quota" && connection.newSessionCalls > 0);
          if (direct) break;
          t.mock.timers.tick(1);
          await Promise.resolve();
        }
      }
      if (!direct) throw new Error(`${scenario} did not reach its gated session setup`);
      const active = direct;
      let credentialChecksWhileLive = 0;
      keychain.present = async () => {
        if (!active.closed) credentialChecksWhileLive++;
        return false;
      };
      let logoutFinished = false;
      logout = command.handler("logout", { ui: { notify() {} } }).finally(() => { logoutFinished = true; });
      // Stay below the coordinator's ten-second process-exit grace: a correct
      // implementation is still waiting here, not timing out and deleting.
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      const finishedBeforeRelease = logoutFinished;
      gate.resolve();
      await driveToSettlement(t, Promise.all([logout, source]), `${scenario} completion after gate release`);
      assert.equal(finishedBeforeRelease, false,
        `${scenario}: logout must not finish credential removal while the direct connection is live`);
      assert.equal(credentialChecksWhileLive, 0,
        `${scenario}: credential stores must not be inspected before the direct connection exits`);
      assert.equal(active.closed, true, `${scenario}: the fixture connection closes after its gated work`);
    } finally {
      gate.resolve();
      try {
        await driveToSettlement(t, Promise.allSettled([source, logout]), `${scenario} gated cleanup`);
      } finally {
        // stopWarmup's two-second escape timer uses this mocked clock too;
        // drive it instead of leaving shutdown and restore pending forever.
        await driveToSettlement(t, handle.restore(), `${scenario} adapter restore`);
      }
    }
  }
});

test("shutdown closes a published standby without creating a session", async t => {
  const handle = await startAdapter(t);
  try {
    const warm = await warmStandby(t, handle);
    await handle.shutdown();
    assert.equal(warm.closed, true);
    assert.equal(warm.newSessionCalls, 0, "warmup never opens a session, even at shutdown");
    assert.equal(handle.created.length, 1, "shutdown must not spawn replacement connections");
  } finally {
    await handle.restore();
  }
});

function isLaunchCommand(value: unknown): value is { command: string; args: string[] } {
  if (value === null || typeof value !== "object") return false;
  const command = Reflect.get(value, "command");
  const args = Reflect.get(value, "args");
  return typeof command === "string" && Array.isArray(args) && args.every(arg => typeof arg === "string");
}

interface CliRuntimeFixture {
  root: string;
  gemini: string;
  env: Record<string, string | undefined>;
}

async function cliRuntimeFixture(): Promise<CliRuntimeFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bridge-agent-"));
  const bin = path.join(root, "bin");
  const gemini = path.join(root, "gemini");
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(gemini, { recursive: true });
  const posix = path.join(bin, "agy");
  const windows = path.join(bin, "agy.cmd");
  await fs.writeFile(posix, "#!/bin/sh\nif [ \"$1\" = \"acp\" ] && [ \"$2\" = \"--version\" ]; then echo 1.5.30; exit 0; fi\nexit 0\n");
  await fs.writeFile(windows, "@echo off\r\nif \"%~1\"==\"acp\" if \"%~2\"==\"--version\" echo 1.5.30\r\nexit /b 0\r\n");
  await fs.chmod(posix, 0o755);
  return {
    root,
    gemini,
    env: {
      AGY_ACP_BIN: undefined,
      GEMINI_HOME: gemini,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    },
  };
}

test("native tools disabled launches the agy CLI with the tool-less bridge agent", async t => {
  const fixture = await cliRuntimeFixture();
  const handle = await startAdapter(t, { env: fixture.env });
  try {
    const events = await streamOnce(handle);
    assert.ok(events.some(event => event.type === "text_delta"));
    const inference = handle.created.find(connection => connection.options.ompNativeTools === "disabled");
    assert.ok(inference, "the inference connection must run with native tools disabled");
    const launch = inference.options.launch;
    assert.ok(isLaunchCommand(launch), "the inference connection must carry a launch command");
    assert.deepEqual(launch.args.slice(-2), ["--agent", "omp-acp-bridge"]);
    const profileHome = path.join(handle.stateDir, "profiles", "primary");
    const definition = await fs.readFile(path.join(profileHome, "config", "agents", "omp-acp-bridge.md"), "utf8");
    assert.match(definition, /^tools: \[\]$/m);
    assert.match(definition, /^inheritMcp: true$/m);
    assert.match(definition, /^excludeDefaultComponents: true$/m);
  } finally {
    await handle.restore();
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("native tools disabled warmup reuses the CLI launch with the bridge agent", async t => {
  const fixture = await cliRuntimeFixture();
  const handle = await startAdapter(t, { env: fixture.env });
  try {
    handle.hooks.get("model_select")?.({ provider: "antigravity-acp-provider" }, {});
    await waitForReal(t, () => handle.created.length === 1, "the CLI warmup connection");
    const warm = handle.created[0]!;
    await warm.initialized();
    await settle(t);
    const launch = warm.options.launch;
    assert.ok(isLaunchCommand(launch), "the warm connection must carry a launch command");
    assert.deepEqual(launch.args.slice(-2), ["--agent", "omp-acp-bridge"]);
    const events = await streamOnce(handle);
    assert.ok(events.some(event => event.type === "text_delta"));
    assert.equal(handle.created.length, 1, "the warm CLI standby must serve the turn");
    assert.equal(warm.newSessionCalls, 1);
  } finally {
    await handle.restore();
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

interface BridgeDescriptor {
  type: string;
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

function isBridgeDescriptor(value: unknown): value is BridgeDescriptor {
  if (value === null || typeof value !== "object") return false;
  return Reflect.get(value, "type") === "http"
    && typeof Reflect.get(value, "name") === "string"
    && typeof Reflect.get(value, "url") === "string";
}

async function listBridgeTools(server: BridgeDescriptor): Promise<Array<{ name?: string; description?: string; inputSchema?: unknown }>> {
  const authorization = server.headers?.find(header => header.name.toLowerCase() === "authorization")?.value;
  assert.ok(authorization, "the bridge descriptor must carry its bearer token");
  const response = await fetch(server.url, {
    method: "POST",
    headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const events = text.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice("data: ".length));
  assert.ok(events.length > 0, "the bridge must answer tools/list with a data event");
  const body = JSON.parse(events[events.length - 1]!) as {
    result?: { tools?: Array<{ name?: string; description?: string; inputSchema?: unknown }> };
  };
  return body.result?.tools ?? [];
}

test("restores inlined OMP tool descriptions on the MCP bridge", async t => {
  const gate = Promise.withResolvers<void>();
  const handle = await startAdapter(t, {
    configure: connection => {
      connection.mcpHttp = true;
      connection.promptGate = gate.promise;
    },
  });
  try {
    const pending = streamOnce(handle, {
      messages: [{ role: "user", content: "synthetic", timestamp: 1 }],
      tools: [{
        name: "read",
        description: "",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      }],
      systemPrompt: [
        "Session instructions",
        "## functions",
        "namespace functions {",
        "// Read a file.",
        "//",
        "// Examples:",
        "// read(path=\"x\")",
        "type read = (_: {",
        "// File path.",
        "path: string,",
        "});",
        "} // namespace functions",
      ].join("\n"),
    });
    await waitForReal(t, () => handle.created.some(connection => connection.mcpServers.length > 0), "the MCP bridge descriptor");
    const connection = handle.created.find(candidate => candidate.mcpServers.length > 0);
    assert.ok(connection, "the inference connection must pass an MCP server to the ACP session");
    const bridge = connection.mcpServers.find(isBridgeDescriptor);
    assert.ok(bridge, "the pi-bridge descriptor must reach the ACP session");
    const listed = await listBridgeTools(bridge);
    const read = listed.find(entry => entry.name === "omp_read");
    assert.ok(read, "the bridge must list the projected read tool");
    assert.equal(read.description, "Read a file.\n\nExamples:\nread(path=\"x\")");
    const schema = read.inputSchema;
    assert.ok(schema && typeof schema === "object" && !Array.isArray(schema));
    const properties = Reflect.get(schema, "properties");
    assert.ok(properties && typeof properties === "object" && !Array.isArray(properties));
    const path = Reflect.get(properties, "path");
    assert.ok(path && typeof path === "object" && !Array.isArray(path));
    assert.equal(Reflect.get(path, "description"), "File path.");
    gate.resolve();
    const events = await pending;
    assert.ok(events.some(event => event.type === "text_delta"));
  } finally {
    gate.resolve();
    await handle.restore();
  }
});
