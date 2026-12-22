import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { test } from "node:test";
import { answer, cancel, chat, fixture, longAnswer, user } from "./fixtures/fork-runtime.ts";

const second = { text: "answer A", messageId: "step-26" };
const third = { text: "answer B", messageId: "step-41" };

for (const restart of [false, true]) test(`A → B → A → B uses two real ACP IDs, without replaying the common prefix (restart=${restart})`, async t => {
  const f = await fixture(t);
  const first = f.start({ onPrompt: [longAnswer, second, third, answer, answer] });
  const root = await f.begin();
  const a = await f.begin({}, [...root, user("request A")]);
  const idA = (await f.checkpoint()).acpSessionId;
  const b = await f.begin({}, [...root, user("request B")]);
  const idB = (await f.checkpoint()).acpSessionId;
  assert.notEqual(idA, idB);
  if (restart) {
    await first.close();
    f.start({ onPrompt: [answer, answer] });
  }
  await f.begin({}, [...a, user("continue A")]);
  await f.begin({}, [...b, user("continue B")]);
  assert.deepEqual(f.methods("prompt").map(p => p.sessionId), [idA, idA, idB, idA, idB]);
  assert.deepEqual(f.methods("resume").map(p => p.sessionId), [idA, idA, idB]);
  assert.deepEqual(f.methods("fork").map(p => p._meta.jetbrains.air.fork.messageId), ["step-12"]);
  assert.deepEqual((await f.store.listMappings()).map(m => m.acpSessionId).sort(), [idA, idB].sort());
  for (const frame of f.methods("prompt").slice(1)) {
    assert.doesNotMatch(JSON.stringify(frame.prompt), /真实回答|ORIGINAL_PRIVATE|answer A|answer B|ompAcpBoundaryId/);
  }
  assert.deepEqual(f.diagnostics.status().recoveries.recent.map(r => r.route), ["cold", "continue", "fork", "resume", "resume"]);
});

for (const interrupted of [{ ...cancel, thought: "private thought" }, { ...cancel, text: "partial answer" }]) {
  test(`cancel after ${"thought" in interrupted ? "thinking" : "visible output"} keeps earlier anchors across restart`, async t => {
    const f = await fixture(t);
    const first = f.start({ version: "1.5.30", onPrompt: [longAnswer, interrupted] });
    const root = await f.begin();
    await f.cancelled(root);
    await first.close();
    f.start({ version: "1.6.1", onPrompt: [third] });
    await f.begin({}, [...root, user("changed")]);
    assert.equal(f.methods("new").length, 1);
    assert.equal(f.methods("fork").length, 1);
    assert.equal(f.methods("fork")[0]._meta.jetbrains.air.fork.messageId, "step-12");
    assert.doesNotMatch(JSON.stringify(f.methods("prompt").at(-1)), /CANCELLED_PRIVATE|partial answer|真实回答|private thought/);
  });
}

test("a rejected cut tries an earlier step once and sends only the completed suffix", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [longAnswer, second, third, answer], onFork: ["reject"] });
  const root = await f.begin();
  const middle = await f.begin({}, [...root, user("retain middle")]);
  await f.begin({}, [...middle, user("revoked tail")]);
  await f.begin({}, [...middle, user("only new request")]);
  assert.deepEqual(f.methods("fork").map(p => p._meta.jetbrains.air.fork.messageId), ["step-26", "step-12"]);
  const payload = JSON.stringify(f.methods("prompt").at(-1)?.prompt);
  assert.match(payload, /retain middle/);
  assert.match(payload, /answer A/);
  assert.doesNotMatch(payload, /revoked tail|真实回答|answer B/);
  assert.equal(payload.split("only new request").length, 2);
  assert.equal(f.diagnostics.status().recoveries.recent.at(-1)?.replayedMessages, 2);
});

