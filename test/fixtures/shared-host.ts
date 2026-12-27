import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { AssistantMessageEvent, Message, Tool } from "@earendil-works/pi-ai";
import { registerOmpAdapter, type OmpAdapterOptions } from "../../extension/index.ts";
import { keychain, secretService, type OmpCommandContext } from "../../extension/auth-sync.ts";
import type { OmpProviderSessionState } from "../../extension/omp-session-lifecycle.ts";
import type { TierConnection } from "../../extension/tier-connection.ts";
import { createLoginStub } from "./login-stub.ts";

const providerId = "antigravity-acp-provider";
const modelId = "gemini-3.8-flash";
type Factory = NonNullable<Parameters<typeof registerOmpAdapter>[2]>;
type Options = Parameters<Factory>[0];
type HostApi = Parameters<typeof registerOmpAdapter>[0];
interface Provider {
  models: { id: string }[];
  apiKey?: string;
  streamSimple(model: { id: string }, context: { messages: Message[]; tools?: Tool[] }, options: object): AsyncIterable<AssistantMessageEvent>;
}

// No load/resume capability: if an engine loses a healthy binding it must open
// a new session and replay history, rather than hiding the loss via restore.
class RecordingConnection {
  readonly exit = Promise.withResolvers<void>();
  readonly process = { alive: true, exited: this.exit.promise, pid: process.pid };
  readonly prompts: string[] = [];
  readonly sessionRequests: { mcpServers: unknown[] }[] = [];
  readonly permissionProbes: Promise<RequestPermissionResponse>[] = [];
  readonly sessionId = randomUUID();
  readonly authentications: string[] = [];
  newSessions = 0;
  closed = false;
  onClose?: () => Promise<void>;
  handlers: Options["handlers"];
  constructor(readonly options: Options) { this.handlers = options.handlers; }
  async initialize() { return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } },
    authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] }; }
  async authenticate(request: { methodId: string }) { this.authentications.push(request.methodId); }
  async newSession(_cwd?: string, _signal?: unknown, mcpServers: unknown[] = []) {
    this.newSessions++;
    this.sessionRequests.push({ mcpServers });
    return { sessionId: this.sessionId, ...this.getSessionState() };
  }
  private mode = "yolo";
  async setMode(_id: string, mode: string) { this.mode = mode; }
  getSessionState() { return {
    modes: { currentModeId: this.mode, availableModes: [{ id: "yolo", name: "Yolo" }, { id: "default", name: "Default" }] },
    models: { currentModelId: modelId, availableModels: [{ modelId, name: "Fixture Flash" }] },
  }; }
  rebindHandlers(next: Options["handlers"]) { this.handlers = next; }
  async discardSession() {}
  async prompt(request: { sessionId: string; prompt: unknown }) {
    assert.equal(request.sessionId, this.sessionId);
    assert.equal(this.closed, false);
    const payload = JSON.stringify(request.prompt);
    this.prompts.push(payload);
    if (payload.includes("fixture-permission-probe")) {
      const probe = this.handlers?.onPermission?.({ sessionId: this.sessionId, toolCall: { toolCallId: "fixture" }, options: [] });
      if (probe) this.permissionProbes.push(probe);
    }
    await this.handlers?.onUpdate?.({ sessionId: this.sessionId, update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: payload.includes("Reply only with: OK") ? "OK" : "fixture reply" } } });
    return { stopReason: "end_turn" };
  }
  async close() {
    if (this.closed) return;
    await this.onClose?.();
    this.closed = true;
    this.process.alive = false;
    this.exit.resolve();
  }
}

