import assert from "node:assert/strict";
import { test } from "node:test";
import { answer, cancel, chat, fixture, user } from "./fixtures/fork-runtime.ts";

test("a server cancellation writes one terminal row; unchanged retry preserves the same clean step", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, cancel, cancel, answer] });
  const history = await f.begin();
  const completed = await f.checkpoint();
  assert.deepEqual(completed.ompForkEvidence, { kind: "completed", messageId: "step-12" });
  const saved = t.mock.method(f.store, "save");
  await f.cancelled(history);
  const row = await f.checkpoint();
  assert.equal(row.ompForkEvidence?.kind, "cancelled-base");
  assert.equal(row.ompForkEvidence.base.messageCount, completed.messageCount);
  assert.equal(row.ompForkEvidence.base.historyFingerprint, completed.historyFingerprint);
  await f.cancelled(history);
  assert.deepEqual((await f.checkpoint()).ompForkEvidence, row.ompForkEvidence);
  assert.deepEqual(saved.mock.calls.map(({ arguments: [record] }) => record.ompInFlight), [true, false, true, false]);
  assert.equal(f.methods("fork").length, 0);
  assert.equal((await f.turn([...history, user("new")])).stopReason, "stop");
  assert.equal(f.methods("fork").length, 1);
});

for (const when of ["idle", "complete", "cancel", "confirm", "rewrite failure"]) {
  test(`compaction during ${when} cannot leave a restartable stale step`, async t => {
    const f = await fixture(t);
    const confirmed: string[] = [];
    const runtime = f.start({ onPrompt: [answer, cancel] }, peer => {
      peer.confirmReplacement = async (_, id) => {
        confirmed.push(id);
        if (when === "confirm") compact(id);
      };
    });
    const save = f.store.save.bind(f.store);
    if (when === "rewrite failure") f.store.clearForkEvidenceIfMatches = async () => { throw new Error("cannot save invalidated step"); };
    let compacted = false;
    const compact = (id: string) => { compacted = true; f.compact(id); };
    f.store.save = async row => {
      const result = await save(row);
      if (row.ompForkEvidence && !compacted && (when === "complete" || when === "rewrite failure" ||
        (when === "cancel" && row.ompCancelledCheckpoint))) compact(row.acpSessionId);
      return result;
    };
    const history = await f.begin();
    if (when === "cancel") await f.cancelled(history);
    if (when === "idle") compact((await f.checkpoint()).acpSessionId);
    await runtime.close();
    assert.equal(compacted, true);
    if (when === "rewrite failure") {
      assert.deepEqual(confirmed, []);
      assert.equal(await f.store.get(chat), undefined);
    } else {
      const row = await f.checkpoint();
      assert.equal(row.ompForkEvidence, undefined);
      assert.equal(row.ompCancelledCheckpoint, when === "cancel");
    }
  });
}

test("child end_turn eviction blocks confirmation but still rejects a duplicate queued behind the save", async t => {
  const f = await fixture(t);
  f.start({ onPrompt: [answer, cancel, answer] });
  const history = await f.begin();
  await f.cancelled(history);
  const parent = await f.checkpoint();
  const confirm = t.mock.method(f.peers[0], "confirmReplacement");
  const save = f.store.save.bind(f.store);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.store.save = async row => {
    if (row.acpSessionId === parent.acpSessionId || row.ompInFlight || row.ompForkUnconfirmed) return save(row);
    entered.resolve();
    await release.promise;
    await f.store.remove(chat);
    return false;
  };
  const edit = [...history, user("changed")];
  const first = f.turn(edit);
  await entered.promise;
  const duplicate = f.turn(edit);
  release.resolve();
  assert.equal((await first).stopReason, "stop");
  assert.match((await duplicate).errorMessage ?? "", /already processed/);
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(await f.store.get(chat), undefined);
  assert.equal(f.methods("prompt").length, 3);
});

test("unconfirmed replacements survive cancellation, compaction and max-turn boundaries without a usable message ID", async t => {
  const f = await fixture(t);
  const runtime = f.start({ onPrompt: [answer, cancel, cancel] });
  const history = await f.begin();
  await f.cancelled(history);
  const confirm = t.mock.method(f.peers[0], "confirmReplacement");
  const messages = [...history, user("changed")];
  assert.equal((await f.turn(messages)).stopReason, "aborted");
  const child = await f.checkpoint();
  assert.equal(child.ompForkUnconfirmed, true);
  f.compact(child.acpSessionId);
  await runtime.close();
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal((await f.checkpoint()).ompForkEvidence, undefined);
  const confirmations: string[] = [];
  const limit = process.env.OMP_ACP_MAX_CONTINUATIONS;
  process.env.OMP_ACP_MAX_CONTINUATIONS = "0";
  t.after(() => {
    if (limit === undefined) delete process.env.OMP_ACP_MAX_CONTINUATIONS;
    else process.env.OMP_ACP_MAX_CONTINUATIONS = limit;
  });
  f.start({ onPrompt: [{ text: "partial", stopReason: "max_turn_requests" }, answer] }, peer => {
    peer.confirmReplacement = async (_, id) => { confirmations.push(id); };
  });
  const partial = await f.turn(messages);
  assert.equal(partial.stopReason, "length");
  assert.deepEqual(confirmations, []);
  assert.equal((await f.checkpoint()).ompForkUnconfirmed, true);
  assert.equal((await f.turn([...messages, partial, user("next")])).stopReason, "stop");
  assert.deepEqual(confirmations, [child.acpSessionId]);
  assert.equal((await f.checkpoint()).ompForkUnconfirmed, undefined);
});