test("unknown history after an anchor cannot consume a rewind, dispatch, or replace the checkpoint", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, second, third] });
  const root = await f.begin();
  await f.begin({}, [...root, user("withdrawn")]);
  const saved = await f.checkpoint();
  let grants = 0;
  const navigation = { epoch: 1, isCurrent: () => true, identity: () => "unknown" as const,
    claimRewind: () => ++grants === 1 };
  const bad: any = { ...root.at(-1), content: [{ type: "text", text: "unchanged" }, { type: "future", text: "SECRET" }] };
  const next = user("changed");
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await f.turn([...root, user("intermediate"), bad, next], { navigation });
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage!, /message 4, block 2/i, "the separate system prompt is not a history entry");
    assert.doesNotMatch(result.errorMessage!, /SECRET/);
    assert.deepEqual(await f.checkpoint(), saved);
  }
  assert.equal(grants, 0);
  assert.equal(f.methods("new").length, 1);
  assert.equal(f.methods("prompt").length, 2);
  assert.equal(f.methods("fork").length, 0);
  await f.begin({ navigation }, [...root, next]);
  assert.deepEqual(f.methods("fork").map(p => p._meta.jetbrains.air.fork.messageId), ["step-12"]);
});

test("uncertain fork outcome stops without a second fork, new session, or prompt", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, second], onFork: ["uncertain"] });
  const root = await f.begin();
  await f.begin({}, [...root, user("old")]);
  const before = await f.checkpoint();
  const result = await f.turn([...root, user("edited")]);
  assert.equal(result.stopReason, "error");
  assert.equal(f.methods("fork").length, 1);
  assert.equal(f.methods("new").length, 1);
  assert.equal(f.methods("prompt").length, 2);
  assert.deepEqual(await f.checkpoint(), before);
});

test("same-text menu Retry consumes one navigation grant, not the failed-request resend path", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, second, third] });
  const root = await f.begin();
  const request = [...root, user("again")];
  await f.begin({}, request);
  let granted = true;
  const navigation = { epoch: 1, identity: () => "unknown" as const, isCurrent: () => true,
    claimRewind() { const result = granted; granted = false; return result; } };
  const results = await Promise.all([f.turn(request, { navigation }), f.turn(request, { navigation })]);
  assert.deepEqual(results.map(r => r.stopReason).sort(), ["error", "stop"]);
  assert.equal(f.methods("fork").length, 1);
  assert.equal(f.methods("prompt").length, 3);
  assert.deepEqual(f.methods("prompt")[2].prompt?.at(-1), { type: "text", text: "again" });
});

test("a stale navigation epoch cannot publish or dispatch the prepared child", async t => {
  const f = await fixture(t);
  let current = true;
  f.start({ onPrompt: [answer, second] }, peer => {
    const fork = peer.forkSession.bind(peer);
    peer.forkSession = async (...args) => { const child = await fork(...args); current = false; return child; };
  });
  const root = await f.begin();
  await f.begin({}, [...root, user("old")]);
  const before = await f.store.readDirectory(chat);
  const result = await f.turn([...root, user("stale")], { navigation: {
    epoch: 1, identity: () => "unknown", isCurrent: () => current, claimRewind: () => true,
  } });
  assert.notEqual(result.stopReason, "stop");
  assert.equal(f.methods("prompt").length, 2);
  assert.deepEqual(await f.store.readDirectory(chat), before);
});

test("zero-output cancellation forks at the same saved answer after restart", async t => {
  const f = await fixture(t);
  const first = f.start({ onPrompt: [longAnswer, cancel] });
  const root = await f.begin();
  await f.cancelled(root);
  const parent = await f.checkpoint();
  await first.close();
  f.start({ onPrompt: [third] });
  await f.begin({}, [...root, user("edit after restart")]);
  const child = await f.checkpoint();
  assert.notEqual(child.acpSessionId, parent.acpSessionId);
  assert.deepEqual(f.methods("fork").map(frame => frame.sessionId), [parent.acpSessionId]);
  assert.equal(f.methods("prompt").length, 3);
  assert.equal(f.methods("prompt").at(-1)?.sessionId, child.acpSessionId);
  assert.doesNotMatch(JSON.stringify(f.methods("prompt").at(-1)), /真实回答|CANCELLED_PRIVATE/);
});

