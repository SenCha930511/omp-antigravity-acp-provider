import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { AssistantMessage, AssistantMessageEvent, Message } from "@earendil-works/pi-ai";
import { registerOmpAdapter } from "../extension/index.ts";
import { antigravityAccountEmail, keychain, MARKER, secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import type { AdapterPermissionMode, OmpApprovalMode } from "../extension/adapter-config.ts";
import type { OmpHostApi } from "../extension/host-binding.ts";
import { IMAGE_MODEL } from "../extension/image-role.ts";
import type { QuotaUsageProvider } from "../extension/quota-usage.ts";
import type { PermissionMode } from "../extension/runtime/config.ts";
import { AntigravityRuntime, PERMISSION_TOOL_NAME, type TierConnection } from "../extension/runtime.mjs";
import { createLoginStub, watchForFile } from "./fixtures/login-stub.ts";

const modelId = "gemini-3.8-flash";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=";
type SpawnOptions = ConstructorParameters<typeof TierConnection>[0];
interface Provider {
  streamSimple(model: { id: string }, context: { messages: Message[] }, options: { sessionId: string }): AsyncIterable<AssistantMessageEvent>;
  generateImage(model: { id: string }, request: { prompt: string }, options: { apiKey?: string }): Promise<{ images: { data: string }[] }>;
  usage: QuotaUsageProvider;
  oauth: { login(callbacks: { onAuth(): void; onPrompt(): Promise<string> }): Promise<unknown> };
}
interface PermissionTool {
  name: string;
  execute(id: string, params: { requestId: string }, signal: undefined, update: undefined, ctx: { hasUI: false }): Promise<{
    details: { cancelled: boolean; optionId?: string };
  }>;
}

// Use the real adapter, routing, permission loop and session store. Only the
// transport is synthetic; the CLI fixture answers version and quota probes.
async function fixture(t: TestContext, options: {
  approval?: OmpApprovalMode; preference?: AdapterPermissionMode; cli?: boolean; warmup?: boolean;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-follow-"));
  const state = path.join(root, "provider"), gemini = path.join(root, "gemini");
  const bin = path.join(root, "bin");
  const cwd = process.cwd();
  const env: Record<string, string | undefined> = {
    HOME: root, USERPROFILE: root, GEMINI_HOME: gemini, GEMINI_API_KEY: "offline-fixture",
    GOOGLE_CLOUD_PROJECT: undefined, GOOGLE_APPLICATION_CREDENTIALS: undefined, CLOUDSDK_CONFIG: undefined,
    PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_ACP_BIN: options.cli === false ? process.execPath : undefined,
    PATH: bin,
    OMP_ACP_WARMUP: "on", OMP_ACP_STANDBY_TTL_MS: "0", OMP_ACP_IDLE_TIMEOUT_MS: "0",
    OMP_ACP_MAX_IDLE_RUNTIMES: "0", OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS: "1",
    OMP_ACP_SHARED_DAEMON: undefined, OMP_ACP_LOGIN_MODE: "browser",
  };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  const hooks = new Map<string, Parameters<OmpHostApi["on"]>[1]>();
  const notices: string[] = [];
  const ctx: OmpCommandContext = { ui: { notify: text => notices.push(text) } };
  async function shutdown() {
    const close = hooks.get("session_shutdown");
    hooks.delete("session_shutdown");
    await close?.({}, ctx);
  }
  t.after(async () => {
    try { await shutdown(); } finally {
      process.chdir(cwd);
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  for (const store of [keychain, secretService]) {
    t.mock.method(store, "present", async () => false);
    t.mock.method(store, "remove", async () => false);
  }
  t.mock.method(secretService, "accountEmail", async () => undefined);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  process.chdir(root); // A developer's project-local .omp/config.yml must not override this fixture.
  await fs.mkdir(state);
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "agy"), [
    "#!/bin/sh",
    'if [ "$1 $2" = "acp --version" ]; then echo 1.5.30; exit 0; fi',
    '[ "$3" = /usage ] || exit 1',
    'if [ -n "$GEMINI_API_KEY" ]; then remaining=67; else remaining=41; fi',
    'printf "Gemini Models\\tWeekly\\t%s%%\\n" "$remaining"',
  ].join("\n"), { mode: 0o755 });
  const agyScript = path.join(bin, "agy-fixture.mjs");
  await fs.writeFile(agyScript, [
    "const args = process.argv.slice(2);",
    "if (args[0] === 'acp' && args[1] === '--version') { console.log('1.5.30'); process.exit(0); }",
    "if (args.includes('/usage')) { console.log(`Gemini Models\\tWeekly\\t${process.env.GEMINI_API_KEY ? 67 : 41}%`); process.exit(0); }",
    "process.exit(1);",
  ].join("\n"));
  await fs.writeFile(path.join(bin, "agy.cmd"), [
    "@echo off",
    `"${process.execPath}" "${agyScript}" %*`,
  ].join("\r\n"));
  const approval = (mode: OmpApprovalMode) => fs.writeFile(path.join(root, "config.yml"), `tools:\n  approvalMode: ${mode}\n`);
  await approval(options.approval ?? "always-ask");
  await fs.writeFile(path.join(state, "config.json"), JSON.stringify({
    permissions: options.preference ?? "follow", runtimeSource: "cli", runtimeUpdates: "manual",
  }));
  await fs.writeFile(path.join(state, "models-cache.json"), JSON.stringify({
    schemaVersion: 2, models: [{ modelId, name: "Fixture Flash", selector: true }],
  }));
  const actions: { prompt?: () => Promise<void>; permission?: boolean } = {};
  const connections: Array<{
    options: SpawnOptions; process: { alive: boolean; pid: number }; sessions: string[]; modes: string[]; prompts: string[];
  }> = [];
  let provider!: Provider, permission!: PermissionTool, command!: Parameters<OmpHostApi["registerCommand"]>[1];
  await registerOmpAdapter({
    on(name, hook) { hooks.set(name, hook); },
    registerProvider(_, value) { provider = value as Provider; },
    registerCommand(_, value) { command = value; },
    registerTool(value) { permission = value as PermissionTool; },
  }, state, spawn => {
    const exit = Promise.withResolvers<void>();
    const proc = { alive: true, pid: 1_000 + connections.length, exited: exit.promise };
    const sessions: string[] = [], modes: string[] = [], prompts: string[] = [];
    connections.push({ options: spawn, process: proc, sessions, modes, prompts });
    let handlers = spawn.handlers, mode = "default";
    function getSessionState() {
      return {
        modes: { currentModeId: mode, availableModes: ["default", "accept-edits", "auto_edit", "yolo"].map(id => ({ id, name: id })) },
        models: { currentModelId: modelId, availableModels: [{ modelId, name: "Fixture Flash" }] },
      };
    }
    const connection = {
      process: proc, activePrompts: 0, getSessionState,
      async initialize() {
        return { protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.5.30" },
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          authMethods: [{ id: "oauth-personal", name: "Log in with Google" }, { id: "key", name: "API key" }] };
      },
      async authenticate() {},
      async newSession(dir: string) {
        sessions.push(dir);
        return { sessionId: `fixture-${proc.pid}-${sessions.length}`, ...getSessionState() };
      },
      async setMode(_id: string, next: string) { modes.push(next); mode = next; },
      async setModel() {},
      rebindHandlers(next: SpawnOptions["handlers"]) { handlers = next; },
      async prompt({ sessionId, prompt }: { sessionId: string; prompt: unknown }) {
        this.activePrompts++;
        try {
          prompts.push(mode);
          await actions.prompt?.();
          if (actions.permission) {
            await handlers?.onPermission?.({ sessionId, toolCall: { toolCallId: "fixture", title: "Allow edit" },
              options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }] });
          }
          const text = JSON.stringify(prompt).includes("Reply only with: OK") ? "OK" : "fixture reply";
          await handlers?.onUpdate?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
          return { stopReason: "end_turn" };
        } finally { this.activePrompts--; }
      },
      async promptWithoutUsageDeltas() {
        const dir = sessions.at(-1)!;
        assert.match(path.basename(dir), /^omp-acp-image-/);
        await fs.writeFile(path.join(dir, "image.png"), Buffer.from(png, "base64"));
        return { stopReason: "end_turn" };
      },
      async closeSession() { return true; },
      async discardSession() {},
      async close() { proc.alive = false; exit.resolve(); },
    };
    return connection as unknown as TierConnection;
  }, { warmup: options.warmup });
  const history = new Map<string, Message[]>();
  async function turn(sessionId = "owner-a") {
    const messages = history.get(sessionId) ?? [];
    messages.push({ role: "user", content: `question ${messages.length}`, timestamp: messages.length + 1 });
    let answer: AssistantMessage | undefined;
    for await (const event of provider.streamSimple({ id: modelId }, { messages }, { sessionId })) {
      if (event.type === "error") throw new Error(event.error.errorMessage);
      if (event.type === "done") answer = event.message;
    }
    assert.ok(answer);
    history.set(sessionId, [...messages, answer]);
    await setImmediate();
    return answer;
  }
  const profileHome = path.join(state, "profiles", "primary");
  async function cliToken(email: string, source = "antigravity-acp") {
    const directory = source === "antigravity-cli"
      ? path.join(profileHome, ".gemini", "antigravity-cli")
      : path.join(profileHome, source);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "antigravity-oauth-token"), JSON.stringify({
      id_token_email: email, token: { refresh_token: "fixture" },
    }));
  }
  async function managedToken(email: string) {
    const claims = Buffer.from(JSON.stringify({ email })).toString("base64url");
    for (const directory of [path.join(profileHome, "antigravity-acp"), path.join(profileHome, ".gemini", "antigravity-acp")]) {
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, "acp_token.json"), JSON.stringify({
        id_token: `fixture.${claims}.signature`, refresh_token: "fixture",
      }));
    }
  }
  return { actions, approval, connections, permission, notices, shutdown, turn, cliToken, managedToken, provider, profileHome,
    event: (name: string) => hooks.get(name)!({ provider: "antigravity-acp-provider" }, ctx),
    command: (args: string, id = "owner-b") => command.handler(args, { ...ctx, sessionManager: { getSessionId: () => id } }),
    image: (apiKey?: string) => provider.generateImage(IMAGE_MODEL, { prompt: "Blue sky" }, { apiKey }),
    quota: () => provider.usage.fetchUsage({}, {}),
  };
}

