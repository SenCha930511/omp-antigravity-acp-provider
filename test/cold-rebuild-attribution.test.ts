import assert from "node:assert/strict";
import { test } from "node:test";
import { nextDirectory } from "../extension/session-store.ts";
import { answer, cancel, fixture, longAnswer, user } from "./fixtures/fork-runtime.ts";

for (const reason of ["unsupported", "rpc-failed", "prefix-mismatch", "assistant-mismatch", "mode-failed",
  "no-checkpoint", "policy-incompatible", "compaction-pending"]) {
  test(`long cold replay reports ${reason} without disclosing the transcript`, async t => {
    const f = await fixture(t);
    f.start({ resume: reason !== "policy-incompatible",
      onPrompt: [{ ...longAnswer, messageId: reason === "no-checkpoint" ? undefined : answer.messageId }, cancel],
      onFork: [reason === "unsupported" ? "unsupported" : reason === "mode-failed" ? "unsupported-mode" : "reject"] });
    const history = await f.begin();
    await f.cancelled(history);
    const saved = await f.checkpoint();
    if (reason === "compaction-pending") f.compact(saved.acpSessionId);
    if (reason === "prefix-mismatch") history[0] = user("MIDDLE_EDIT_PRIVATE");
    if (reason === "assistant-mismatch") history[1] = user("not the expected assistant");
    const messages = [...history, user("EDIT_PRIVATE")];
    const result = await f.turn(messages, { policy: reason === "policy-incompatible" ? "new" : undefined });
    assert.equal(f.methods("fork").length, ["unsupported", "mode-failed", "rpc-failed"].includes(reason) ? 1 : 0);
    assert.equal(f.methods("new").length, 2);
    const events = f.diagnostics.status().rebuilds.recent;
    assert.equal(events.length, 1);
    const fallback = reason === "assistant-mismatch" ? "prefix-mismatch" : reason;
    assert.equal(events[0].forkFallback, fallback);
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

test("an edit queued during cancellation reports a missing anchor through cold startup", async t => {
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

test("rejected cuts on both branches rebuild once without prompting or confirming the cancelled child", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [longAnswer, cancel, cancel], onFork: ["ok", "reject", "reject"] });
  const prefix = await f.begin();
  const confirm = t.mock.method(f.peers[0], "confirmReplacement");
  await f.cancelled(prefix);
  assert.equal((await f.turn([...prefix, user("second")])).stopReason, "aborted");
  const child = await f.checkpoint();
  const response = await f.turn([...prefix, user("third")]);
  assert.match(response.errorMessage ?? "", /warm fork unavailable: rpc-failed/);
  const forks = f.methods("fork");
  assert.deepEqual(forks.map(frame => frame.sessionId), [forks[0].sessionId, child.acpSessionId, forks[0].sessionId]);
  assert.equal(f.methods("new").length, 2);
  assert.equal(f.methods("prompt").length, 3);
  assert.equal(confirm.mock.callCount(), 0);
});

test("a settled relay result stays with the cancelled branch, not the edit", async t => {
  const f = await fixture(t);
  const runtime = f.start({ onPrompt: [answer, cancel, answer] });
  const history = await f.begin();
  await f.cancelled(history);
  const [binding] = Reflect.get(runtime, "resolvedBindings");
  binding.delivery.adopt([{ callId: "pending", toolName: "read", result: { content: [{ type: "text", text: "PRIVATE" }] } }]);
  const result = await f.turn([...history, user("changed")]);
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(f.methods("fork").length, 1);
  assert.doesNotMatch(JSON.stringify(f.methods("prompt").at(-1)), /PRIVATE|<tool_result/);
  const row = await f.checkpoint();
  assert.equal(row.ompPendingDeliveries, undefined);
  assert.equal(row.ompDirectory?.parked[0].ompPendingDeliveries?.[0].callId, "pending");
});

for (const reason of ["in-flight-checkpoint", "checkpoint-version-mismatch", "cwd-changed", "restore-failed"]) {
  test(`cold overflow explains ${reason} without a warm rebuild event`, async t => {
    const f = await fixture(t);
    const first = f.start({ onPrompt: [longAnswer] });
    const history = await f.begin();
    await first.close();
    const row = await f.checkpoint();
    const next = nextDirectory(row, { ...row,
      ompInFlight: reason === "in-flight-checkpoint", ompCheckpointVersion: reason === "checkpoint-version-mismatch" ? 1 : 2,
      cwd: reason === "cwd-changed" ? "/different" : row.cwd });
    assert.equal(await f.store.commitDirectory(row.piSessionId, row.ompDirectory?.revision, next), "committed");
    f.start({ onResume: ["method-not-found"] });
    const result = await f.turn([...history, user("current")]);
    assert.ok(result.errorMessage?.includes(`(reason: ${reason})`), result.errorMessage);
    assert.deepEqual(f.diagnostics.status().rebuilds.recent, []);
  });
}

test("a rejected fork records only the final cold recovery and its actual replay", async t => {
  const f = await fixture(t);
  // Both records fit individually, but replaying them together needs one hidden seed prompt.
  f.start({ onPrompt: [{ ...answer, repeat: 10_000 }, cancel], onFork: ["reject"] });
  const history = await f.begin({}, [user("问".repeat(40_000))]);
  await f.cancelled(history);
  f.diagnostics.reset();
  const reply = await f.turn([...history, user("EDIT_PRIVATE")]);
  assert.equal(reply.stopReason, "stop", reply.errorMessage);
  assert.equal(f.methods("fork").length, 1);
  assert.equal(f.methods("new").length, 2);
  assert.equal(f.methods("prompt").filter(frame => Reflect.get(frame, "seed")).length, 1);
  const { recoveries, rebuilds, stages } = f.diagnostics.status();
  assert.deepEqual(recoveries.byRoute, { cold: 1 });
  assert.deepEqual(recoveries.byFallback, { "rpc-failed": 1 });
  assert.equal(recoveries.recent[0].replayedMessages, 2);
  assert.equal(recoveries.recent[0].historySeedSteps, 1);
  assert.equal(rebuilds.count, 1);
  assert.equal(stages["session.fork"].count, 1);
});

test("append, rewind and branch return report only the successful routes with no history replay", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, { text: "ANSWER_A_PRIVATE", messageId: "step-23" },
    { text: "ANSWER_B_PRIVATE", messageId: "step-34" }, { text: "continued", messageId: "step-45" }] });
  const prefix = await f.begin();
  const original = [...prefix, user("A_PRIVATE")];
  const a = await f.turn(original);
  assert.equal(a.stopReason, "stop", a.errorMessage);
  const parent = await f.checkpoint();
  const b = await f.turn([...prefix, user("B_PRIVATE")]);
  assert.equal(b.stopReason, "stop", b.errorMessage);
  const child = await f.checkpoint();
  assert.notEqual(child.acpSessionId, parent.acpSessionId);
  const resumed = await f.turn([...original, a, user("continue A")]);
  assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
  assert.equal(f.methods("prompt").at(-1)?.sessionId, parent.acpSessionId);
  const status = f.diagnostics.status();
  assert.deepEqual(status.recoveries.recent.slice(-3).map(event => [event.route, event.replayedMessages, event.historySeedSteps]),
    [["continue", 0, 0], ["fork", 0, 0], ["resume", 0, 0]]);
  assert.equal(status.rebuilds.count, 0);
  for (const stage of ["history.restore", "session.resume", "session.fork", "session.publish"]) {
    assert.ok(status.stages[stage]?.count > 0, stage);
  }
  const report = JSON.stringify(status);
  assert.doesNotMatch(report, /PRIVATE|真实回答|step-\d+/);
  for (const row of [parent, child]) {
    assert.ok(!report.includes(row.acpSessionId) && !report.includes(row.historyFingerprint));
  }
});

test("a cold start explains overflow without inventing a warm rebuild", async t => {
  const f = await fixture(t);
  f.start();
  const result = await f.turn([user("长历史".repeat(160_000)), user("current")]);
  assert.match(result.errorMessage ?? "", /reason: no-saved-session\)/);
  assert.deepEqual(f.diagnostics.status().rebuilds.recent, []);
});