for (const failure of ["missing", "uncertain"]) test(`restart: ${failure} resume of a parked head with a usable sibling`, async t => {
  const f = await fixture(t);
  const first = f.start({ onPrompt: [longAnswer, second, third] });
  const root = await f.begin();
  const a = await f.begin({}, [...root, user("middle of A")]);
  const idA = (await f.checkpoint()).acpSessionId;
  await f.begin({}, [...root, user("discard B")]);
  const idB = (await f.checkpoint()).acpSessionId;
  await first.close();
  f.start({ onResume: [failure], onPrompt: [answer] });
  const response = await f.turn([...a, user("return to A")]);
  assert.equal(f.methods("new").length, 1);
  if (failure === "uncertain") {
    assert.equal(response.stopReason, "error");
    assert.equal(f.methods("prompt").length, 3);
    assert.deepEqual(f.methods("resume").map(p => p.sessionId), [idA, idA]);
  } else {
    assert.equal(response.stopReason, "stop", response.errorMessage);
    assert.deepEqual(f.methods("resume").map(p => p.sessionId), [idA, idA, idB]);
    assert.deepEqual(f.methods("fork").map(p => p.sessionId), [idA, idB]);
    assert.equal(f.methods("prompt").length, 4);
    const sent = JSON.stringify(f.methods("prompt").at(-1)?.prompt);
    assert.match(sent, /middle of A/);
    assert.doesNotMatch(sent, /真实回答|discard B/);
  }
});

for (const policy of [undefined, "new policy"])
test(`a conflicting same-text answer marker restores the original branch (policy=${policy})`, async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, answer, second] });
  const a = await f.begin();
  const idA = (await f.checkpoint()).acpSessionId;
  const navigation = { epoch: 2, isCurrent: () => true, identity: () => "unknown" as const, claimRewind: () => true };
  await f.begin({ navigation });
  const idB = (await f.checkpoint()).acpSessionId;
  assert.notEqual(idA, idB);
  await f.begin({ policy }, [...a, user("continue original")]);
  const target = f.methods("prompt").at(-1)?.sessionId;
  assert.notEqual(target, idB);
  assert.equal(target, idA);
  assert.equal(f.methods("fork").length, 0);
});

test("a policy change cannot turn a partial history match into a direct append", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, third] });
  const root = await f.begin();
  const original = root.at(-1);
  assert.ok(original?.role === "assistant");
  const extra = { ...original, content: [{ type: "text" as const, text: "independent answer" }] };
  await f.begin({ policy: "changed" }, [...root, user("intermediate"), extra, user("follow up")]);
  assert.equal(f.methods("fork").length, 1);
  assert.notEqual(f.methods("prompt")[0].sessionId, f.methods("prompt")[1].sessionId);
  assert.match(JSON.stringify(f.methods("prompt")[1].prompt), /independent answer/);
});

for (const stage of ["model selection", "failed attachment"])
test(`compaction during ${stage} invalidates only that source before publication`, async t => {
  const f = await fixture(t);
  const first = f.start({ onPrompt: [answer, second, third] });
  const root = await f.begin();
  const a = await f.begin({}, [...root, user("A")]);
  const idA = (await f.checkpoint()).acpSessionId;
  const b = await f.begin({}, [...root, user("B")]);
  const before = await f.checkpoint();
  await first.close();
  const recovering = f.start({ onResume: [stage === "failed attachment" ? "compact-then-fail" : "model-drift"], onPrompt: [answer] }, peer => {
    const set = peer.setModel.bind(peer);
    peer.setModel = async (...args) => {
      if (args[0] === idA) f.compact(idA);
      return set(...args);
    };
  });
  const result = await f.turn([...a, user("return A")]);
  assert.equal(result.stopReason, "error");
  if (stage === "model selection") assert.match(result.errorMessage ?? "", /history changed/i);
  assert.equal(f.methods("prompt").length, 3);
  assert.equal(f.methods("new").length, 1);
  const after = await f.checkpoint();
  assert.equal(after.acpSessionId, before.acpSessionId);
  assert.deepEqual(after.ompDirectory?.active, before.ompDirectory?.active);
  assert.deepEqual(after.ompDirectory?.parked.find(branch => branch.acpSessionId === idA)?.history.anchors, []);
  await recovering.close();
  f.start({ onPrompt: [answer] });
  await f.begin({}, [...b, user("healthy B")]);
  assert.equal(f.methods("prompt").at(-1)?.sessionId, before.acpSessionId);
});