test("follow: status notices a downgrade while another owner is busy; its next turn replaces the privileged process", async t => {
  const f = await fixture(t, { approval: "yolo" });
  await f.turn("idle-owner");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.actions.prompt = async () => { entered.resolve(); await resume.promise; };
  const running = f.turn();
  try {
    await Promise.race([entered.promise, running]);
    const [idle, busy] = f.connections;
    assert.equal(busy.options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, "1");
    await f.approval("always-ask");
    await f.command("status");
    assert.match(f.notices.at(-1)!, /requested default \(follow OMP\) → wire default/);
    assert.equal(idle.process.alive, false, "sweep mismatched idle owners immediately");
    assert.equal(busy.process.alive, true, "status must not interrupt another owner's turn");
  } finally {
    resume.resolve();
    await running;
  }
  const old = f.connections[1];
  assert.equal(old.process.alive, true, "the next acquisition must catch the deferred mismatch");
  await f.turn();
  assert.equal(f.connections.length, 3);
  const fresh = f.connections[2];
  assert.notEqual(fresh.process.pid, old.process.pid);
  assert.equal(old.process.alive, false);
  assert.equal(fresh.options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
  assert.equal(fresh.prompts.at(-1), "default");
});

test("follow: session_switch sweeps a deferred downgrade once the busy owner becomes idle", async t => {
  const f = await fixture(t, { approval: "yolo" });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  f.actions.prompt = async () => { entered.resolve(); await resume.promise; };
  const running = f.turn("owner-a");
  try {
    await Promise.race([entered.promise, running]);
    await f.approval("always-ask");
    await f.command("status", "owner-b");
    await assert.rejects(f.command("status", "owner-a"), /retry when the session is idle/i);
    assert.equal(f.connections[0].process.alive, true, "neither command interrupts an active turn");
  } finally {
    resume.resolve();
    await running;
  }
  assert.equal(f.connections[0].process.alive, true);
  await f.event("session_switch");
  assert.equal(f.connections[0].process.alive, false, "unchanged policy must still sweep newly idle owners");
});

test("follow: an escalation cannot change the process policy of a lease already preparing a turn", async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const setMode = AntigravityRuntime.prototype.setPermissionMode;
  t.mock.method(AntigravityRuntime.prototype, "setPermissionMode", async function (this: AntigravityRuntime, mode: PermissionMode) {
    await setMode.call(this, mode);
    entered.resolve();
    await resume.promise;
  });
  const running = f.turn();
  try {
    await Promise.race([entered.promise, running]);
    assert.equal(f.connections.length, 0, "the lease exists but has not launched a connection");
    await f.approval("yolo");
    await f.command("status");
  } finally {
    resume.resolve();
    await running;
  }
  assert.equal(f.connections[0].options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
  await f.turn();
  assert.equal(f.connections[0].process.alive, false);
  assert.equal(f.connections[1].options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, "1");
});

test("follow: host lifecycle hooks sweep stale idle processes before another stream", async t => {
  const f = await fixture(t);
  for (const [index, hook] of ["session_start", "session_switch", "session_branch", "model_select"].entries()) {
    await f.turn(`owner-${index}`);
    const connection = f.connections.at(-1)!;
    assert.equal(connection.process.alive, true);
    await f.approval(index % 2 === 0 ? "yolo" : "always-ask");
    await f.event(hook);
    assert.equal(connection.process.alive, false, hook);
  }
});

test("follow: default to write and back changes the confirmed wire mode on the same process", async t => {
  const f = await fixture(t);
  await f.turn();
  await f.approval("write");
  await f.turn();
  await f.approval("always-ask-cached");
  await f.turn();
  assert.equal(f.connections.length, 1);
  const [connection] = f.connections;
  assert.equal(connection.sessions.length, 1);
  assert.deepEqual(connection.modes, ["accept-edits", "default"]);
  assert.deepEqual(connection.prompts, ["default", "accept-edits", "default"]);
  assert.equal(connection.options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
});

test("follow: status reports the new wire mode on an idle process without needing another prompt", async t => {
  const f = await fixture(t);
  await f.turn();
  await f.approval("write");
  await f.command("status", "owner-a");
  assert.match(f.notices.at(-1)!, /requested auto-edit \(follow OMP\) → wire accept-edits/);
  assert.deepEqual(f.connections[0].modes, ["accept-edits"]);
  assert.equal(f.connections[0].process.alive, true);
  assert.equal(f.connections.length, 1);
});

test("follow: a headless permission decision observes a downgrade after the tool was yielded", async t => {
  const f = await fixture(t, { approval: "write" });
  f.actions.permission = true;
  const answer = await f.turn();
  const call = answer.content.find(part => part.type === "toolCall");
  assert.ok(call && call.name === PERMISSION_TOOL_NAME);
  assert.equal(f.permission.name, call.name);
  assert.equal(f.connections[0].prompts[0], "accept-edits");
  await f.approval("always-ask");
  const result = await f.permission.execute(call.id, { requestId: call.id }, undefined, undefined, { hasUI: false });
  assert.equal(result.details.cancelled, true);
  assert.equal(result.details.optionId, undefined);
});

test("fixed default ignores live OMP approval edits", async t => {
  const f = await fixture(t, { preference: "default" });
  await f.turn();
  await f.approval("yolo");
  await f.command("status", "owner-a");
  await f.turn();
  assert.match(f.notices.at(-1)!, /Permission:\s+default\n/);
  assert.equal(f.connections.length, 1);
  assert.equal(f.connections[0].options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
  assert.deepEqual(f.connections[0].prompts, ["default", "default"]);
});

test("shared-daemon switches apply to the next process without a reload", async t => {
  const f = await fixture(t, { cli: false });
  await f.turn("first");
  await f.command("shared-daemon on");
  assert.equal(f.connections[0].process.alive, false);
  await f.turn("second");
  assert.ok(f.connections[1].options.sharedDaemon);
  await f.command("shared-daemon off");
  assert.equal(f.connections[1].process.alive, false);
  await f.turn("third");
  assert.equal(f.connections[2].options.sharedDaemon, undefined);
});

test("image role reuses only matching credentials, isolates sessions and drains both slots on shutdown", async t => {
  const f = await fixture(t, { warmup: true, approval: "yolo" });
  process.env.OMP_ACP_SHARED_DAEMON = "on";
  assert.equal((await f.image(MARKER)).images[0].data, png);
  assert.equal((await f.image()).images[0].data, png);
  assert.equal(f.connections.length, 1);
  const [first] = f.connections;
  assert.equal(first.options.sharedDaemon, undefined);
  assert.equal(first.options.env?.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS, undefined);
  assert.equal(first.sessions.length, 2);
  assert.notEqual(first.sessions[0], first.sessions[1]);
  for (const dir of first.sessions) await assert.rejects(fs.access(dir), { code: "ENOENT" });
  process.env.GEMINI_API_KEY = "other-offline-fixture";
  await f.image();
  assert.equal(f.connections.length, 2);
  process.env.GEMINI_API_KEY = "offline-fixture";
  await f.image();
  assert.equal(first.sessions.length, 3, "the matching slot is reusable without evicting the other account");
  for (const c of f.connections) await fs.access(c.options.cwd!);
  await f.shutdown();
  for (const c of f.connections) {
    assert.equal(c.process.alive, false);
    await assert.rejects(fs.access(c.options.cwd!), { code: "ENOENT" });
  }
});

test("image role partitions warm processes by ADC project, credential path and file rotation", async t => {
  const f = await fixture(t, { warmup: true });
  delete process.env.GEMINI_API_KEY;
  const adcA = path.join(process.cwd(), "adc-a.json"), adcB = path.join(process.cwd(), "adc-b.json");
  await fs.writeFile(adcA, "{}");
  await fs.writeFile(adcB, "{}");
  process.env.GOOGLE_CLOUD_PROJECT = "project-a";
  process.env.GOOGLE_APPLICATION_CREDENTIALS = adcA;
  await f.image();
  await f.image();
  assert.equal(f.connections.length, 1);
  process.env.GOOGLE_CLOUD_PROJECT = "project-b";
  process.env.GOOGLE_APPLICATION_CREDENTIALS = adcB;
  await f.image();
  assert.equal(f.connections.length, 2);
  assert.equal(f.connections[0].sessions.length, 2);
  assert.equal(f.connections[1].options.env?.GOOGLE_CLOUD_PROJECT, "project-b");
  assert.equal(f.connections[1].options.env?.GOOGLE_APPLICATION_CREDENTIALS, adcB);
  process.env.GOOGLE_CLOUD_PROJECT = "project-c";
  await f.image();
  assert.equal(f.connections.length, 3, "a shared ADC file does not make projects interchangeable");
  await fs.writeFile(adcB, '{"rotated":true}');
  await f.image();
  assert.equal(f.connections.length, 4, "file replacement at the same path must not reuse the old login");
  process.env.GOOGLE_APPLICATION_CREDENTIALS = adcA;
  await f.image();
  assert.equal(f.connections.length, 5, "changing only the ADC path requires a fresh process");
});

function snapshot(remainingFraction: number) {
  return { at: Date.now(), groups: [{ displayName: "Gemini Models", buckets: [{ window: "weekly", remainingFraction }] }] };
}

test("CLI quota uses only the CLI login and switches to API-key quota within the report TTL", async t => {
  const f = await fixture(t);
  delete process.env.GEMINI_API_KEY;
  await f.managedToken("managed-only@example.test");
  assert.equal(await antigravityAccountEmail("cli", f.profileHome), undefined);
  await f.cliToken("cli-quota@example.test", "antigravity-cli");
  const oauth = await f.quota();
  const oauthVersion = f.provider.usage.cacheVersion;
  assert.equal(oauth?.limits[0].amount.remainingFraction, 0.41);
  assert.equal(oauth?.metadata?.email, "cli-quota@example.test");
  assert.equal(await antigravityAccountEmail(undefined, f.profileHome), "managed-only@example.test", "account command keeps managed-first lookup");
  process.env.GEMINI_API_KEY = "fixture-api-key";
  assert.notEqual(f.provider.usage.cacheVersion, oauthVersion, "OMP's persisted cache also needs a new identity");
  const apiKey = await f.quota();
  assert.equal(apiKey?.limits[0].amount.remainingFraction, 0.67);
  assert.equal("email" in apiKey!.metadata!, false);
});

test("managed quota binds email at dispatch and never reuses another route's cached snapshot", async t => {
  const f = await fixture(t, { cli: false });
  delete process.env.GEMINI_API_KEY;
  await f.managedToken("oauth@example.test");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let probes = 0;
  t.mock.method(AntigravityRuntime.prototype, "quota", async () => {
    if (++probes === 2) {
      entered.resolve();
      await release.promise;
    }
    return snapshot(probes / 4);
  });
  const oauth = await f.quota();
  assert.equal(oauth?.metadata?.email, "oauth@example.test");
  assert.equal(oauth?.limits[0].amount.remainingFraction, 0.25);
  process.env.GEMINI_API_KEY = "fixture-api-key";
  const pending = f.quota();
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail("API-key quota reused the OAuth snapshot"))]);
    delete process.env.GEMINI_API_KEY;
  } finally { release.resolve(); }
  const apiKey = await pending;
  assert.equal(apiKey?.limits[0].amount.remainingFraction, 0.5);
  assert.equal("email" in apiKey!.metadata!, false);
  const restored = await f.quota();
  assert.equal(restored?.metadata?.email, "oauth@example.test");
  assert.equal(restored?.limits[0].amount.remainingFraction, 0.75);
  assert.equal(probes, 3);
});

