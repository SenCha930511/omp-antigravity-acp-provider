import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { nextDirectory } from "../extension/session-store.ts";
import { answer, cancel, chat, fixture, longAnswer, model, user } from "./fixtures/fork-runtime.ts";

const other = { ...model, id: "fixture-other" };
const read = { name: "read", description: "fixture read", parameters: Type.Object({ path: Type.String() }) };

test("a restored long conversation forks twice at the same clean step, publishes before close and sends only the edit", async t => {
  const f = await fixture(t);
  const first = f.start({ onPrompt: [longAnswer] });
  const history = await f.begin({ tools: [read] });
  const original = await f.checkpoint();
  await first.close();
  const published: string[] = [];
  const confirmations: string[] = [];
  f.start({ onPrompt: [cancel, cancel, answer], onFork: ["missing-model"] }, peer => {
    const close = peer.closeSupersededSession.bind(peer);
    peer.closeSupersededSession = async id => {
      const child = await f.checkpoint();
      assert.equal(child.ompForkUnconfirmed, true);
      assert.equal(child.messageCount, original.messageCount);
      assert.equal(child.acpModelId, original.acpModelId);
      assert.notEqual(child.acpSessionId, id);
      published.push(child.acpSessionId);
      return close(id);
    };
    peer.confirmReplacement = async (_, id) => { confirmations.push(id); };
  });
  await f.cancelled(history, { tools: [read], selection: other });
  const edit = { policy: "replacement policy", tools: [read, { ...read, name: "search" }], selection: other };
  assert.equal((await f.turn([...history, user("second attempt")], edit)).stopReason, "aborted");
  assert.deepEqual(confirmations, []);
  const second = await f.checkpoint();
  assert.equal(second.ompForkUnconfirmed, true);
  const final = await f.turn([...history, user("third attempt")], edit);
  assert.equal(final.stopReason, "stop", final.errorMessage);
  const third = await f.checkpoint();
  assert.deepEqual(published, [second.acpSessionId, third.acpSessionId]);
  assert.deepEqual(confirmations, [third.acpSessionId]);
  assert.equal(third.ompForkUnconfirmed, undefined);
  assert.equal(f.peers.length, 2);
  assert.ok(f.peers[1].process.alive);
  assert.equal(f.methods("new").length, 1);
  assert.equal(f.methods("resume").length, 2);
  assert.deepEqual(f.methods("fork").map(frame => [frame.sessionId, frame._meta.jetbrains.air.fork.messageId]),
    [[original.acpSessionId, "step-12"], [second.acpSessionId, "step-12"]]);
  assert.match(f.methods("fork")[0]._meta.antigravity.systemPrompt.append, /replacement policy/);
  assert.deepEqual(f.methods("close").map(frame => frame.sessionId), [original.acpSessionId, second.acpSessionId]);
  for (const [i, text] of ["second attempt", "third attempt"].entries()) {
    const frame = f.methods("prompt")[2 + i];
    assert.equal(frame.sessionId, published[i]);
    assert.equal(frame.modelAtPrompt, other.id);
    assert.deepEqual(frame.prompt?.at(-1), { type: "text", text });
    assert.doesNotMatch(JSON.stringify(frame.prompt), /ORIGINAL_PRIVATE|CANCELLED_PRIVATE|真实回答|urn:omp:antigravity-acp:history/);
  }
  assert.equal(f.diagnostics.status().stages["session.fork"].count, 2);
});

for (const mode of ["queue", "steer"]) test(`${mode}: edit submitted during explicit abort waits for terminal cancellation`, async t => {
  const old = process.env.OMP_ACP_STEER_MODE;
  process.env.OMP_ACP_STEER_MODE = mode;
  t.after(() => { if (old === undefined) delete process.env.OMP_ACP_STEER_MODE; else process.env.OMP_ACP_STEER_MODE = old; });
  const f = await fixture(t);
  f.start({ onPrompt: [answer, { hold: true }, answer] });
  const history = await f.begin();
  const controller = new AbortController();
  const oldTurn = f.turn([...history, user("obsolete")], { signal: controller.signal });
  await f.held;
  controller.abort("Esc");
  const edit = await f.turn([...history, user("edited")], { selection: other });
  assert.equal((await oldTurn).stopReason, "aborted");
  assert.equal(edit.stopReason, "stop", edit.errorMessage);
  assert.equal(f.methods("fork").length, 1);
  assert.equal(f.peers.length, 1);
});

