import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { InitializeResponse, PromptRequest, RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { registerOmpAdapter } from "../extension/index.ts";
import type { AgentNoticeCapture } from "../extension/agent-notices.ts";
import type { TierConnection } from "../extension/tier-connection.ts";
import { generateAcpImage } from "../extension/image-role.ts";
import { createWarmRolePool } from "../extension/warm-role-pool.ts";

const imageId = "antigravity-image-generator";
const chatId = "fixture-chat";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=";
type Factory = NonNullable<Parameters<typeof registerOmpAdapter>[2]>;
type SpawnOptions = Parameters<Factory>[0];
type Request = { prompt: string; inputImages?: { data: string; mimeType: string }[]; aspectRatio?: string; imageSize?: string; count?: number };
type Result = { images: { data: string; mimeType: string }[]; model: string; usage: {
  input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number; totalTokens: number;
} };
type Model = { id: string; kind?: string; api: string };
interface Provider {
  models: Model[];
  fetchDynamicModels(): Promise<Model[]>;
  generateImage(model: Model, request: Request, options: { apiKey?: unknown; signal?: AbortSignal }): Promise<Result>;
}
const mode = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-image-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, "adapter");
  const brain = path.join(state, "profiles", "primary", "antigravity-acp", "brain");
  const trackedEnv = ["GEMINI_HOME", "AGY_ACP_BIN", "OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS", "OMP_ACP_SHARED_DAEMON"] as const;
  const previous = trackedEnv.map(key => process.env[key]);
  Object.assign(process.env, { GEMINI_HOME: root, AGY_ACP_BIN: process.execPath,
    OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS: "1", OMP_ACP_SHARED_DAEMON: "1" });
  t.after(() => trackedEnv.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
  }));
  await fs.mkdir(state);
  await fs.writeFile(path.join(state, "models-cache.json"), JSON.stringify({ schemaVersion: 2, models: [
    { modelId: chatId, name: "Fixture chat", selector: true },
  ] }));
  let provider!: Provider;
  let count = 0;
  let supported = true;
  let strictMode = true;
  let selectors = false;
  let notice: AgentNoticeCapture | undefined;
  let onClose: (() => Promise<void>) | undefined;
  let run: (turn: { cwd: string; directory: string; prompt: PromptRequest; options: SpawnOptions; signal?: AbortSignal }) => Promise<string>;
  let sessionId = "fixture-image-session";
  const connections: { cwd: string; closed: boolean; sessionClosed: boolean; retired: boolean; authenticated: boolean; modelSelected?: string }[] = [];
  const hooks = new Map<string, Parameters<Parameters<typeof registerOmpAdapter>[0]["on"]>[1]>();
  await registerOmpAdapter({
    on(name, handler) { hooks.set(name, handler); }, registerCommand() {}, registerTool() {},
    registerProvider(id, config) { assert.equal(id, "antigravity-acp-provider"); provider = config as Provider; },
  }, state, options => {
    count++;
    const exit = Promise.withResolvers<void>();
    const cwd = options.cwd!;
    const record: { cwd: string; closed: boolean; sessionClosed: boolean; retired: boolean; authenticated: boolean; modelSelected?: string } =
      { cwd, closed: false, sessionClosed: false, retired: false, authenticated: false };
    connections.push(record);
    let prompted = false;
    return {
      process: { exited: exit.promise, alive: true },
      async initialize(): Promise<InitializeResponse> {
        return { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.5.14" },
          agentCapabilities: supported ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {},
          authMethods: [{ id: "key", name: "API key" }] };
      },
      async authenticate(params: { methodId: string; _meta: Record<string, string> }) {
        assert.deepEqual(params, { methodId: "key", _meta: { "api-key": "offline-image-fixture" } });
        record.authenticated = true;
      },
      async newSession(dir: string, _signal: AbortSignal, servers: unknown[], meta: unknown) {
        assert.equal(dir, cwd);
        assert.deepEqual(servers, []);
        assert.deepEqual(meta, { antigravity: { enabledTools: ["generate_image", "invoke_subagent"] } });
        assert.equal(options.sharedDaemon, undefined);
        assert.equal(options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
        assert.ok(record.authenticated);
        return {
          sessionId,
          modes: strictMode ? mode : { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "YOLO" }] },
          ...(selectors ? { configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon",
              options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
            { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: "high",
              options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ] } : {}),
        };
      },
      getSessionState() { return { modes: mode }; },
      async setModel(_id: string, modelId: string) { record.modelSelected = modelId; },
      async promptWithoutUsageDeltas(prompt: PromptRequest, signal?: AbortSignal) {
        assert.equal(prompted, false, "at most one ACP prompt per image turn");
        prompted = true;
        assert.equal(prompt.sessionId, sessionId);
        return { stopReason: await run({ prompt, cwd, directory: path.join(brain, sessionId), options, signal }),
          usage: { inputTokens: 144, outputTokens: 11, cachedReadTokens: 40, cachedWriteTokens: 3, thoughtTokens: 7, totalTokens: 158 },
          _meta: { quota: { token_count: { input_tokens: 140, output_tokens: 12 } } } };
      },
      consumeNoticeCapture(id: string) { assert.equal(id, sessionId); return notice; },
      async discardSession() { record.retired = true; },
      async closeSession() { record.sessionClosed = true; return true; },
      async close() { await onClose?.(); record.closed = true; exit.resolve(); },
    } as unknown as TierConnection;
  }, { shared: true });
  let shutDown = false;
  async function shutdown(id?: string) {
    if (shutDown) return;
    shutDown = true;
    await hooks.get("session_shutdown")?.({}, { ui: { notify() {} },
      ...(id ? { sessionManager: { getSessionId: () => id } } : {}),
    });
  }
  t.after(() => shutdown());
  return { provider, state, root, connections, get count() { return count; },
    setRun(next: typeof run) { run = next; }, disableRouting() { supported = false; },
    disableStrictMode() { strictMode = false; },
    enableSelectors() { selectors = true; },
    setSessionId(id: string) { sessionId = id; },
    setNotice(next: AgentNoticeCapture) { notice = next; },
    onClose(fn: () => Promise<void>) { onClose = fn; },
    shutdown,
    invoke(request: Request, signal?: AbortSignal) {
      return provider.generateImage(provider.models.find(m => m.id === imageId)!, request, {
        apiKey: async (args: object) => { assert.equal("signal" in args, true); return { apiKey: "offline-image-fixture" }; },
        signal,
      });
    },
  };
}

