import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { canonicalJson, readBundledRuntimeManifest } from "../extension/runtime/acp/runtime-manifest.ts";
import { SharedDaemonTransport } from "../extension/runtime/acp/shared-daemon-client.ts";
import { AcpMuxServer } from "../extension/runtime/acp/shared-daemon-mux.ts";
import { computeSharedDaemonKey } from "../extension/runtime/acp/shared-daemon-protocol.ts";
import { BoundedStderrTail } from "../extension/runtime/acp/stderr-tail.ts";
import { ACP_STEP_TEXT_BYTES, buildPromptParts } from "../extension/runtime/prompt.ts";
import { AntigravityRuntime } from "../extension/runtime/runtime.ts";
import { restoreOmpToolDescriptions } from "../extension/tool-catalog.ts";
import { cleanOmpSystemInstructions } from "../extension/tool-routing.ts";
import { TranscriptRouting } from "../extension/transcript-routing.ts";
import { steerTimings } from "../extension/turn-cancellation.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import { AgentNoticeFilter } from "../extension/agent-notices.ts";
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
    // Wait until connect() fails and starts the direct fallback process.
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
  const attempt = routing.noteStream("old-route", oldOwner);
  assert.equal(routing.take("transcript-1", "/tmp/a.jsonl"), "transcript-1");
  void attempt;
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

  // Also verify promptWithContinuations stops when userSignal is aborted.
  let calls = 0;
  conn.maxContinuations = 3;
  conn.promptForModel = async () => { calls++; return { stopReason: "max_tokens" }; };
  await conn.promptWithContinuations({ sessionId: "s1", prompt: [] }, undefined, AbortSignal.abort());
  assert.equal(calls, 1);
});