for (const valid of [true, false]) test(`chained fork checks tool identity and oldest-image eviction (valid=${valid})`, async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, cancel, cancel, answer] });
  const image = { role: "user" as const, timestamp: 1, content: [{ type: "image" as const, data: "YQ==", mimeType: "image/png" }] };
  const result = { role: "toolResult" as const, toolCallId: "read-1", toolName: "read", isError: false, timestamp: 2,
    content: [{ type: "text" as const, text: "prior result" }] };
  const history = await f.begin({}, [image, result, user("summarize")]);
  await f.cancelled(history);
  assert.equal((await f.turn([...history, user("second")])).stopReason, "aborted");
  const pruned = { ...result, content: [], prunedAt: 4, toolCallId: valid ? result.toolCallId : "changed" };
  const evicted = { ...image, content: [{ type: "text" as const, text: "[image omitted: provider image limit]" }] };
  const retry = await f.turn([evicted, pruned, ...history.slice(2), user("third")]);
  assert.equal(retry.stopReason, "stop", retry.errorMessage);
  assert.equal(f.methods("fork").length, valid ? 2 : 1);
  assert.equal(f.peers.length, valid ? 1 : 2);
});

for (const shortened of [true, false]) test(`MCP cancellation on an empty writer is not zero output (shortened=${shortened})`, async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, { tool: true, ...cancel }] });
  const options = { tools: [read] };
  const history = await f.begin(options);
  const messages = [...history, user("read it")];
  const tool = await f.turn(messages, options);
  assert.equal(tool.stopReason, "toolUse", tool.errorMessage);
  const call = tool.content.find(block => block.type === "toolCall");
  assert.ok(call);
  const boundary = [...messages, tool, { role: "toolResult" as const, toolCallId: call.id, toolName: "read",
    content: [{ type: "text" as const, text: "value" }], isError: false, timestamp: 2 }];
  const response = await f.turn(boundary, options);
  assert.equal(response.stopReason, "aborted");
  const row = await f.checkpoint();
  assert.equal(row.ompCancelledHadOutput, false);
  assert.deepEqual(row.ompDirectory?.active.anchors.map(a => a.messageId), ["step-12"]);
  const edit = await f.turn(shortened ? [...history, user("edited")] : [...boundary.slice(0, -1), user("edited")], options);
  if (shortened) {
    assert.equal(edit.stopReason, "stop", edit.errorMessage);
    assert.deepEqual(f.methods("fork").map(frame => frame._meta.jetbrains.air.fork.messageId), ["step-12"]);
    assert.doesNotMatch(JSON.stringify(f.methods("prompt").at(-1)?.prompt), /read it|value/);
  } else {
    assert.equal(edit.stopReason, "error");
    assert.match(edit.errorMessage ?? "", /tool batch/);
    assert.equal(f.methods("prompt").length, 2);
  }
});

test("completed tool batch followed by abort and follow-up user message replays cleanly", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, { tool: true, ...cancel }, answer] });
  const options = { tools: [read] };
  const history = await f.begin(options);
  const messages = [...history, user("read it")];
  const tool = await f.turn(messages, options);
  assert.equal(tool.stopReason, "toolUse", tool.errorMessage);
  const call = tool.content.find(block => block.type === "toolCall");
  assert.ok(call);
  const boundary = [...messages, tool, { role: "toolResult" as const, toolCallId: call.id, toolName: "read",
    content: [{ type: "text" as const, text: "value" }], isError: false, timestamp: 2 }];
  const aborted = await f.turn(boundary, options);
  assert.equal(aborted.stopReason, "aborted");
  const followUp = await f.turn([...boundary, aborted, user("interrupted-thinking"), user("continue")], options);
  assert.equal(followUp.stopReason, "stop", followUp.errorMessage);
  const lastPrompt = f.methods("prompt").at(-1)?.prompt;
  assert.match(JSON.stringify(lastPrompt), /urn:omp:antigravity-acp:history/);
  assert.equal(lastPrompt?.at(-1)?.text, "continue");
});