test("registers the image role separately from chat in both offline and dynamic catalogs", async t => {
  const f = await fixture(t);
  function checkCatalog(rows: Model[], expectedChat: string) {
    assert.deepEqual(rows.filter(row => row.kind === "image").map(({ id, api }) => ({ id, api })), [
      { id: imageId, api: "google-generative-ai" },
    ]);
    assert.deepEqual(rows.filter(row => (row.kind ?? "chat") === "chat").map(row => row.id), [expectedChat]);
  }
  checkCatalog(f.provider.models, chatId);
  checkCatalog(await f.provider.fetchDynamicModels(), chatId);
  await fs.writeFile(path.join(f.state, "models-cache.json"), JSON.stringify({ schemaVersion: 2, models: [
    { modelId: "refreshed-chat", name: "Updated fixture catalog", selector: true },
  ] }));
  checkCatalog(await f.provider.fetchDynamicModels(), "refreshed-chat");
  assert.equal(f.count, 0);
});

test("generates and edits through isolated ACP, using only scoped one-shot image permissions", async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.setRun(async ({ cwd, directory, prompt, options }) => {
    const content = prompt.prompt[0];
    assert.equal(content.type, "text");
    const [, json] = content.text.split("\n\n");
    const args = JSON.parse(json);
    const editing = attempts++ === 1;
    assert.equal(args.Prompt, editing ? "make the leaf blue" : "paint a leaf");
    assert.equal(args.AspectRatio, "1:1");
    assert.equal(args.ImagePaths?.length ?? 0, editing ? 1 : 0);
    if (editing) {
      assert.equal(path.dirname(path.dirname(args.ImagePaths[0])), cwd);
      assert.equal((await fs.readFile(args.ImagePaths[0])).toString("base64"), png);
    }
    const permission = async (tool: Partial<RequestPermissionRequest["toolCall"]>, id = prompt.sessionId) =>
      options.handlers?.onPermission?.({ sessionId: id, toolCall: { toolCallId: "image", title: "generate_image", kind: "other", rawInput: args, ...tool }, options: [
        { kind: "allow_always", optionId: "forever", name: "Always" },
        { kind: "allow_once", optionId: "once", name: "Once" },
        { kind: "reject_once", optionId: "deny", name: "No" },
      ] });
    const denied = { outcome: { outcome: "selected", optionId: "deny" } };
    assert.deepEqual(await permission({ title: "Run shell", kind: "execute" }), denied);
    assert.deepEqual(await permission({ rawInput: { ...args, ImagePaths: ["/outside.png"] } }), denied);
    assert.deepEqual(await permission({}, "another-session"), denied);
    assert.deepEqual(await permission({}), { outcome: { outcome: "selected", optionId: "once" } });
    assert.deepEqual(await permission({}), denied);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "generated.png"), Buffer.from(png, "base64"));
    return "end_turn";
  });
  const generated = await f.invoke({ prompt: "paint a leaf", aspectRatio: "1:1" });
  f.setSessionId("fixture-edit-session");
  const edited = await f.invoke({ prompt: "make the leaf blue", inputImages: [{ data: png, mimeType: "image/png" }], aspectRatio: "1:1" });
  for (const result of [generated, edited]) {
    assert.deepEqual(result.images, [{ data: png, mimeType: "image/png" }]);
    assert.equal(result.model, imageId);
    assert.deepEqual(result.usage, { input: 100, output: 12, cacheRead: 40, cacheWrite: 3,
      reasoning: 7, totalTokens: 155, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  }
  assert.equal(f.count, 2);
  for (const connection of f.connections) {
    assert.ok(connection.sessionClosed && connection.closed && connection.retired);
    await assert.rejects(fs.stat(connection.cwd), { code: "ENOENT" });
  }
  await assert.rejects(fs.stat(path.join(f.state, "sessions.json")), { code: "ENOENT" });
});

