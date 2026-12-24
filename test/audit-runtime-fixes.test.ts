import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson, latestManifestRelease, readBundledRuntimeManifest } from "../extension/runtime/acp/runtime-manifest.ts";
import { AGY_CLI_MANIFEST_BASE_URL, isMuslLinux, managedAgyCliPlatformKey } from "../extension/runtime/agy-cli.ts";
import { platformKey } from "../extension/runtime/managed.ts";
import { SharedDaemonTransport } from "../extension/runtime/acp/shared-daemon-client.ts";
import { AcpMuxServer } from "../extension/runtime/acp/shared-daemon-mux.ts";
import { computeSharedDaemonKey } from "../extension/runtime/acp/shared-daemon-protocol.ts";
import { BoundedStderrTail } from "../extension/runtime/acp/stderr-tail.ts";
import { ACP_STEP_TEXT_BYTES, buildPromptParts } from "../extension/runtime/prompt.ts";
import { AntigravityRuntime } from "../extension/runtime/runtime.ts";
import { PiEventWriter } from "../extension/runtime/stream/pi-events.ts";
import { restoreOmpToolDescriptions } from "../extension/tool-catalog.ts";
import { cleanOmpSystemInstructions } from "../extension/tool-routing.ts";
import { TranscriptRouting } from "../extension/transcript-routing.ts";
import { steerTimings } from "../extension/turn-cancellation.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import { createLoginStub } from "./fixtures/login-stub.ts";
import { AgentNoticeFilter } from "../extension/agent-notices.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import type { Tool } from "@earendil-works/pi-ai";

test("canonicalJson uses locale-independent code-unit key ordering and verifies bundled manifest", () => {
  const sample = {
    "darwin-x86_64": 1,
    "darwin-aarch64": 2,
    args: [],
    archive: "fixture.zip",
  };
  assert.equal(
    canonicalJson(sample),
    '{"archive":"fixture.zip","args":[],"darwin-aarch64":2,"darwin-x86_64":1}',
  );
  const manifest = readBundledRuntimeManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.releases.length > 0);
});

test("buildPromptParts throws instead of looping when resource URI overhead exceeds available seed capacity", () => {
  const hugeUri = `file:///${"a".repeat(ACP_STEP_TEXT_BYTES)}`;
  assert.throws(
    () => buildPromptParts({
      messages: [
        {
          role: "user",
          content: [
            { type: "resource", resource: { uri: hugeUri, mimeType: "text/plain", text: "hello" } },
          ],
        },
      ],
    }, true, 0, { policy: { contextWindow: 1_000_000, maxTokens: 8192, inputTokenBudget: 900_000, maxTransferBytes: 2_000_000, maxImageBytes: 1_000_000 } }),
    /Maximum context length exceeded/u,
  );
});

test("requestPermission cancels when bridged MCP tools are already pending in the batch window", async () => {
  const runtime = Object.create(AntigravityRuntime.prototype) as unknown as {
    requestPermission: (binding: unknown, request: unknown) => Promise<{ outcome: { outcome: string } }>;
  };
  const binding = {
    route: { kind: "main", routingId: "main-session" },
    session: { sessionId: "acp-session-1" },
    writer: { finished: false, toolCall() { assert.fail("must not emit permission tool call while tools are pending"); } },
    permission: undefined,
    pendingTools: new Map([["tool-1", {}]]),
    abortRequested: false,
  };
  const response = await runtime.requestPermission(binding, {
    sessionId: "acp-session-1",
    options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
  });
  assert.deepEqual(response, { outcome: { outcome: "cancelled" } });
});

test("BoundedStderrTail drops RAW WS MSG noise split across chunks while preserving diagnostics", () => {
  const tail = new BoundedStderrTail(256, { filterRawWsMsg: true });
  tail.push("[2026-12-20] RAW WS ");
  tail.push(`MSG: ${"x".repeat(400)}\n`);
  tail.push("RAW WS MSG: another noisy frame\n");
  tail.push("Fatal: real crash detail\n");
  assert.equal(tail.droppedNoiseLines, 2);
  assert.equal(tail.text, "Fatal: real crash detail\n");

  const raw = new BoundedStderrTail(256, { filterRawWsMsg: false });
  raw.push("RAW WS MSG: keep me\n");
  assert.equal(raw.droppedNoiseLines, 0);
  assert.equal(raw.text, "RAW WS MSG: keep me\n");
});