test("switching managed quota routes retires the old probe and its retry backoff", async t => {
  const f = await fixture(t, { cli: false });
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  let probes = 0;
  t.mock.method(AntigravityRuntime.prototype, "quota", async (_key: unknown, signal: AbortSignal) => {
    if (++probes === 1) {
      entered.resolve(signal);
      await release.promise;
      return snapshot(0.25);
    }
    if (probes === 2) throw new Error("fixture quota unavailable");
    return snapshot(0.75);
  });
  const stale = f.quota();
  try {
    const signal = await Promise.race([entered.promise, stale.then(() => assert.fail("quota probe did not start"))]);
    process.env.GEMINI_API_KEY = "second-key";
    const replacement = f.quota();
    assert.equal(signal.aborted, true);
    assert.equal(await replacement, null);
    assert.equal(await f.quota(), null);
    assert.equal(probes, 2, "same-key retry should back off");
    process.env.GEMINI_API_KEY = "third-key";
    assert.equal((await f.quota())?.limits[0].amount.remainingFraction, 0.75);
  } finally { release.resolve(); }
  assert.equal(await stale, null);
  await setImmediate();
  f.provider.usage.invalidate?.();
  assert.equal((await f.quota())?.limits[0].amount.remainingFraction, 0.75);
  assert.equal(probes, 3);
});

