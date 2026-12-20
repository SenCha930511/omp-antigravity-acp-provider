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
  const started = Date.now();
  try {
    // Allow connect() to fail and start the direct fallback process.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await transport.close();
    const exit = await transport.exited;
    assert.equal(exit.code, 0);
    assert.ok(Date.now() - started < 5_000, "direct fallback should exit via stdin EOF promptly");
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