for (const failure of ["abort", "before-write", "after-write", "evicted", "unknown", "not-persisted", "disconnect", "model"]) {
  test(`adoption failure (${failure}) never dispatches an edit or overwrites the authoritative mapping`, async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    const runtime = f.start({ onPrompt: [answer, cancel] });
    const history = await f.begin();
    await f.cancelled(history, { selection: other });
    const parent = await f.checkpoint();
    const peer = f.peers[0];
    const fork = peer.forkSession.bind(peer);
    let childId: string | undefined;
    peer.forkSession = async (...args) => {
      const child = await fork(...args);
      childId = child.sessionId;
      if (failure === "abort") controller.abort("Esc");
      return child;
    };
    if (failure === "not-persisted") {
      const persist = Reflect.get(runtime, "persistBinding").bind(runtime);
      Reflect.set(runtime, "persistBinding", (binding: { session: { sessionId: string } }) => binding.session.sessionId === childId
        ? Promise.resolve({ persisted: false, retained: false }) : persist(binding));
    }
    if (failure === "disconnect") peer.closeSupersededSession = async () => { await peer.close(); return false; };
    if (failure === "model") peer.setModel = async () => { throw new Error("model refused"); };
    const save = f.store.save.bind(f.store);
    f.store.save = async row => {
      if (row.acpSessionId !== childId) return save(row);
      if (failure === "before-write") throw new Error("locked");
      if (failure === "unknown") {
        await save(nextDirectory(parent, { ...parent, acpSessionId: "other-owner" }));
        throw new Error("lost ownership");
      }
      if (failure === "evicted") { await f.store.remove(chat); return false; }
      const retained = await save(row);
      if (failure === "after-write") throw new Error("release failed");
      return retained;
    };
    const response = await f.turn([...history, user("edited")], { signal: controller.signal, selection: other });
    assert.ok(childId);
    assert.equal(response.stopReason, failure === "abort" ? "aborted" : "error");
    assert.equal(f.methods("prompt").length, 2);
    const saved = await f.store.get(chat);
    if (failure === "evicted") assert.equal(saved, undefined);
    else if (failure === "unknown") assert.equal(saved?.acpSessionId, "other-owner");
    else if (["after-write", "disconnect", "model"].includes(failure)) {
      assert.equal(saved?.acpSessionId, childId);
      assert.equal(saved?.acpModelId, model.id);
      assert.equal(saved?.ompForkUnconfirmed, true);
      assert.equal(saved?.ompInFlight, false);
      if (failure !== "after-write") {
        await runtime.close();
        f.start({ onPrompt: [answer] });
        assert.equal((await f.turn([...history, user("retry")])).stopReason, "stop");
        assert.equal(f.methods("prompt").at(-1)?.sessionId, childId);
      }
    } else {
      assert.deepEqual(saved, parent);
      assert.equal(f.methods("close").at(-1)?.sessionId, childId);
    }
  });
}

test("default disabled tool routing works on a fork-capable official 2.0.0 server", async t => {
  const f = await fixture(t);
  f.start({ version: "2.0.0", onPrompt: [answer, cancel, answer] });
  const prefix = await f.begin();
  await f.cancelled(prefix);
  const response = await f.turn([...prefix, user("edited")]);
  assert.equal(response.stopReason, "stop", response.errorMessage);
  assert.equal(f.peers.length, 1);
  assert.equal(f.methods("fork").length, 1);
  for (const method of ["new", "resume", "fork"]) {
    assert.deepEqual(f.methods(method)[0]._meta.antigravity.enabledTools, []);
  }
});

for (const failure of ["abort", "compaction", "other-owner"]) test(`undispatched child checkpoint is reconciled on ${failure} during in-flight save`, async t => {
  const f = await fixture(t);
  const runtime = f.start({ onPrompt: [answer, cancel] });
  const prefix = await f.begin();
  await f.cancelled(prefix, { selection: other });
  const controller = new AbortController();
  const save = f.store.save.bind(f.store);
  let child: string | undefined;
  f.store.save = async row => {
    if (!row.ompInFlight || !row.ompForkUnconfirmed) return save(row);
    child = row.acpSessionId;
    if (failure === "compaction") {
      f.compact(child);
      throw new Error("before atomic save");
    }
    const retained = await save(row);
    if (failure === "other-owner") await save(nextDirectory(row, { ...row, acpSessionId: "newer-owner" }));
    controller.abort("Esc");
    return retained;
  };
  const result = await f.turn([...prefix, user("edited")], { selection: other, signal: controller.signal });
  assert.equal(result.stopReason, failure === "compaction" ? "error" : "aborted");
  assert.equal(f.methods("prompt").length, 2);
  await runtime.close();
  const row = await f.checkpoint();
  if (failure === "other-owner") {
    assert.equal(row.acpSessionId, "newer-owner");
    assert.equal(row.ompInFlight, true);
    return;
  }
  assert.equal(row.acpSessionId, child);
  assert.equal(row.ompInFlight, false);
  assert.equal(row.ompForkUnconfirmed, true);
  assert.equal(row.acpModelId, model.id);
  assert.deepEqual(row.ompDirectory?.active.anchors.map(a => a.messageId), failure === "abort" ? ["step-12"] : []);
  f.store.save = save;
  f.start({ onPrompt: [answer] });
  assert.equal((await f.turn([...prefix, user("next")])).stopReason, "stop");
  assert.equal(f.methods("prompt").at(-1)?.sessionId, child);
});

