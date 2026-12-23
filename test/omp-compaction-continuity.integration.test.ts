import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { openOmp } from "./fixtures/omp-session-rpc.ts";
import { exerciseRewind } from "./fixtures/omp-rewind.ts";

const source = process.env.OMP_ACP_TEST_OMP_SOURCE;

const options = {
  skip: source ? false : "Set OMP_ACP_TEST_OMP_SOURCE to the patched OMP checkout",
  timeout: 30_000,
};

test("OMP uses ACP occupancy, isolates soft summaries, then compacts and retries a cold rebuild", options,
  t => exerciseContinuity(t, "recover"));
test("OMP stops a still-oversized cold ACP rebuild after two compaction retries without sending any prompts", options,
  t => exerciseContinuity(t, "cap"));
test("OMP times a completed thought without replaying history on append, restart or fork", options,
  () => exerciseRewind(source, "timed"));
for (const mode of ["tools", "tools-debug"] as const) {
  test(`OMP forks at the final answer after six tools without history replay (${mode})`, options,
    () => exerciseRewind(source, mode));
}
test("OMP navigates completed and interrupted turns, retries and returns to both branches without redelivering tools", options,
  () => exerciseRewind(source, "tree"));
test("OMP preserves over six cold seed steps of Chinese history across rewind, idle eviction and restart", options,
  () => exerciseRewind(source, "long"));

async function exerciseContinuity(t: TestContext, scenario: "recover" | "cap") {
  assert.ok(source);
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-continuity-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agent = path.join(home, "agent");
  const state = path.join(agent, "antigravity-acp-provider");
  await fs.mkdir(state, { recursive: true });
  await fs.mkdir(path.join(home, "work"));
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

  const rpc = openOmp(home, state, source, {
    OMP_ACP_SESSION_TEST_BILLING_USAGE: "1", OMP_ACP_MAX_COLD_SEED_STEPS: "0",
    ...(scenario === "cap" ? { OMP_ACP_SESSION_TEST_RECOVERY_CAP: "1" } : {}),
  });
  const { until, command, prompt, promptResult, trace } = rpc;
  async function rejectResumeAfterIdle(id: string) {
    const pid = (await trace()).findLast(row => row.kind === "prompt" && row.id === id)?.pid;
    assert.ok(pid);
    await until(async () => (await trace()).find(row => row.kind === "peer-exit" && row.pid === pid), "clean idle eviction");
    await fs.writeFile(path.join(state, "reject-resume"), id);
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
      assert.deepEqual(recovery.flatMap<boolean | string | undefined>(row => {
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
    assert.ok(!manual.some(row => row.kind === "peer-exit" && row.pid === warmPrompts[0].pid), "summary cleanup must leave the main runtime alone");
    await until(async () => {
      const closed = new Set((await trace()).filter(row => row.kind === "peer-exit").map(row => row.pid));
      const saved: Array<{ acpSessionId: string }> = JSON.parse(await fs.readFile(path.join(state, "sessions.json"), "utf8"));
      return manualPrompts.every(prompt => closed.has(prompt.pid) && !saved.some(row => row.acpSessionId === prompt.id)) ? true : undefined;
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
    throw new Error(`${String(error)}\n${JSON.stringify(recent)}\n${rpc.stderr()}`, { cause: error });
  } finally {
    await rpc.close();
  }
}