for (const login of ["command", "oauth"]) {
  test(`${login} login clears quota on account transition and again on success; API-key quota omits OAuth email`, async t => {
    const f = await fixture(t, { cli: false });
    let probes = 0;
    t.mock.method(AntigravityRuntime.prototype, "quota", async () => snapshot(++probes / 4));
    delete process.env.GEMINI_API_KEY;
    await f.managedToken("old@example.test");
    const old = await f.quota();
    assert.equal(old?.metadata?.email, "old@example.test");
    assert.equal(old?.limits[0].amount.remainingFraction, 0.25);

    const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-login-stub-"));
    const started = path.join(stubDir, "started");
    const release = path.join(stubDir, "release");
    const stub = createLoginStub({ dir: stubDir, statusExit: 1, loginExit: 0, startedPath: started, releasePath: release });
    const previousLoginBin = process.env.OMP_ACP_LOGIN_BIN;
    process.env.OMP_ACP_LOGIN_BIN = stub.bin;
    const pending = login === "command"
      ? f.command("login")
      : f.provider.oauth.login({ onAuth() {}, async onPrompt() { throw new Error("Unexpected interactive prompt"); } });
    const startedWatch = watchForFile(started);
    try {
      const didStart = await Promise.race([
        startedWatch.promise.then(() => true),
        pending.then(() => false, (error: unknown) => { throw error; }),
      ]);
      assert.equal(didStart, true, "login stub must start before login completes");
      await f.managedToken("new@example.test");
      process.env.GEMINI_API_KEY = "temporary-fixture-key";
      const during = await f.quota();
      assert.equal(during?.limits[0].amount.remainingFraction, 0.5);
      assert.equal(during?.metadata?.email, undefined);
      delete process.env.GEMINI_API_KEY;
      await fs.writeFile(release, "release");
      await pending;
    } finally {
      startedWatch.close();
      delete process.env.GEMINI_API_KEY;
      await fs.writeFile(release, "release").catch(() => {});
      await pending.catch(() => {});
      if (previousLoginBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN;
      else process.env.OMP_ACP_LOGIN_BIN = previousLoginBin;
      await fs.rm(stubDir, { recursive: true, force: true });
    }
    const fresh = await f.quota();
    assert.equal(fresh?.metadata?.email, "new@example.test");
    assert.equal(fresh?.limits[0].amount.remainingFraction, 0.75);
    assert.equal(probes, 3);
  });
}

test("CLI token import aborts an old quota probe and rejects its late result without reusing a warm image login", async t => {
  const f = await fixture(t, { cli: false, warmup: true });
  delete process.env.GEMINI_API_KEY;
  await f.cliToken("old@example.test");
  await f.image();
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  let probes = 0;
  t.mock.method(AntigravityRuntime.prototype, "quota", async (_key: unknown, signal: AbortSignal) => {
    if (++probes !== 1) return snapshot(0.75);
    entered.resolve(signal);
    await release.promise; // Simulate a non-cooperative old probe resolving after abort.
    return snapshot(0.25);
  });
  const stale = f.quota();
  try {
    const signal = await Promise.race([entered.promise, stale.then(() => assert.fail("quota probe did not start"))]);
    const oldToken = path.join(f.profileHome, "antigravity-acp", "antigravity-oauth-token");
    await fs.utimes(oldToken, 1, 1);
    await f.cliToken("new@example.test", "antigravity-cli");
    await f.image();
    assert.equal(signal.aborted, true);
    assert.equal(f.connections.length, 2);
    assert.equal(f.connections[0].process.alive, false);
    const current = await f.quota();
    assert.equal(await antigravityAccountEmail("cli", f.profileHome), "new@example.test");
    assert.equal(current?.metadata?.email, undefined, "a managed quota probe must not claim the imported CLI identity");
    assert.equal(current?.limits[0].amount.remainingFraction, 0.75);
  } finally { release.resolve(); }
  assert.equal(await stale, null);
  await setImmediate();
  f.provider.usage.invalidate?.(); // Also inspect the adapter's longer-lived managed cache.
  assert.equal((await f.quota())?.limits[0].amount.remainingFraction, 0.75);
  assert.equal(probes, 2);
});