test("computeSharedDaemonKey isolates GCP project and ADC credential environment variables", () => {
  const base = { stateDir: "/tmp/state", command: "agy", args: ["acp"], env: {} as NodeJS.ProcessEnv };
  const defaultKey = computeSharedDaemonKey(base);
  assert.notEqual(computeSharedDaemonKey({ ...base, env: { GOOGLE_CLOUD_PROJECT: "proj-a" } }), defaultKey);
  assert.notEqual(computeSharedDaemonKey({ ...base, env: { GOOGLE_CLOUD_PROJECT: "proj-a" } }),
    computeSharedDaemonKey({ ...base, env: { GOOGLE_CLOUD_PROJECT: "proj-b" } }));
  assert.notEqual(computeSharedDaemonKey({ ...base, env: { GOOGLE_APPLICATION_CREDENTIALS: "/a.json" } }), defaultKey);
  assert.notEqual(computeSharedDaemonKey({ ...base, env: { CLOUDSDK_CONFIG: "/cfg-a" } }), defaultKey);
});

test("AcpMuxServer emits only one orphan response when forwarding a server request fails", () => {
  const upstream: Array<Record<string, unknown>> = [];
  const mux = new AcpMuxServer({
    writeUpstream: (line) => {
      upstream.push(JSON.parse(line) as Record<string, unknown>);
      return true;
    },
  });
  let failSend = false;
  const peer = {
    send: () => !failSend,
    close: () => {},
  };
  const clientId = mux.attachClient(peer);
  mux.handleClientLine(clientId, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/a" } }));
  mux.handleUpstreamLine(JSON.stringify({ jsonrpc: "2.0", id: upstream[0]!.id, result: { sessionId: "sess-1" } }));

  failSend = true;
  const before = upstream.length;
  mux.handleUpstreamLine(JSON.stringify({
    jsonrpc: "2.0",
    id: "srv-perm-1",
    method: "session/request_permission",
    params: { sessionId: "sess-1", options: [] },
  }));
  const orphanResponses = upstream.slice(before).filter((msg) => msg.id === "srv-perm-1");
  assert.equal(orphanResponses.length, 1);
  mux.shutdown();
});

test("SharedDaemonTransport direct fallback releases output lock and closes promptly", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fallback-lock-"));
  const missingDaemon = path.join(stateDir, "missing-daemon.mjs");
  const script = "process.stdin.resume(); process.stdin.once('end', () => process.exit(0));";
  const transport = new SharedDaemonTransport(
    { cwd: stateDir, command: process.execPath, args: ["-e", script] },
    { stateDir, daemonEntryPath: missingDaemon, fallbackToDirect: true },
  );
  try {
    const deadline = Date.now() + 3_000;
    let fallback: { output: WritableStream<Uint8Array> } | undefined;
    while (Date.now() < deadline) {
      fallback = (transport as unknown as { fallbackProcess?: { output: WritableStream<Uint8Array> } }).fallbackProcess;
      if (fallback) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(fallback, "expected direct fallback process to start");
    assert.equal(fallback.output.locked, true, "fallback writer holds the output lock while active");
    const closeStarted = Date.now();
    await transport.close();
    assert.equal(fallback.output.locked, false, "close must release the fallback output lock for stdin EOF");
    const exit = await transport.exited;
    assert.ok(exit.code === 0 || exit.signal === "SIGTERM", `unexpected exit: ${JSON.stringify(exit)}`);
    assert.ok(Date.now() - closeStarted < 5_000, "direct fallback should exit promptly");
  } finally {
    await transport.close().catch(() => undefined);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("SharedDaemonTransport direct fallback forwards stderr lines to subscribers", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fallback-stderr-"));
  const script = "process.stderr.write('Error 429, Message: quota, Status: RESOURCE_EXHAUSTED\\n'); setInterval(() => {}, 1000);";
  const transport = new SharedDaemonTransport(
    { cwd: stateDir, command: process.execPath, args: ["-e", script] },
    { stateDir, daemonEntryPath: path.join(stateDir, "missing-daemon.mjs"), fallbackToDirect: true },
  );
  const lines: string[] = [];
  const unsubscribe = transport.onStderrLine((line) => lines.push(line));
  try {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && lines.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(lines, ["Error 429, Message: quota, Status: RESOURCE_EXHAUSTED"]);
  } finally {
    unsubscribe();
    await transport.close().catch(() => undefined);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("supervisor shuts down cleanly on early agent exit without hanging on broken stdout", { skip: process.platform === "win32" }, async () => {
  const supervisor = path.resolve("extension/runtime/supervisor.mjs");
  const child = spawn(
    process.execPath,
    [supervisor, "--command", process.execPath, "-e", "process.stdout.write('hi\\n'); process.exit(0);"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const out: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.once("exit", (c, s) => resolve([c, s]));
  });
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(Buffer.concat(out).toString("utf8"), "hi\n");
});

test("steerTimings treats empty environment variables as unset defaults", () => {
  assert.deepEqual(
    steerTimings({ OMP_ACP_STEER_GRACE_MS: "", OMP_ACP_STEER_GRACE_MAX_MS: "  " }),
    { idleMs: 60_000, maxMs: 300_000 },
  );
});

test("cleanOmpSystemInstructions does not treat inline backtick code spans as unclosed fences", () => {
  const input = [
    "```inline``` example on one line",
    "## MCP Tool Routes",
    "drop me",
    "## Keep Heading",
    "keep me",
  ].join("\n");
  const cleaned = cleanOmpSystemInstructions(input);
  assert.doesNotMatch(cleaned, /drop me/u);
  assert.match(cleaned, /keep me/u);
});

test("restoreOmpToolDescriptions tolerates undefined tool description", () => {
  const instructions = [
    "namespace functions {",
    "// Read a file.",
    "type read = (_: { file_path: string }) => any;",
    "}",
  ].join("\n");
  const tools = [{ name: "read", label: "read", parameters: { type: "object", properties: { file_path: { type: "string" } } } }] as unknown as Tool[];
  const restored = restoreOmpToolDescriptions(tools, instructions);
  assert.equal(restored[0]!.description, "Read a file.");
});

test("TranscriptRouting.resolve returns the rotated routing id without mutating state", () => {
  const routing = new TranscriptRouting();
  const oldOwner = { id: "old" } as never;
  const newOwner = { id: "new" } as never;
  routing.noteStream("old-route", oldOwner);
  assert.equal(routing.take("transcript-1", "/tmp/a.jsonl"), "transcript-1");
  routing.noteStream("transcript-1", oldOwner);
  routing.take("transcript-1", "/tmp/a.jsonl");
  routing.noteStream("rotated-route", newOwner, oldOwner);
  assert.equal(routing.resolve("transcript-1"), "transcript-1");
  assert.equal(routing.take("transcript-1", "/tmp/a.jsonl"), "rotated-route");
  assert.equal(routing.resolve("transcript-1"), "rotated-route");
});

test("TierConnection does not flush held AgentNoticeFilter text into a steer-muted turn", async () => {
  const emitted: string[] = [];
  const conn = Object.create(TierConnection.prototype) as unknown as {
    steerMuted: Set<string>;
    steerActivity: Map<string, Set<() => void>>;
    noticeFilter: AgentNoticeFilter;
    noticeClosed: Set<string>;
    noticeHandler: (notification: unknown) => Promise<void>;
    emitHeldNotice: (sessionId: string, force?: boolean) => Promise<void>;
    promptWithContinuations: (req: { sessionId: string; prompt: unknown[] }, signal?: AbortSignal, userSignal?: AbortSignal) => Promise<{ stopReason: string }>;
    promptForModel: (req: unknown) => Promise<{ stopReason: string }>;
    maxContinuations: number;
  };
  conn.steerMuted = new Set(["s1"]);
  conn.steerActivity = new Map();
  conn.noticeFilter = new AgentNoticeFilter();
  conn.noticeClosed = new Set();
  conn.noticeHandler = async (n) => { emitted.push(JSON.stringify(n)); };
  conn.noticeFilter.accept("s1", "⚠");
  await conn.emitHeldNotice("s1", true);
  assert.deepEqual(emitted, []);

  let calls = 0;
  conn.maxContinuations = 3;
  conn.promptForModel = async () => { calls++; return { stopReason: "max_tokens" }; };
  await conn.promptWithContinuations({ sessionId: "s1", prompt: [] }, undefined, AbortSignal.abort());
  assert.equal(calls, 1);
});

test("yieldToolBoundary reports the completed model step usage before ending the toolUse message", () => {
  const runtime = Object.create(AntigravityRuntime.prototype) as unknown as {
    yieldToolBoundary: (binding: Record<string, unknown>) => void;
  };
  const writer = new PiEventWriter({ id: "gemini-3.8-flash" });
  const binding = {
    session: { sessionId: "acp-usage-1" },
    connection: {
      getFreshContextTokens: () => 1_234,
      takeStepUsage: () => ({
        inputTokens: 140,
        outputTokens: 20,
        thoughtTokens: 10,
        cachedReadTokens: 40,
        cachedWriteTokens: 5,
        totalTokens: 165,
      }),
    },
    writer,
    boundaryUsageRev: 0,
    lastToolBoundaryUsageSource: "none",
  };
  runtime.yieldToolBoundary(binding);
  assert.equal(writer.finished, true);
  assert.equal(writer.message.stopReason, "toolUse");
  assert.equal(writer.message.usage.input, 100);
  assert.equal(writer.message.usage.cacheRead, 40);
  assert.equal(writer.message.usage.cacheWrite, 5);
  assert.equal(writer.message.usage.reasoning, 10);
  assert.equal(writer.message.usage.contextTokens, 1_234);
  assert.equal(writer.message.usage.contextTokensSource, "server");
});

test("awaitContinuation honors queue-mode steer after tool return and cleans up yielded signal listeners", async () => {
  const prevSteer = process.env.OMP_ACP_STEER_MODE;
  process.env.OMP_ACP_STEER_MODE = "queue";
  try {
    const runtime = Object.create(AntigravityRuntime.prototype) as unknown as {
      awaitContinuation: (binding: Record<string, unknown>, writer: { finished: boolean }, signal?: AbortSignal) => Promise<void>;
      yieldToolBoundary: (binding: Record<string, unknown>) => void;
    };
    const turn = Promise.withResolvers<void>();
    let muted = 0;
    let cancelled = 0;
    let closed = 0;
    const binding: Record<string, unknown> = {
      session: { sessionId: "acp-cont-1" },
      connection: {
        muteSteerChunks() { muted++; },
        async cancel() { cancelled++; },
        async close() { closed++; },
      },
      turnCompletion: turn.promise,
      abortRequested: false,
      ompSeeding: false,
      permission: undefined,
      pendingTools: new Map(),
      boundaryUsageRev: 0,
      lastToolBoundaryUsageSource: "none",
    };

    const writer1 = {
      finished: false,
      noteServerContextTokens() {},
      done() { this.finished = true; },
    };
    binding.writer = writer1;
    const steerController = new AbortController();
    const wait1 = runtime.awaitContinuation(binding, writer1, steerController.signal);
    steerController.abort();
    assert.equal(muted, 1);
    assert.equal(cancelled, 0);
    assert.equal(closed, 0);
    assert.equal(binding.abortRequested, false);
    turn.resolve();
    await wait1;

    const turn2 = Promise.withResolvers<void>();
    binding.turnCompletion = turn2.promise;
    const writer2 = {
      finished: false,
      noteServerContextTokens() {},
      done() { this.finished = true; },
    };
    binding.writer = writer2;
    const controller2 = new AbortController();
    const wait2 = runtime.awaitContinuation(binding, writer2, controller2.signal);
    runtime.yieldToolBoundary(binding);
    await wait2;
    assert.equal(writer2.finished, true);
    assert.equal(getEventListeners(controller2.signal, "abort").length, 0);

    const writer3 = {
      finished: false,
      noteServerContextTokens() {},
      done() { this.finished = true; },
    };
    binding.writer = writer3;
    controller2.abort(new Error("late caller cleanup"));
    assert.equal(cancelled, 0);
    assert.equal(closed, 0);
    assert.equal(binding.abortRequested, false);
    turn2.resolve();
  } finally {
    if (prevSteer === undefined) delete process.env.OMP_ACP_STEER_MODE;
    else process.env.OMP_ACP_STEER_MODE = prevSteer;
  }
});

test("loginGoogle honors pre-aborted signals and uses `agy login`, not ACP authenticate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-login-stub-"));
  const stub = createLoginStub({ dir, statusExit: 0 });
  const prevBin = process.env.OMP_ACP_LOGIN_BIN;
  process.env.OMP_ACP_LOGIN_BIN = stub.bin;
  try {
    let spawns = 0;
    const runtime = new AntigravityRuntime(() => {
      spawns++;
      throw new Error("sync spawn boom");
    }, "default", undefined, { ensureAgent: false });

    const preAborted = AbortSignal.abort(new Error("cancelled"));
    await assert.rejects(runtime.loginGoogle(preAborted), /abort|cancel/i);
    await assert.rejects(runtime.verifyApiKey("AIza-test-key", preAborted), /abort|cancel/i);
    assert.equal(spawns, 0);

    await assert.rejects(runtime.loginGoogle(), /sync spawn boom/);
    assert.equal(fs.readFileSync(stub.log, "utf8").trim(), "login --status");
  } finally {
    if (prevBin === undefined) delete process.env.OMP_ACP_LOGIN_BIN;
    else process.env.OMP_ACP_LOGIN_BIN = prevBin;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runShadow rejects concurrent duplicate side requests and rebuilds unseeded model mismatches", async () => {
  const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
  const models = {
    currentModelId: "gemini-3.8-flash",
    availableModels: [
      { modelId: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { modelId: "gemini-4-argon", name: "Gemini 4 Argon" },
    ],
  };
  let created = 0;
  let releasePrompt: (() => void) | undefined;
  const sessionModels: string[] = [];
  const runtime = new AntigravityRuntime(() => {
    const id = `shadow-${++created}`;
    let alive = true;
    const conn = {
      process: { get alive() { return alive; }, pid: created, generation: created, exited: new Promise(() => {}) },
      async initialize() {
        return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {}, promptCapabilities: {} } };
      },
      async newSession() { return { sessionId: id, modes, models }; },
      getSessionState() { return { modes, models }; },
      async setMode() {},
      async setModel(_sid: string, modelId: string) { sessionModels.push(`${id}:${modelId}`); },
      holdPromptWatchdog() { return () => {}; },
      async prompt() {
        await new Promise<void>(resolve => { releasePrompt = resolve; });
        return { stopReason: "end_turn" };
      },
      async cancel() {},
      async closeSession() { return true; },
      async discardSession() {},
      async close() { alive = false; },
    };
    return conn as unknown as TierConnection;
  }, "default", undefined, { ensureAgent: false });

  try {
    const baseModel = (id: string) => ({
      id, name: id, api: "antigravity-acp-provider" as const, provider: "antigravity-acp-provider" as const,
      reasoning: false, input: ["text"] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000, maxTokens: 8_192,
    });
    const ctx = {
      messages: [
        { role: "user" as const, content: "hello", timestamp: 1 },
        { role: "assistant" as const, content: [{ type: "text" as const, text: "hi" }], api: "antigravity-acp-provider", provider: "antigravity-acp-provider", model: "gemini-3.8-flash", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" as const, timestamp: 2 },
        { role: "user" as const, content: "side q", timestamp: 3 },
      ],
      tools: [],
    };
    const provider = (runtime as unknown as {
      runShadow: (route: unknown, model: unknown, context: unknown, options: unknown, writer: unknown) => Promise<void>;
    });
    const makeWriter = () => ({
      message: { content: [], usage: {}, stopReason: "pending" },
      failureContext: {},
      finished: false,
      noteFailureContext() {},
      text() {},
      thinking() {},
      done() { this.finished = true; },
      fail() { this.finished = true; },
    });
    const route = { kind: "shadow", routingId: "btw-1", parentRoutingId: "main-parent" };

    const first = provider.runShadow(route, baseModel("gemini-3.8-flash"), ctx, { sessionId: "btw-1", parentSessionId: "main-parent" }, makeWriter());
    await assert.rejects(
      provider.runShadow(route, baseModel("gemini-3.8-flash"), ctx, { sessionId: "btw-1", parentSessionId: "main-parent" }, makeWriter()),
      /already in progress/i,
    );
    while (!releasePrompt) await new Promise(resolve => setTimeout(resolve, 5));
    releasePrompt();
    await first;

    const bindings = (runtime as unknown as { resolvedBindings: Set<{ key: string; shadow?: unknown; modelId: string }> }).resolvedBindings;
    for (const b of bindings) if (b.key.includes("main-parent")) b.shadow = undefined;
    releasePrompt = undefined;
    const second = provider.runShadow(route, baseModel("gemini-4-argon"), ctx, { sessionId: "btw-1", parentSessionId: "main-parent" }, makeWriter());
    while (!releasePrompt) await new Promise(resolve => setTimeout(resolve, 5));
    releasePrompt();
    await second;
    assert.ok(sessionModels.some(entry => entry.endsWith(":gemini-4-argon")), `expected rebuild for gemini-4-argon, got ${JSON.stringify(sessionModels)}`);
  } finally {
    await runtime.close();
  }
});

test("/antigravity-acp update fails closed when runtimeSource is pinned to cli and agy is missing", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-update-cli-pin-"));
  const state = path.join(work, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ runtimeSource: "cli" }));
  const prevPath = process.env.PATH;
  const prevBin = process.env.AGY_ACP_BIN;
  process.env.PATH = "";
  delete process.env.AGY_ACP_BIN;
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  try {
    await registerOmpAdapter({
      on(name, handler) { hooks.set(name, handler); },
      registerTool() {},
      registerProvider() {},
      registerCommand(_name, value) { command = value.handler; },
    }, state);
    assert.ok(command);
    await assert.rejects(
      command!("update", { ui: { notify() {} } }),
      /agy/i,
    );
  } finally {
    await hooks.get("session_shutdown")?.({}, { ui: { notify() {} } });
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    if (prevBin === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = prevBin;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("/antigravity-acp update reports an external env channel without downloading", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-update-env-"));
  const state = path.join(work, "state");
  const binary = path.join(work, "custom-agy");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ runtimeSource: "auto" }));
  fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(binary, 0o755);
  const prevBin = process.env.AGY_ACP_BIN;
  process.env.AGY_ACP_BIN = binary;
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const notices: string[] = [];
  try {
    await registerOmpAdapter({
      on(name, handler) { hooks.set(name, handler); },
      registerTool() {},
      registerProvider() {},
      registerCommand(_name, value) { command = value.handler; },
    }, state);
    assert.ok(command);
    await command("update", { ui: { notify: (text: string) => { notices.push(text); } } });
    const report = notices.at(-1) ?? "";
    assert.match(report, /Channel:\s+env/);
    assert.match(report, /managed externally \(env\)/);
  } finally {
    await hooks.get("session_shutdown")?.({}, { ui: { notify() {} } });
    if (prevBin === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = prevBin;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("/antigravity-acp update check routes managed runtimeSource to the Google CLI manifest", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-update-managed-cli-"));
  const home = path.join(work, "home");
  const state = path.join(work, "state");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ runtimeSource: "managed" }));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
    fetch: globalThis.fetch,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = path.join(work, "pi-agent");
  process.env.PATH = "";
  delete process.env.AGY_ACP_BIN;
  if (os.homedir() !== home) {
    for (const [key, value] of Object.entries(previous)) {
      if (key === "fetch") globalThis.fetch = value as typeof fetch;
      else if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
    t.skip("os.homedir() does not follow HOME in this runtime");
    return;
  }
  const key = managedAgyCliPlatformKey(process.platform, process.arch, isMuslLinux());
  const suffix = process.platform === "win32" ? ".exe" : ".tar.gz";
  const manifestUrl = `${AGY_CLI_MANIFEST_BASE_URL}/${key}.json`;
  const manifest = JSON.stringify({
    version: "9.9.9",
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/9.9.9/cli${suffix}`,
    sha512: "a".repeat(128),
  });
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requested.push(url);
    if (url === manifestUrl) return new Response(manifest, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const notices: string[] = [];
  try {
    await registerOmpAdapter({
      on(name, handler) { hooks.set(name, handler); },
      registerTool() {},
      registerProvider() {},
      registerCommand(_name, value) { command = value.handler; },
    }, state);
    assert.ok(command);
    await command("update check", { ui: { notify: (text: string) => { notices.push(text); } } });
    const report = notices.at(-1) ?? "";
    assert.match(report, /Channel:\s+managed/);
    assert.match(report, /Approved:\s+9\.9\.9/);
    assert.match(report, /Update available:\s+yes/);
    assert.match(report, /Managed agy CLI 9\.9\.9 is available/);
    assert.deepEqual(requested, [manifestUrl]);
    assert.equal(fs.existsSync(path.join(home, ".local", "opt", "agy-cli", "install.json")), false);
  } finally {
    await hooks.get("session_shutdown")?.({}, { ui: { notify() {} } });
    globalThis.fetch = previous.fetch;
    for (const key of ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "AGY_ACP_BIN", "PATH"] as const) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("/antigravity-acp update check routes managed-acp runtimeSource to the legacy signed manifest", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-update-managed-acp-"));
  const home = path.join(work, "home");
  const state = path.join(work, "state");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ runtimeSource: "managed-acp" }));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
    fetch: globalThis.fetch,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = path.join(work, "pi-agent");
  process.env.PATH = "";
  delete process.env.AGY_ACP_BIN;
  if (os.homedir() !== home) {
    globalThis.fetch = previous.fetch;
    for (const key of ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "AGY_ACP_BIN", "PATH"] as const) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
    t.skip("os.homedir() does not follow HOME in this runtime");
    return;
  }
  const approvedVersion = latestManifestRelease(readBundledRuntimeManifest()).version;
  const key = platformKey();
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    requested.push(url);
    if (url.endsWith("/antigravity-acp/agent.json")) {
      return new Response(JSON.stringify({
        version: "99.0.0",
        distribution: { binary: { [key]: { archive: "https://example.test/fixture.zip" } } },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const notices: string[] = [];
  try {
    await registerOmpAdapter({
      on(name, handler) { hooks.set(name, handler); },
      registerTool() {},
      registerProvider() {},
      registerCommand(_name, value) { command = value.handler; },
    }, state);
    assert.ok(command);
    await command("update check", { ui: { notify: (text: string) => { notices.push(text); } } });
    const report = notices.at(-1) ?? "";
    assert.match(report, /Channel:\s+managed-acp/);
    assert.match(report, new RegExp(`Approved:\\s+${approvedVersion.replaceAll(".", "\\.")}`));
    assert.match(report, /Latest:\s+99\.0\.0/);
    assert.match(report, /Approval pending:\s+yes/);
    assert.ok(requested.some(url => url.endsWith("/antigravity-acp/agent.json")));
  } finally {
    await hooks.get("session_shutdown")?.({}, { ui: { notify() {} } });
    globalThis.fetch = previous.fetch;
    for (const key of ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "AGY_ACP_BIN", "PATH"] as const) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});

interface AskTestWriter {
  finished: boolean;
  toolCall(): void;
  done(this: AskTestWriter): void;
}

interface AskTestBinding {
  session: { sessionId: string };
  connection: {
    holdPromptWatchdog(id: string): () => void;
    getFreshContextTokens(id: string): undefined;
  };
  pendingTools: Map<string, { resolve: (result: unknown) => void }>;
  route: { kind: string };
  abortRequested: boolean;
  permission: undefined;
  writer: AskTestWriter;
  toolBatchTimer?: NodeJS.Timeout;
}

test("requestPiTool yields ask immediately and batches ordinary tools", async () => {
  const runtime = Object.create(AntigravityRuntime.prototype) as unknown as {
    requestPiTool: (binding: AskTestBinding, invocation: {
      id: string; name: string; arguments: Record<string, unknown>;
    }) => Promise<unknown>;
  };
  const makeBinding = (): AskTestBinding => ({
    session: { sessionId: "acp-ask-1" },
    connection: {
      holdPromptWatchdog() { return () => {}; },
      getFreshContextTokens() { return undefined; },
    },
    pendingTools: new Map(),
    route: { kind: "main" },
    abortRequested: false,
    permission: undefined,
    writer: {
      finished: false,
      toolCall() {},
      done(this: AskTestWriter) { this.finished = true; },
    },
  });

  // `ask` opens a host-owned form; the stream must end synchronously so the
  // host opens it while the stream is still live and focuses its input.
  const askBinding = makeBinding();
  const askPending = runtime.requestPiTool(askBinding, { id: "ask-1", name: "ask", arguments: { html: "<form/>" } });
  assert.equal(askBinding.writer.finished, true);
  assert.equal(askBinding.toolBatchTimer, undefined);
  askBinding.pendingTools.get("ask-1")!.resolve({ content: [] });
  await askPending;

  // Ordinary tools still wait for the batch timer so consecutive calls
  // arrive in one boundary.
  const readBinding = makeBinding();
  const readPending = runtime.requestPiTool(readBinding, { id: "read-1", name: "read", arguments: { path: "x" } });
  assert.equal(readBinding.writer.finished, false);
  assert.notEqual(readBinding.toolBatchTimer, undefined);
  clearTimeout(readBinding.toolBatchTimer);
  readBinding.pendingTools.get("read-1")!.resolve({ content: [] });
  await readPending;
});

test("requestPiTool rejects duplicate invocation id without displacing the first pending entry", async () => {
  const runtime = Object.create(AntigravityRuntime.prototype) as unknown as {
    requestPiTool: (binding: AskTestBinding, invocation: {
      id: string; name: string; arguments: Record<string, unknown>;
    }) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
  };
  const binding: AskTestBinding = {
    session: { sessionId: "acp-dup-1" },
    connection: {
      holdPromptWatchdog() { return () => {}; },
      getFreshContextTokens() { return undefined; },
    },
    pendingTools: new Map(),
    route: { kind: "main" },
    abortRequested: false,
    permission: undefined,
    writer: {
      finished: false,
      toolCall() {},
      done(this: AskTestWriter) { this.finished = true; },
    },
  };
  const first = runtime.requestPiTool(binding, { id: "dup-1", name: "read", arguments: { path: "first" } });
  const originalEntry = binding.pendingTools.get("dup-1");
  assert.ok(originalEntry);
  const duplicate = await runtime.requestPiTool(binding, { id: "dup-1", name: "read", arguments: { path: "second" } });
  assert.equal(duplicate.isError, true);
  assert.equal(binding.pendingTools.get("dup-1"), originalEntry);
  clearTimeout(binding.toolBatchTimer);
  originalEntry.resolve({ content: [{ type: "text", text: "from-first" }] });
  const resolved = await first;
  assert.equal(resolved.isError, undefined);
});