for (const stage of ["prepare", "rollback"]) test(`failed lease release during ${stage} does not strand the candidate`, async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, cancel] });
  const prefix = await f.begin();
  await f.cancelled(prefix);
  const parent = await f.checkpoint();
  const peer = f.peers[0];
  Object.defineProperties(peer.process, { shared: { value: true }, upstreamPid: { value: process.pid } });
  peer.hasCleanupRegistry = () => true;
  const controller = new AbortController();
  peer.protectSupersededSharedSession = async () => { if (stage === "prepare") controller.abort("Esc"); };
  peer.releaseSupersededSharedLease = async id => { if (id === parent.acpSessionId) throw new Error("release lock busy"); };
  const discard = t.mock.method(peer, "discardSession");
  if (stage === "rollback") f.store.save = async () => { throw new Error("publication failed"); };
  const result = await f.turn([...prefix, user("edited")], { signal: controller.signal });
  if (stage === "prepare") assert.equal(result.stopReason, "aborted");
  else assert.match(result.errorMessage ?? "", /publication failed/);
  assert.deepEqual(await f.checkpoint(), parent);
  const closed = f.methods("close");
  assert.equal(closed.length, 1);
  assert.notEqual(closed[0].sessionId, parent.acpSessionId);
  assert.deepEqual(discard.mock.calls.map(call => call.arguments[0]), [closed[0].sessionId]);
});

test("child compaction before fork lease registration finishes prevents publication", { timeout: 10000 }, async t => {
  const f = await fixture(t, true);
  f.start({ onPrompt: [answer, cancel], onFork: ["compact-child"] });
  const prefix = await f.begin();
  await f.cancelled(prefix);
  const cleanup = f.cleanup!;
  const acquire = cleanup.acquire.bind(cleanup);
  let candidate: string | undefined;
  cleanup.acquire = async (id, ...args) => {
    if (!candidate) {
      candidate = id;
      await f.compacted;
    }
    return acquire(id, ...args);
  };
  const result = await f.turn([...prefix, user("edited")]);
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(candidate, await f.compacted);
  assert.notEqual((await f.checkpoint()).acpSessionId, candidate);
  assert.ok(f.methods("close").some(frame => frame.sessionId === candidate));
  assert.ok(f.methods("prompt").every(frame => frame.sessionId !== candidate));
  assert.equal(f.diagnostics.status().rebuilds.recent.at(-1)?.forkFallback, "compaction-pending");
});

for (const failure of ["abort", "compaction", "lock"]) test(`shared upstream protection barrier: ${failure}`, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  f.start({ onPrompt: [answer, cancel] });
  const prefix = await f.begin();
  await f.cancelled(prefix);
  const parent = await f.checkpoint();
  const peer = f.peers[0];
  Object.defineProperties(peer.process, { shared: { value: true }, upstreamPid: { value: process.pid } });
  peer.hasCleanupRegistry = () => true;
  const releases: string[] = [];
  peer.protectSupersededSharedSession = async id => {
    assert.equal(id, parent.acpSessionId);
    if (failure === "lock") throw new Error("lock timeout");
    if (failure === "abort") controller.abort("Esc");
    else f.compact(id);
  };
  peer.releaseSupersededSharedLease = async id => { releases.push(id); };
  const result = await f.turn([...prefix, user("edited")], { signal: controller.signal });
  assert.equal(f.methods("fork").length, 1);
  if (failure === "compaction") {
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(f.diagnostics.status().rebuilds.recent.at(-1)?.forkFallback, "compaction-pending");
    assert.equal(f.peers.length, 2);
  } else {
    assert.equal(result.stopReason, failure === "abort" ? "aborted" : "error");
    assert.equal(f.methods("prompt").length, 2);
    assert.deepEqual(await f.checkpoint(), parent);
  }
  if (failure !== "lock") assert.ok(releases.includes(parent.acpSessionId));
});