export async function sharedHostFixture(t: TestContext, connectionFactory?: Factory) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-shared-host-"));
  const state = path.join(root, "agent", "provider");
  await fs.mkdir(state, { recursive: true });
  const journals = path.join(path.dirname(state), "sessions");
  await fs.mkdir(journals);
  await fs.writeFile(path.join(state, "config.json"), JSON.stringify({ permissions: "yolo", diagnostics: true, runtimeUpdates: "off" }));
  await fs.writeFile(path.join(state, "models-cache.json"), JSON.stringify({ schemaVersion: 2, models: [{ modelId, name: "Fixture Flash", selector: true }] }));
  const loginStub = createLoginStub({ dir: path.join(root, "login-stub"), statusExit: 1, loginExit: 0 });
  const env: Record<string, string | undefined> = { HOME: root, USERPROFILE: root, AGY_ACP_BIN: process.execPath,
    PI_CODING_AGENT_DIR: path.dirname(state), XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    GEMINI_HOME: path.join(root, "gemini"), GEMINI_API_KEY: "offline-fixture", OMP_ACP_WARMUP: "on",
    OMP_ACP_STANDBY_TTL_MS: "0", OMP_ACP_LOGIN_MODE: "browser", OMP_ACP_LOGIN_BIN: loginStub.bin,
    OMP_ACP_MAX_IDLE_RUNTIMES: undefined, OMP_ACP_IDLE_TIMEOUT_MS: "0", OMP_ACP_USAGE: "off" };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  for (const store of [keychain, secretService]) {
    t.mock.method(store, "present", async () => false);
    t.mock.method(store, "remove", async () => false);
  }
  t.mock.method(secretService, "accountEmail", async () => undefined);
  const liveHosts = new Set<() => Promise<unknown>>();
  t.after(async () => {
    try { for (const shutdown of liveHosts) await shutdown(); }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  const registry = new Map<string, Provider>();
  const latest = () => registry.get(providerId)!;
  const connections: RecordingConnection[] = [];
  let barrier: PromiseWithResolvers<RecordingConnection> | undefined;
  const nextConnection = () => (barrier ??= Promise.withResolvers<RecordingConnection>()).promise;
  const factory: Factory = options => {
    const connection = new RecordingConnection(options);
    connections.push(connection);
    barrier?.resolve(connection);
    barrier = undefined;
    return connection as unknown as TierConnection;
  };
  async function attach(id: string, options: OmpAdapterOptions = { shared: true }, stateDir = state) {
    const notices: string[] = [], registrations: Provider[] = [];
    const transcripts = new Map<string, Message[]>();
    const file = path.join(journals, `${id}.jsonl`);
    writeFileSync(file, JSON.stringify({ type: "session", id }) + "\n");
    const context: OmpCommandContext = { ui: { notify: text => { notices.push(text); } },
      sessionManager: { getSessionId: () => id, getSessionFile: () => file } };
    const owner = new Map<string, OmpProviderSessionState>();
    const hooks = new Map<string, Parameters<HostApi["on"]>[1]>();
    let command!: Parameters<HostApi["registerCommand"]>[1];
    await registerOmpAdapter({
      on: (name, hook) => { hooks.set(name, hook); }, registerTool() {},
      registerCommand: (_, cmd) => { command = cmd; },
      registerProvider: (key, value) => { registry.set(key, value as Provider); registrations.push(value as Provider); },
      unregisterProvider: key => { registry.delete(key); },
    }, stateDir, connectionFactory ?? factory, options);
    const shutdown = () => event("session_shutdown", {}, { ui: context.ui });
    liveHosts.add(shutdown);
    async function event(name: string, data: unknown = {}, ctx = context) {
      if (name === "session_shutdown") liveHosts.delete(shutdown);
      if (name === "session_start") liveHosts.add(shutdown);
      return await hooks.get(name)!(data, ctx);
    }
    return { owner, context, event, notices, registrations,
      command: (args: string, ctx = context) => command.handler(args, ctx),
      async turn(text: string, routingId = id, tools: Tool[] = []) {
        const messages = transcripts.get(routingId) ?? [];
        if (!messages.length) transcripts.set(routingId, messages);
        messages.push({ role: "user", content: text, timestamp: messages.length + 1 });
        const provider = latest();
        let answer;
        for await (const e of provider.streamSimple(provider.models.find(m => m.id === modelId)!, { messages, tools },
          { sessionId: routingId, providerSessionState: owner })) {
          if (e.type === "error") throw new Error(e.error.errorMessage);
          if (e.type === "done") answer = e.message;
        }
        assert.ok(answer, "turn completed"); messages.push(answer);
      },
    };
  }
  return { state, connections, attach, latest, nextConnection, loginLog: loginStub.log };
}