test("a strict prefix cannot bypass tool-batch checks when replaying completed turns", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, second] });
  const root = await f.begin();
  const orphan = { role: "toolResult" as const, toolName: "read", toolCallId: "orphan", isError: false, timestamp: 2,
    content: [{ type: "text" as const, text: "RESULT_WITHOUT_CALL" }] };
  const result = await f.turn([...root, user("missing batch"), orphan, root.at(-1)!, user("new request")]);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /tool batch/);
  assert.equal(f.methods("prompt").length, 1);
});

test("a completed compaction on A does not invalidate the restored B dispatch", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, second, third, answer, second] });
  const root = await f.begin();
  const b = await f.begin({}, [...root, user("B")]);
  const idB = (await f.checkpoint()).acpSessionId;
  const a = await f.begin({}, [...root, user("A")]);
  f.compact((await f.checkpoint()).acpSessionId);
  await f.begin({}, [...a, user("after compaction")]);
  await f.begin({}, [...b, user("return to B")]);
  assert.equal(f.methods("prompt").at(-1)?.sessionId, idB);
  assert.equal(f.methods("prompt").length, 5);
});

test("an unsupported fork operation is not repeated for every earlier anchor", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, second, third], onFork: ["unsupported"] });
  const root = await f.begin();
  const middle = await f.begin({}, [...root, user("keep middle")]);
  await f.begin({}, [...middle, user("old")]);
  await f.begin({}, [...middle, user("edited")]);
  assert.equal(f.methods("fork").length, 1);
  assert.equal(f.methods("new").length, 2);
});

test("a saturated protected directory cannot dispatch an untracked new session", async t => {
  const f = await fixture(t);
  const rows = Array.from({ length: 256 }, (_, i) => ({
    piSessionId: `locked-${i}`, acpSessionId: `acp-${i}`, cwd: process.cwd(), acpModelId: "model",
    messageCount: 3, lastActive: Date.now(), historyFingerprint: "a".repeat(64), ompCheckpointVersion: 2, ompInFlight: false,
    ompPendingDeliveries: [{ callId: `call-${i}`, toolName: "read", resultFingerprint: "b".repeat(64) }],
  }));
  const snapshot = JSON.stringify(rows);
  await fs.writeFile(f.store.file, snapshot);
  f.start({ onPrompt: [answer] });
  const result = await f.turn([user("cannot publish")]);
  assert.equal(result.stopReason, "error");
  assert.equal(f.methods("prompt").length, 0);
  assert.equal(await fs.readFile(f.store.file, "utf8"), snapshot);
  await f.store.remove("locked-1");
  await f.begin();
  assert.equal(f.methods("prompt").length, 1);
  assert.equal((await f.checkpoint()).ompInFlight, false);
});

for (const parked of [false, true]) test(`a new connection cannot reuse a managed session ID (parked=${parked})`, async t => {
  const f = await fixture(t);
  const first = f.start({ onPrompt: [answer, second, third] });
  const root = await f.begin();
  await f.begin({}, [...root, user("A")]);
  await f.begin({}, [...root, user("B")]);
  const before = await f.checkpoint();
  await first.close();
  const id = parked ? before.ompDirectory!.parked[0].acpSessionId : before.acpSessionId;
  const discarded: string[] = [];
  f.start({ newId: id, onPrompt: [answer] }, peer => { peer.discardSession = async id => { discarded.push(id); }; });
  const result = await f.turn([user("independent request")]);
  assert.equal(result.stopReason, "error");
  assert.deepEqual(await f.checkpoint(), before);
  assert.equal(f.methods("prompt").length, 3);
  assert.deepEqual(discarded, []);
});

test("editing a completed turn uses the saved anchor even on an older server build", async t => {
  const f = await fixture(t);
  f.start({ version: "1.5.30", onPrompt: [answer, second, third] });
  const root = await f.begin();
  await f.begin({}, [...root, user("old")]);
  await f.begin({}, [...root, user("changed")]);
  assert.deepEqual(f.methods("fork").map(p => p._meta.jetbrains.air.fork.messageId), ["step-12"]);
  assert.equal(f.methods("new").length, 1);
  const prompt = f.methods("prompt").at(-1)?.prompt;
  assert.deepEqual(prompt?.at(-1), { type: "text", text: "changed" });
  assert.doesNotMatch(JSON.stringify(prompt), /ORIGINAL_PRIVATE|真实回答|old|answer A/);
});
