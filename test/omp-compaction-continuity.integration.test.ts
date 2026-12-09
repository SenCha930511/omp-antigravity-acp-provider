import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

const source = process.env.OMP_ACP_TEST_OMP_SOURCE;
const model = "antigravity-acp-provider/gemini-3.8-flash";
const fixture = path.resolve("test/fixtures/session-switch-extension.ts");

interface Frame {
  type: string;
  id?: string;
  success?: boolean;
  status?: string;
  error?: { retryable?: boolean };
  data?: { sessionId?: string };
}

interface TraceEntry {
  kind: string;
  id?: string;
  event?: string;
  sessionId?: string;
  requiresCompaction?: boolean;
  label?: string;
  hiddenSeed?: boolean;
  usage?: { contextTokens?: number; contextTokensSource?: string };
}

const options = {
  skip: source ? false : "Set OMP_ACP_TEST_OMP_SOURCE to the patched OMP checkout",
  timeout: 30_000,
};

test("OMP uses ACP occupancy, isolates soft summaries, then compacts and retries a cold rebuild", options,
  t => exerciseContinuity(t, "recover"));
test("OMP stops a still-oversized cold ACP rebuild after two compaction retries without sending any prompts", options,
  t => exerciseContinuity(t, "cap"));

async function exerciseContinuity(t: TestContext, scenario: "recover" | "cap") {
  assert.ok(source);
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-continuity-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agent = path.join(home, "agent");
  const state = path.join(agent, "antigravity-acp-provider");
  await fs.mkdir(state, { recursive: true });
  await fs.writeFile(path.join(state, "models-cache.json"), JSON.stringify({ schemaVersion: 2,
    models: [{ modelId: "gemini-3.8-flash", name: "Offline flash" }] }));
  await fs.writeFile(path.join(state, "context.json"), JSON.stringify({ defaults: {
    contextWindow: 1_000_000, maxTokens: 32_000, maxColdSeedSteps: 0, usageMode: "off",
  }, models: {} }));
  const config = path.join(home, "config.json");
  await fs.writeFile(config, JSON.stringify({ compaction: {
    enabled: true, methodOrder: ["soft"], thresholdTokens: 120_000, thresholdPercent: -1,
    keepRecentTokens: 128, reserveTokens: 8_192, asyncEnabled: false, autoContinue: true,
  }, memory: { enabled: false } }));

  const child = spawn("bun", [path.resolve(source, "packages/coding-agent/src/cli.ts"), "--mode", "rpc",
    "--no-extensions", "-e", fixture, "--model", model,
    "--smol", model, "--thinking", "off", "--tools", "read", "--no-skills", "--no-rules", "--no-context-files",
    "--no-title", "--no-lsp", "--config", config, "--system-prompt", "OFFLINE_CONTINUITY_FIXTURE",
  ], { cwd: home, stdio: ["pipe", "pipe", "pipe"], env: {
    PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state"), PI_CODING_AGENT_DIR: agent,
    GEMINI_HOME: path.join(home, "gemini"), GEMINI_API_KEY: "offline-fixture", AGY_ACP_BIN: process.execPath,
    OMP_ACP_SESSION_TEST_STATE: state, OMP_ACP_SESSION_TEST_CONTINUITY: "1", OMP_ACP_SESSION_TEST_BILLING_USAGE: "1",
    ...(scenario === "cap" ? { OMP_ACP_SESSION_TEST_RECOVERY_CAP: "1" } : {}),
    OMP_ACP_IDLE_TIMEOUT_MS: "2000", OMP_ACP_MAX_IDLE_RUNTIMES: "0", OMP_ACP_MAX_COLD_SEED_STEPS: "0",
    OMP_ACP_USAGE: "off", OMP_ACP_WARMUP: "off",
  } });
  const exited = once(child, "exit");
  let stderr = "";
  let serial = 0;
  const events = new Map<string, Frame>();
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-12_000); });
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const frame: Frame = JSON.parse(line);
      if (frame.id) events.set(`${frame.type}:${frame.id}`, frame);
    } catch { /* Ignore non-RPC startup output. */ }
  });
  // The RPC process owns the idle timer. Poll observable close records rather
  // than assuming an elapsed sleep means it has released the process.
  async function until<T>(get: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
    const deadline = Date.now() + 8_000;
    do {
      const found = await get();
      if (found !== undefined) return found;
      if (child.exitCode !== null) break;
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail(`OMP did not produce ${label}.\n${stderr}`);
  }
  async function command(type: string, fields: object = {}) {
    const id = String(++serial);
    child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const result = await until(() => events.get(`response:${id}`), type);
    assert.equal(result.success, true, JSON.stringify(result));
    return result;
  }
  async function promptResult(message: string) {
    const sent = await command("prompt", { message });
    return until(() => events.get(`prompt_result:${sent.id}`), message.slice(0, 40));
  }
  async function prompt(message: string) {
    const result = await promptResult(message);
    assert.equal(result.status, "completed", JSON.stringify(result));
  }
  async function trace(): Promise<TraceEntry[]> {
    const file = await fs.readFile(path.join(state, "trace.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return file.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  }
  async function rejectResumeAfterIdle(id: string) {
    await until(async () => (await trace()).find(row => row.kind === "close" && row.id === id), "clean idle eviction");
    await fs.writeFile(path.join(state, "reject-resume"), "");
    return (await trace()).length;
  }
  const largeTurn = (i: number) => prompt(`CONTINUITY_WARM_${i} ${"offline history sample 3 ".repeat(6_000)}`);
  try {
    const start = await command("get_state");
    const main = start.data?.sessionId;
    assert.ok(main);
    for (let i = 0; i < 5; i++) await largeTurn(i);
    const warm = await trace();
    const warmPrompts = warm.filter(row => row.kind === "prompt" && row.label?.startsWith("CONTINUITY_WARM_"));
    const original = warmPrompts[0]?.id;
    assert.ok(original);
    assert.equal(warmPrompts.length, 5);
    assert.ok(warmPrompts.every(row => row.id === original), "local growth must not retire the warm ACP session");
    assert.ok(warm.some(row => row.kind === "done-usage" && row.usage?.contextTokens === 60_000 && row.usage.contextTokensSource === "server"));
    assert.ok(warm.some(row => row.kind === "done-usage" && row.usage?.contextTokens === 5_000 && row.usage.contextTokensSource === "server"));
    assert.ok(!warm.some(row => row.event === "session_compact" || row.sessionId?.includes(":compact:")), "local transcript and billing pressure must not trigger compaction");

    if (scenario === "cap") {
      const before = await rejectResumeAfterIdle(original);
      const result = await promptResult("CONTINUITY_STILL_TOO_LARGE");
      assert.equal(result.status, "error");
      assert.equal(result.error?.retryable, false);
      const recovery = (await trace()).slice(before);
      assert.ok(recovery.some(row => row.kind === "resume-rejected" && row.id === original));
      assert.equal(recovery.filter(row => row.kind === "stream" && row.sessionId === main).length, 3);
      assert.deepEqual(recovery.flatMap(row => {
        if (row.kind === "adapter-error" && row.sessionId === main) return [row.requiresCompaction];
        if (row.event === "session_compact") return ["compact"];
        return [];
      }), [true, "compact", true, "compact", true]);
      assert.equal(recovery.filter(row => row.kind === "new").length, 1, "the retries must reuse the prepared binding");
      assert.ok(!recovery.some(row => row.kind === "prompt"), "no rejected rebuild may send a seed or a current ACP prompt");
      return;
    }

    await command("compact");
    const manual = (await trace()).slice(warm.length);
    assert.ok(manual.some(row => row.kind === "stream" && row.sessionId?.startsWith(`${main}:compact:`)));
    const manualPrompts = manual.filter(row => row.kind === "prompt");
    assert.ok(manualPrompts.length > 0);
    assert.ok(manualPrompts.every(row => row.id !== original), "no summary prompt may reach the active ACP conversation");
    assert.ok(!manual.some(row => row.kind === "close" && row.id === original), "summary cleanup must leave the main runtime alone");
    const summaryIds = new Set(manualPrompts.map(row => row.id));
    await until(async () => {
      const closed = new Set((await trace()).filter(row => row.kind === "close").map(row => row.id));
      const saved: Array<{ acpSessionId: string }> = JSON.parse(await fs.readFile(path.join(state, "sessions.json"), "utf8"));
      return [...summaryIds].every(id => closed.has(id) && !saved.some(row => row.acpSessionId === id)) ? true : undefined;
    }, "summary process and checkpoint cleanup");

    // Grow a new warm transcript, then allow the pool to retire its process without deleting the checkpoint.
    for (let i = 5; i < 10; i++) await largeTurn(i);
    const grown = await trace();
    const grownId = grown.findLast(row => row.kind === "prompt" && row.label === "CONTINUITY_WARM_9")?.id;
    assert.ok(grownId);
    const beforeRecovery = await rejectResumeAfterIdle(grownId);
    await prompt("CONTINUITY_RECOVER_ME");

    const recovery = (await trace()).slice(beforeRecovery);
    assert.ok(recovery.some(row => row.kind === "resume-rejected" && row.id === grownId));
    const overflow = recovery.findIndex(row => row.kind === "adapter-error" && row.sessionId === main && row.requiresCompaction === true);
    const summary = recovery.findIndex(row => row.kind === "stream" && row.sessionId?.startsWith(`${main}:compact:`));
    assert.ok(overflow >= 0 && summary > overflow, "cold overflow must precede the isolated recovery summary");
    const attempts = recovery.filter(row => row.kind === "stream" && row.sessionId === main);
    assert.equal(attempts.length, 2, "only the cold attempt and its compacted retry may dispatch through MAIN");
    const ready = recovery.slice(0, overflow).find(row => row.kind === "new")?.id;
    assert.ok(ready);
    const mainPrompts = recovery.filter(row => row.kind === "prompt" && row.id === ready);
    assert.deepEqual(mainPrompts.map(row => [row.label, row.hiddenSeed]), [["CONTINUITY_RECOVER_ME", false]],
      "the ready binding must receive exactly one current request, with no hidden seeds before or after the retry");
    const completed = recovery.findLast(row => row.kind === "done-usage" && row.sessionId === main);
    assert.equal(completed?.usage?.contextTokensSource, "server");
  } catch (error) {
    const recent = (await trace()).filter(row => row.kind !== "mcp-tools").slice(-35);
    throw new Error(`${String(error)}\n${JSON.stringify(recent)}\n${stderr}`, { cause: error });
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 1_000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
}
