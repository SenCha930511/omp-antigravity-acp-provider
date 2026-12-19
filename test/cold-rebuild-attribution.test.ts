import assert from "node:assert/strict";
import { test } from "node:test";
import { answer, cancel, fixture, longAnswer, user } from "./fixtures/fork-runtime.ts";

for (const reason of ["unsupported", "rpc-failed", "prefix-mismatch", "assistant-mismatch", "suffix-mismatch", "mode-failed",
  "no-checkpoint", "had-output", "policy-incompatible", "compaction-pending"]) {
  test(`long cold replay reports ${reason} without disclosing the transcript`, async t => {
    const f = await fixture(t);
    f.start({ version: reason === "unsupported" ? "1.5.30" : "1.5.31", resume: reason !== "policy-incompatible",
      onPrompt: [{ ...longAnswer, messageId: reason === "no-checkpoint" ? undefined : answer.messageId },
        reason === "had-output" ? { ...cancel, text: "partial" } : cancel],
      onFork: [reason === "mode-failed" ? "unsupported-mode" : "reject"] });
    const history = await f.begin();
    await f.cancelled(history);
    const saved = await f.checkpoint();
    if (reason === "compaction-pending") f.compact(saved.acpSessionId);
    if (reason === "prefix-mismatch") history[0] = user("MIDDLE_EDIT_PRIVATE");
    if (reason === "assistant-mismatch") history[1] = user("not the expected assistant");
    const messages = [...history, user("EDIT_PRIVATE")];
    if (reason === "suffix-mismatch") messages.push(user("extra"));
    const result = await f.turn(messages, { policy: reason === "policy-incompatible" ? "new" : undefined });
    assert.equal(f.methods("fork").length, ["mode-failed", "rpc-failed"].includes(reason) ? 1 : 0);
    assert.equal(f.methods("new").length, 2);
    const events = f.diagnostics.status().rebuilds.recent;
    assert.equal(events.length, 1);
    assert.equal(events[0].forkFallback, reason);
    if (reason !== "assistant-mismatch") {
      assert.equal(result.stopReason, "error");
      assert.equal(Reflect.get(result, "errorRequiresCompaction"), true);
      assert.ok(result.errorMessage?.includes(`reason: ${events[0].reason}; warm fork unavailable: ${reason}`), result.errorMessage);
    }
    const diagnostic = JSON.stringify([events, result.errorMessage]);
    assert.doesNotMatch(diagnostic, /PRIVATE|真实回答|step-12/);
    assert.ok(!diagnostic.includes(saved.acpSessionId) && !diagnostic.includes(saved.historyFingerprint));
  });
}

test("an edit invalidating a cancelling legacy turn keeps the original cause through cold startup", async t => {
  const old = process.env.OMP_ACP_STEER_MODE;
  process.env.OMP_ACP_STEER_MODE = "steer";
  t.after(() => { if (old === undefined) delete process.env.OMP_ACP_STEER_MODE; else process.env.OMP_ACP_STEER_MODE = old; });
  const f = await fixture(t);
  f.start({ onPrompt: [{ ...longAnswer, messageId: undefined }, { hold: true }] });
  const history = await f.begin();
  const controller = new AbortController();
  const cancelled = f.turn([...history, user("obsolete")], { signal: controller.signal });
  await f.held;
  controller.abort("Esc");
  const result = await f.turn([...history, user("changed")]);
  await cancelled;
  assert.match(result.errorMessage ?? "", /reason: prefix-mismatch; warm fork unavailable: no-checkpoint/);
  assert.equal(f.diagnostics.status().rebuilds.recent.at(-1)?.forkFallback, "no-checkpoint");
});

test("a shared runtime with cleanup but no upstream PID must not send a fork", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, cancel] });
  const history = await f.begin();
  await f.cancelled(history);
  const peer = f.peers[0];
  Object.defineProperty(peer.process, "shared", { value: true });
  peer.hasCleanupRegistry = () => true;
  assert.equal((await f.turn([...history, user("edited")])).stopReason, "stop");
  assert.equal(f.methods("fork").length, 0);
  assert.equal(f.diagnostics.status().rebuilds.recent.at(-1)?.forkFallback, "unsupported");
});

test("a rejected second fork rebuilds once without prompting or confirming the cancelled child", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [longAnswer, cancel, cancel], onFork: ["ok", "reject"] });
  const prefix = await f.begin();
  const confirm = t.mock.method(f.peers[0], "confirmReplacement");
  await f.cancelled(prefix);
  assert.equal((await f.turn([...prefix, user("second")])).stopReason, "aborted");
  const child = await f.checkpoint();
  const response = await f.turn([...prefix, user("third")]);
  assert.match(response.errorMessage ?? "", /warm fork unavailable: rpc-failed/);
  assert.equal(f.methods("fork").at(-1)?.sessionId, child.acpSessionId);
  assert.equal(f.methods("new").length, 2);
  assert.equal(f.methods("prompt").length, 3);
  assert.equal(confirm.mock.callCount(), 0);
});

test("an undelivered relay result takes priority over a cancelled step", async t => {
  const f = await fixture(t);
  const runtime = f.start({ onPrompt: [answer, cancel] });
  const history = await f.begin();
  await f.cancelled(history);
  const [binding] = Reflect.get(runtime, "resolvedBindings");
  binding.delivery.adopt([{ callId: "pending", toolName: "read", result: { content: [{ type: "text", text: "PRIVATE" }] } }]);
  await f.turn([...history, user("changed")]);
  assert.equal(f.methods("fork").length, 0);
  assert.equal(f.diagnostics.status().rebuilds.recent.at(-1)?.forkFallback, "open-delivery");
});

for (const reason of ["in-flight-checkpoint", "checkpoint-version-mismatch", "cwd-changed", "restore-failed"]) {
  test(`cold overflow explains ${reason} without a warm rebuild event`, async t => {
    const f = await fixture(t);
    const first = f.start({ onPrompt: [longAnswer] });
    const history = await f.begin();
    await first.close();
    const row = await f.checkpoint();
    await f.store.save({ ...row, ompForkEvidence: undefined,
      ompInFlight: reason === "in-flight-checkpoint", ompCheckpointVersion: reason === "checkpoint-version-mismatch" ? 1 : 2,
      cwd: reason === "cwd-changed" ? "/different" : row.cwd });
    f.start({ onResume: ["method-not-found"] });
    const result = await f.turn([...history, user("current")]);
    assert.ok(result.errorMessage?.includes(`(reason: ${reason})`), result.errorMessage);
    assert.deepEqual(f.diagnostics.status().rebuilds.recent, []);
  });
}

test("a cold start explains overflow without inventing a warm rebuild", async t => {
  const f = await fixture(t);
  f.start();
  const result = await f.turn([user("长历史".repeat(160_000)), user("current")]);
  assert.match(result.errorMessage ?? "", /reason: no-saved-session\)/);
  assert.deepEqual(f.diagnostics.status().rebuilds.recent, []);
});