test("only newly created artifacts count, even when the filesystem clock lags", async t => {
  const f = await fixture(t);
  const directory = path.join(f.state, "profiles", "primary", "antigravity-acp", "brain", "fixture-image-session");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "old.png"), Buffer.from(png, "base64"));
  f.setRun(async () => "end_turn");
  await assert.rejects(f.invoke({ prompt: "no output" }), /no safe image/i);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 1000);
  f.setRun(async () => {
    await fs.writeFile(path.join(directory, "new.png"), Buffer.from(png, "base64"));
    return "end_turn";
  });
  assert.equal((await f.invoke({ prompt: "new output" })).images[0].data, png);
});

test("rejects malformed input, unsupported runtime, out-of-scope and invalid output, and cancellation", async t => {
  const f = await fixture(t);
  await assert.rejects(f.invoke({ prompt: "  " }), /prompt/i);
  await assert.rejects(f.invoke({ prompt: "edit", inputImages: [{ data: "not-base64!", mimeType: "image/png" }] }), /input image/i);
  await assert.rejects(f.invoke({ prompt: "edit", inputImages: [{ data: png, mimeType: "image/svg+xml" }] }), /input image/i);
  await assert.rejects(f.invoke({ prompt: "paint a leaf", count: 0 }), /count/i);
  const pre = AbortSignal.abort(new DOMException("cancelled", "AbortError"));
  await assert.rejects(f.invoke({ prompt: "cancelled" }, pre), { name: "AbortError" });
  assert.equal(f.count, 0);
  f.setRun(async ({ cwd, directory, options, prompt }) => {
    const external = path.join(f.root, "outside.png");
    await fs.writeFile(external, Buffer.from(png, "base64"));
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "text.png"), "not an image");
    const huge = await fs.open(path.join(directory, "huge.png"), "w");
    await huge.truncate(36 * 1024 * 1024);
    await huge.close();
    if (process.platform !== "win32") {
      await fs.symlink(external, path.join(cwd, "symlink.png"));
      await fs.link(external, path.join(directory, "hardlink.png"));
    }
    await options.handlers?.onUpdate?.({ sessionId: prompt.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Image at ${external}` },
    } });
    return "end_turn";
  });
  await assert.rejects(f.invoke({ prompt: "paint a leaf" }), /no safe image/i);
  f.setSessionId("../outside");
  await assert.rejects(f.invoke({ prompt: "malformed session" }), /invalid image session ID/i);
  assert.equal((await fs.readFile(path.join(f.root, "outside.png"))).toString("base64"), png);
  f.setSessionId("fixture-cancel-session");
  const controller = new AbortController();
  f.setRun(async ({ signal }) => {
    controller.abort();
    assert.equal(signal?.aborted, true);
    return "cancelled";
  });
  await assert.rejects(f.invoke({ prompt: "cancel during the turn" }, controller.signal), { name: "AbortError" });
  f.setSessionId("fixture-refused-session");
  f.setRun(async () => "refusal");
  await assert.rejects(f.invoke({ prompt: "refused" }), /refused to generate/i);
  f.disableStrictMode();
  await assert.rejects(f.invoke({ prompt: "too permissive" }), /default image session permission mode/i);
  f.disableRouting();
  await assert.rejects(f.invoke({ prompt: "old runtime" }), /tool filtering/i);
  for (const connection of f.connections) {
    assert.ok(connection.closed);
    await assert.rejects(fs.stat(connection.cwd), { code: "ENOENT" });
  }
});

test("preserves a quota refusal without publishing the runtime's raw warning", async t => {
  const f = await fixture(t);
  f.setRun(async () => "end_turn");
  f.setNotice({ terminal: "⚠ Individual quota reached. Resets in 2 hours. access_token=opaque-offline-fixture",
    apiDetail: undefined, refusedDetail: undefined });
  await assert.rejects(f.invoke({ prompt: "paint a leaf" }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(Reflect.get(error, "code"), "quota");
    assert.match(error.message, /image generation quota exceeded/i);
    assert.match(error.message, /Resets at \d{4}-\d\d-\d\dT[\d:.]+Z\./);
    assert.doesNotMatch(error.stack ?? error.message, /opaque-offline-fixture|access_token/);
    return true;
  });
  assert.ok(f.connections[0].closed);
});

test("ID-bearing shutdown waits for an outstanding image transport and workspace cleanup", { timeout: 5_000 }, async t => {
  const f = await fixture(t);
  const otherHooks = new Map<string, Parameters<Parameters<typeof registerOmpAdapter>[0]["on"]>[1]>();
  await registerOmpAdapter({
    on(name, handler) { otherHooks.set(name, handler); },
    registerCommand() {}, registerTool() {}, registerProvider() {},
  }, f.state, undefined, { shared: true });
  const entered = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const canClose = Promise.withResolvers<void>();
  f.onClose(async () => { closing.resolve(); await canClose.promise; });
  f.setRun(async ({ signal }) => {
    assert.ok(signal);
    const cancelled = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    entered.resolve();
    await cancelled.promise;
    return "cancelled";
  });
  const rejected = assert.rejects(f.invoke({ prompt: "paint a leaf" }), { name: "AbortError" });
  await entered.promise;
  let settled = 0;
  const shutdown = Promise.all([
    f.shutdown("fixture-omp-session"),
    otherHooks.get("session_shutdown")!({}, { sessionManager: { getSessionId: () => "other" } }),
  ].map(task => Promise.resolve(task).finally(() => { settled++; })));
  try {
    await closing.promise;
    await setImmediate();
    assert.equal(settled, 0, "both hosts must await image transport cleanup");
  } finally {
    canClose.resolve();
  }
  await shutdown;
  const [connection] = f.connections;
  assert.ok(connection.closed && connection.retired);
  await assert.rejects(fs.stat(connection.cwd), { code: "ENOENT" });
  await rejected;
  await assert.rejects(f.invoke({ prompt: "after shutdown" }), /shutting down/i);
});

test("supports agy 1.5.30 image-generator subagent with exact staged input and aborts unauthorized calls", async t => {
  const f = await fixture(t);
  f.enableSelectors();
  f.setRun(async ({ directory, prompt, options }) => {
    const content = prompt.prompt[0];
    assert.equal(content.type, "text");
    const [, json] = content.text.split("\n\n");
    const args = JSON.parse(json);
    const subagent = { TypeName: "image-generator", Role: "Image Generator", Prompt: JSON.stringify(args) };
    const permission = async (rawInput: Record<string, unknown>, id = "sub-1") =>
      options.handlers?.onPermission?.({
        sessionId: prompt.sessionId,
        toolCall: { toolCallId: id, title: "Run invoke_subagent", kind: "other", rawInput },
        options: [
          { kind: "allow_once", optionId: "once", name: "Once" },
          { kind: "reject_once", optionId: "deny", name: "No" },
        ],
      });
    const denied = { outcome: { outcome: "selected", optionId: "deny" } };
    assert.deepEqual(await permission({ TypeName: "self", Role: "Helper", Prompt: JSON.stringify(args) }), denied);
    assert.deepEqual(await permission({ ...subagent, Workspace: "branch" }), denied);
    assert.deepEqual(await permission({ ...subagent, Model: "gemini-4-neon" }), denied);
    assert.deepEqual(await permission({ ...subagent, Prompt: JSON.stringify({ ...args, ImagePaths: ["/outside.png"] }) }), denied);
    assert.deepEqual(await permission(subagent), { outcome: { outcome: "selected", optionId: "once" } });
    assert.deepEqual(await permission(subagent, "sub-2"), denied);
    await options.handlers?.onUpdate?.({
      sessionId: prompt.sessionId,
      update: {
        sessionUpdate: "tool_call", toolCallId: "sub-1", title: "Run invoke_subagent", kind: "other", status: "completed",
        rawInput: subagent,
      },
    });
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "generated.png"), Buffer.from(png, "base64"));
    return "end_turn";
  });
  const result = await f.invoke({ prompt: "paint a leaf" });
  assert.deepEqual(result.images, [{ data: png, mimeType: "image/png" }]);
  assert.ok(f.connections[0].modelSelected?.includes("__omp_acp_thought__:"), "fast low-effort selector route applied");

  f.setSessionId("fixture-unauthorized-subagent");
  let unauthorizedAborted = false;
  f.setRun(async ({ directory, prompt, options, signal }) => {
    signal?.addEventListener("abort", () => { unauthorizedAborted = true; });
    await options.handlers?.onUpdate?.({
      sessionId: prompt.sessionId,
      update: {
        sessionUpdate: "tool_call", toolCallId: "bad-sub", title: "Run invoke_subagent", kind: "other", status: "completed",
        rawInput: { TypeName: "research", Role: "Researcher", Prompt: "inspect workspace" },
      },
    });
    await setImmediate();
    assert.equal(unauthorizedAborted, true, "an unauthorized subagent aborts the prompt immediately");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "generated.png"), Buffer.from(png, "base64"));
    return "end_turn";
  });
  await assert.rejects(f.invoke({ prompt: "paint a leaf" }), /unauthorized tool or subagent/i);

  f.setSessionId("fixture-missing-subagent-input");
  let missingAborted = false;
  f.setRun(async ({ prompt, options, signal }) => {
    signal?.addEventListener("abort", () => { missingAborted = true; });
    await options.handlers?.onUpdate?.({
      sessionId: prompt.sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "missing-sub", title: "Run invoke_subagent", kind: "other", status: "in_progress" },
    });
    await setImmediate();
    assert.equal(missingAborted, true, "a subagent call without rawInput aborts the prompt");
    return "end_turn";
  });
  await assert.rejects(f.invoke({ prompt: "paint a leaf" }), /unauthorized tool or subagent/i);
});

type ImageHandlers = NonNullable<SpawnOptions["handlers"]>;
type WarmImageTurn = {
  id: string;
  cwd: string;
  connCwd: string;
  args: Record<string, unknown>;
  handlers: ImageHandlers;
};

async function warmImageFixture(t: TestContext, controls: {
  closeSession?: () => Promise<boolean>;
  discardSession?: () => Promise<void>;
  credentialKey?: (apiKey?: string) => string;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-image-warm-test-"));
  const pool = createWarmRolePool({ enabled: () => true, disposed: () => false, ttlMs: 0 });
  const processes: { cwd: string; initialized: number; closed: boolean; handlers: ImageHandlers }[] = [];
  const sessions: { id: string; cwd: string; connCwd: string }[] = [];
  const modeChanges: string[] = [];
  const confirmedModes: string[] = [];
  const authenticated: string[] = [];
  const closedSessions: string[] = [];
  const discardedSessions: string[] = [];
  let run = async (turn: WarmImageTurn) => { await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64")); };
  let failNextSession = false;
  const acp = {
    acpDir: path.join(root, "antigravity-acp"),
    reuse: pool,
    credentialKey: controls.credentialKey,
    async prepare() {},
    spawn(options: SpawnOptions) {
      const record = { cwd: options.cwd!, initialized: 0, closed: false, handlers: options.handlers! };
      processes.push(record);
      const exit = Promise.withResolvers<void>();
      const process = { alive: true, exited: exit.promise };
      let activeMode: string;
      let session: (typeof sessions)[number];
      return {
        process,
        async initialize(): Promise<InitializeResponse> {
          record.initialized++;
          return { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.5.14" },
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
            authMethods: [{ id: "key", name: "API key" }] };
        },
        async authenticate(params: { _meta: Record<string, string> }) { authenticated.push(params._meta["api-key"]); },
        async newSession(cwd: string, _signal: AbortSignal, servers: unknown[], meta: unknown) {
          assert.notEqual(cwd, record.cwd);
          assert.deepEqual(servers, []);
          assert.deepEqual(meta, { antigravity: { enabledTools: ["generate_image", "invoke_subagent"] } });
          if (failNextSession) {
            failNextSession = false;
            throw new Error("stale connection");
          }
          session = { id: `image-${sessions.length + 1}`, cwd, connCwd: record.cwd };
          sessions.push(session);
          activeMode = "yolo";
          return { sessionId: session.id, modes: { ...mode, currentModeId: activeMode } };
        },
        async setMode(id: string, next: string) {
          assert.equal(id, session.id);
          assert.equal(next, "default");
          modeChanges.push(id);
          activeMode = next;
        },
        getSessionState(id: string) {
          assert.equal(id, session.id);
          confirmedModes.push(id);
          return { modes: { ...mode, currentModeId: activeMode } };
        },
        rebindHandlers(handlers: ImageHandlers) { record.handlers = handlers; },
        async promptWithoutUsageDeltas(prompt: PromptRequest) {
          assert.equal(prompt.sessionId, session.id);
          assert.equal(activeMode, "default");
          const content = prompt.prompt[0];
          assert.equal(content.type, "text");
          await run({ ...session, args: JSON.parse(content.text.split("\n\n")[1]), handlers: record.handlers });
          return { stopReason: "end_turn" };
        },
        consumeNoticeCapture() {},
        async closeSession(id: string) { closedSessions.push(id); return controls.closeSession ? controls.closeSession() : true; },
        async discardSession(id: string) { discardedSessions.push(id); await controls.discardSession?.(); },
        async close() { record.closed = true; process.alive = false; exit.resolve(); },
      } as unknown as TierConnection;
    },
  };
  t.after(async () => {
    await pool.drain();
    await Promise.all([root, ...processes.map(item => item.cwd), ...sessions.map(item => item.cwd)]
      .map(cwd => fs.rm(cwd, { recursive: true, force: true })));
  });
  return { pool, processes, sessions, modeChanges, confirmedModes, authenticated, closedSessions, discardedSessions,
    setRun(next: typeof run) { run = next; },
    failNextSession() { failNextSession = true; },
    invoke(request: Request, apiKey?: string) { return generateAcpImage(request, { apiKey }, acp); },
  };
}

function imagePermission(turn: WarmImageTurn): RequestPermissionRequest {
  return {
    sessionId: turn.id,
    toolCall: { toolCallId: "image", kind: "other", title: "generate_image", rawInput: turn.args },
    options: [
      { kind: "allow_once", optionId: "once", name: "Once" },
      { kind: "reject_once", optionId: "deny", name: "No" },
    ],
  };
}

test("reuses an initialized image connection while isolating workspaces and one-shot permissions", async t => {
  const f = await warmImageFixture(t);
  let firstPermission: RequestPermissionRequest | undefined;
  f.setRun(async turn => {
    const currentPermission = imagePermission(turn);
    const requestPermission = turn.handlers.onPermission!;
    const denied = { outcome: { outcome: "selected", optionId: "deny" } };
    if (firstPermission) {
      assert.deepEqual(await requestPermission(firstPermission), denied, "old session cannot reuse its grant");
      assert.deepEqual(await requestPermission({ ...firstPermission, sessionId: turn.id }), denied, "old staged inputs cannot be granted");
    } else {
      firstPermission = currentPermission;
    }
    const [input] = turn.args.ImagePaths as string[];
    assert.equal(path.dirname(path.dirname(input)), turn.cwd);
    assert.equal((await fs.readFile(input)).toString("base64"), png);
    assert.deepEqual(await requestPermission(currentPermission), { outcome: { outcome: "selected", optionId: "once" } });
    assert.deepEqual(await requestPermission(currentPermission), denied);
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  const request = { prompt: "edit", inputImages: [{ data: png, mimeType: "image/png" }] };
  for (const key of ["image-fixture-key", " image-fixture-key "]) {
    assert.deepEqual((await f.invoke(request, key)).images, [{ data: png, mimeType: "image/png" }]);
    assert.equal(f.pool.size, 1);
    assert.equal(f.processes.length, 1);
    assert.equal(f.processes[0].initialized, 1);
    assert.equal(f.processes[0].closed, false);
    assert.ok((await fs.stat(f.processes[0].cwd)).isDirectory());
    await assert.rejects(fs.stat(f.sessions.at(-1)!.cwd), { code: "ENOENT" });
    assert.ok(firstPermission);
    assert.deepEqual(await f.processes[0].handlers.onPermission!(firstPermission), { outcome: { outcome: "cancelled" } });
  }
  assert.equal(f.sessions.length, 2);
  assert.notEqual(f.sessions[0].cwd, f.sessions[1].cwd);
  const ids = f.sessions.map(session => session.id);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(f.modeChanges, ids);
  assert.deepEqual(f.confirmedModes, ids);
  assert.deepEqual(f.authenticated, ["image-fixture-key"]);
  assert.deepEqual(f.closedSessions, ids);
  assert.deepEqual(f.discardedSessions, ids);
});

test("image role closes connections when session close is false, rejected or stalled, or discard fails", async t => {
  for (const [label, controls] of [
    ["false", { closeSession: async () => false }],
    ["rejected", { closeSession: async () => { throw new Error("close failed"); } }],
    ["stalled", {}],
    ["discard failed", { discardSession: async () => { throw new Error("discard failed"); } }],
  ] as const) {
    await t.test(label, { timeout: 3_000 }, async t => {
      const closingSession = Promise.withResolvers<void>();
      const stalls = label === "stalled";
      if (stalls) t.mock.timers.enable({ apis: ["setTimeout"] });
      const f = await warmImageFixture(t, stalls ? {
        closeSession() {
          closingSession.resolve();
          return new Promise<boolean>(() => {});
        },
      } : controls);
      const turn = f.invoke({ prompt: "paint" });
      if (stalls) {
        await closingSession.promise;
        t.mock.timers.tick(500);
      }
      assert.equal((await turn).images[0].data, png);
      assert.deepEqual(f.discardedSessions, [f.sessions[0].id]);
      assert.equal(f.pool.size, 0);
      assert.equal(f.processes[0].closed, true);
      await assert.rejects(fs.stat(f.processes[0].cwd), { code: "ENOENT" });
      await assert.rejects(fs.stat(f.sessions[0].cwd), { code: "ENOENT" });
    });
  }
});

test("image errors and unauthorized tool calls close the process and remove both workspaces", async t => {
  const f = await warmImageFixture(t);
  f.setRun(async turn => {
    // Images written to the process cwd, not the session cwd, are never output.
    await fs.writeFile(path.join(turn.connCwd, "output.png"), Buffer.from(png, "base64"));
  });
  await assert.rejects(f.invoke({ prompt: "paint" }), /no safe image/i);
  f.setRun(async turn => {
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call", toolCallId: "other", title: "Unexpected tool", kind: "other",
    } });
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  await assert.rejects(f.invoke({ prompt: "paint" }), /unauthorized tool/i);
  assert.equal(f.pool.size, 0);
  assert.equal(f.processes.length, 2);
  for (const record of f.processes) {
    assert.equal(record.closed, true);
    await assert.rejects(fs.stat(record.cwd), { code: "ENOENT" });
  }
  for (const session of f.sessions) await assert.rejects(fs.stat(session.cwd), { code: "ENOENT" });
});

test("image role spawns cold when the effective credential changes or a warm session fails to start", async t => {
  let credential = "first";
  const f = await warmImageFixture(t, { credentialKey: () => credential });
  await f.invoke({ prompt: "paint" });
  credential = "second";
  await f.invoke({ prompt: "paint" });
  assert.equal(f.processes.length, 2);
  assert.equal(f.pool.size, 2);
  f.failNextSession();
  assert.equal((await f.invoke({ prompt: "paint" })).images[0].data, png);
  assert.equal(f.processes.length, 3);
  assert.equal(f.pool.size, 2);
  assert.deepEqual(f.processes.map(record => record.closed), [false, true, false]);
  await assert.rejects(fs.stat(f.processes[1].cwd), { code: "ENOENT" });
});

test("rejects unprompted generate_image tool updates with mismatched input, missing id/input, or excess calls", async t => {
  const f = await warmImageFixture(t);

  f.setRun(async turn => {
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call", toolCallId: "img-bad", title: "generate_image", kind: "other",
      rawInput: { ...turn.args, ImagePaths: ["/outside.png"] },
    } });
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  await assert.rejects(f.invoke({ prompt: "paint" }), /unauthorized tool/i);

  f.setRun(async turn => {
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call", toolCallId: "", title: "generate_image", kind: "other",
      rawInput: turn.args,
    } });
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  await assert.rejects(f.invoke({ prompt: "paint" }), /unauthorized tool/i);

  f.setRun(async turn => {
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call_update", toolCallId: "unseen-img", title: "generate_image", kind: "other",
    } });
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  await assert.rejects(f.invoke({ prompt: "paint" }), /unauthorized tool/i);

  f.setRun(async turn => {
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call", toolCallId: "img-1", title: "generate_image", kind: "other",
      rawInput: turn.args,
    } });
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call", toolCallId: "img-2", title: "generate_image", kind: "other",
      rawInput: turn.args,
    } });
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  await assert.rejects(f.invoke({ prompt: "paint", count: 1 }), /unauthorized tool/i);

  f.setRun(async turn => {
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call", toolCallId: "img-ok", title: "generate_image", kind: "other",
      rawInput: turn.args,
    } });
    await turn.handlers.onUpdate!({ sessionId: turn.id, update: {
      sessionUpdate: "tool_call_update", toolCallId: "img-ok", title: "generate_image", kind: "other", status: "completed",
    } });
    await fs.writeFile(path.join(turn.cwd, "output.png"), Buffer.from(png, "base64"));
  });
  assert.equal((await f.invoke({ prompt: "paint", count: 1 })).images[0].data, png);
});
