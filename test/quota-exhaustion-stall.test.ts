import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AcpFailure, classifyAcpFailure } from "../extension/acp-errors.ts";
import { AntigravityAcpConnection } from "../extension/runtime/acp/connection.ts";
import { AcpOperationTimeoutError, AntigravityAcpError } from "../extension/runtime/acp/errors.ts";
import { ResourceExhaustionTracker } from "../extension/runtime/acp/quota.ts";
import { runtimeSetupError } from "../extension/runtime/managed.ts";

test("ResourceExhaustionTracker counts only retries following 429 RESOURCE_EXHAUSTED and parses Go durations", () => {
  const fired: string[] = [];
  const tracker = new ResourceExhaustionTracker(message => fired.push(message), {
    maxRetries: 2,
    graceMs: 100_000,
    startupMarginMs: 60_000,
  });
  try {
    // Retry without preceding 429 RESOURCE_EXHAUSTED is ignored.
    tracker.noteStderrLine("Encountered retryable api error. retrying in 4s");
    assert.equal(tracker.retryCount, 0);

    // Another HTTP error supersedes a prior 429.
    tracker.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    tracker.noteStderrLine("Error 503, Message: unavailable, Status: UNAVAILABLE");
    tracker.noteStderrLine("Encountered retryable api error. retrying in 2s");
    assert.equal(tracker.retryCount, 0);

    // First valid 429 retry (750ms).
    tracker.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    tracker.noteStderrLine("Encountered retryable api error. retrying in 750ms");
    assert.equal(tracker.retryCount, 1);
    assert.equal(tracker.nextRetryDelayMs, 750);
    assert.equal(fired.length, 0);

    // Model progress resets retry accounting.
    tracker.noteProgress();
    assert.equal(tracker.retryCount, 0);

    // Duration parsing across compound units and firing past maxRetries.
    tracker.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    tracker.noteStderrLine("Encountered retryable api error. retrying in 1s");
    assert.equal(tracker.retryCount, 1);
    assert.equal(tracker.nextRetryDelayMs, 1_000);

    tracker.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    tracker.noteStderrLine("Encountered retryable api error. retrying in 2.5s");
    assert.equal(tracker.retryCount, 2);
    assert.equal(tracker.nextRetryDelayMs, 2_500);
    assert.equal(fired.length, 0);

    tracker.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    tracker.noteStderrLine("Encountered retryable api error. retrying in 4s");
    assert.equal(fired.length, 1);
    assert.match(fired[0]!, /HTTP 429 RESOURCE_EXHAUSTED/u);
    assert.match(fired[0]!, /retried 3 times, next retry in 4s/u);
  } finally {
    tracker.dispose();
  }
});

test("ResourceExhaustionTracker fires immediately when total delay exceeds graceMs or after silent startup margin", async () => {
  const graceFired: string[] = [];
  const grace = new ResourceExhaustionTracker(message => graceFired.push(message), {
    maxRetries: 5,
    graceMs: 1_500,
    startupMarginMs: 60_000,
  });
  try {
    grace.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    grace.noteStderrLine("Encountered retryable api error. retrying in 2s");
    assert.equal(graceFired.length, 1);
    assert.match(graceFired[0]!, /retried 1 time, next retry in 2s/u);
  } finally {
    grace.dispose();
  }

  const silentFired: string[] = [];
  const silent = new ResourceExhaustionTracker(message => silentFired.push(message), {
    maxRetries: 5,
    graceMs: 60_000,
    startupMarginMs: 25,
    unknownDelayMs: 10,
  });
  try {
    silent.noteStderrLine("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED");
    silent.noteStderrLine("Encountered retryable api error. retrying in");
    assert.equal(silentFired.length, 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(silentFired.length, 1);
    assert.match(silentFired[0]!, /next retry delay unknown/u);
  } finally {
    silent.dispose();
  }
});

test("AntigravityAcpConnection fast-fails 429 RESOURCE_EXHAUSTED retry stalls and closes child", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-429-stall-"));
  const agentScript = `
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fixture", version: "1.0.0" } },
          }) + "\\n");
        } else if (msg.method === "session/new") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "s-429" },
          }) + "\\n");
        } else if (msg.method === "session/prompt") {
          for (let i = 0; i < 3; i++) {
            process.stderr.write("Error 429, Message: exhausted, Status: RESOURCE_EXHAUSTED\\n");
            process.stderr.write("Encountered retryable api error. retrying in 1s\\n");
          }
          // Never answer session/prompt; without fast-fail this hangs until watchdog.
        }
      }
    });
  `;
  const connection = new AntigravityAcpConnection({
    cwd,
    command: process.execPath,
    args: ["-e", agentScript],
    initializeTimeoutMs: 5_000,
    operationTimeoutMs: 5_000,
  });
  try {
    await connection.initialize();
    const session = await connection.newSession(cwd);
    const started = Date.now();
    const err = await connection.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "hi" }],
    }).catch((cause: unknown) => cause);
    assert.ok(Date.now() - started < 5_000, "429 stall must fail rapidly");
    assert.ok(err instanceof AntigravityAcpError, `expected AntigravityAcpError, got ${String(err)}`);
    assert.equal(err.code, "quota");
    await connection.process.exited;
    assert.equal(connection.process.alive, false);

    // Ensure OMP failure classification still distinguishes genuine quota from fingerprinted 429.
    const normal = classifyAcpFailure(err) as AcpFailure;
    assert.equal(normal.code, "quota");
    assert.match(normal.message, /quota exceeded/iu);
    const fingerprinted = classifyAcpFailure(err, { promptFingerprinted: true }) as AcpFailure;
    assert.equal(fingerprinted.code, "prompt_rejected");
    assert.match(fingerprinted.message, /fingerprint/iu);
  } finally {
    await connection.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("runtimeSetupError adds Intel macOS guidance only for darwin-x86_64 initialize timeouts and redacts secrets", () => {
  const intel = { platform: "darwin-x86_64", version: "1.5.2" };
  const timeout = new AcpOperationTimeoutError("initialize", 90_000, "api_key=super-secret-value");
  const error = runtimeSetupError(timeout, intel);
  assert.equal(error.code, "spawn");
  assert.equal(error.cause, timeout);
  assert.match(error.message, /issues\/1393/u);
  assert.match(error.message, /Hardened Runtime\/libffi/u);
  assert.match(error.message, /does not remove or replace code signatures/u);
  assert.doesNotMatch(error.message, /super-secret-value/u);

  for (const [platform, cause] of [
    ["darwin-aarch64", timeout],
    ["linux-x86_64", timeout],
    ["windows-x86_64", timeout],
    ["darwin-x86_64", new AcpOperationTimeoutError("session/new", 90_000)],
    ["darwin-x86_64", new AntigravityAcpError("protocol", "SyntaxWarning")],
    ["darwin-x86_64", new Error("initialize timed out after 90000ms api_key=secret-two")],
  ] as const) {
    const other = runtimeSetupError(cause, { platform, version: "1.5.2" });
    assert.doesNotMatch(other.message, /issues\/1393/u);
    assert.match(other.message, /trusted manual installation/u);
    assert.doesNotMatch(other.message, /secret-two/u);
    assert.equal(other.cause, cause);
  }
});
