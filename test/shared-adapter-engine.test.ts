import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { sharedHostFixture } from "./fixtures/shared-host.ts";

for (const shared of [false, true]) {
  test(shared ? "a shared parent survives repeated child bind, park and wake with incremental prompts"
    : "negative control: a standalone rebind closes the old ACP session and replays the parent history", async t => {
    const f = await sharedHostFixture(t);
    const parent = await f.attach("parent", { shared });
    await parent.event("session_start");
    await parent.turn("PARENT_FIRST");
    await parent.event("agent_end");
    const first = f.connections.find(c => c.prompts.some(p => p.includes("PARENT_FIRST")))!;
    const child = await f.attach("child", { shared }, f.state + path.sep + ".");
    await child.event("session_start");
    await child.turn("CHILD_FIRST");
    await child.event("agent_end");
    const sub = f.connections.find(c => c.prompts.some(p => p.includes("CHILD_FIRST")))!;
    assert.notEqual(first.sessionId, sub.sessionId);
    await parent.turn("PARENT_SECOND");
    const next = f.connections.find(c => c.prompts.some(p => p.includes("PARENT_SECOND")))!;
    // Read counters from the Diagnostics passed to the actual inference connection.
    const diagnostics = next.options.ompDiagnostics!;
    assert.equal(diagnostics.status().enabled, true);
    if (!shared) {
      assert.equal(first.closed, true);
      assert.notEqual(next.sessionId, first.sessionId);
      assert.match(next.prompts.join("\n"), /PARENT_FIRST/);
      assert.equal(diagnostics.status().stages["lifecycle.close.owner-replaced"]?.count, 1);
      return;
    }
    assert.equal(next, first);
    assert.equal(first.newSessions, 1);
    assert.doesNotMatch(first.prompts.at(-1)!, /PARENT_FIRST|CHILD_FIRST/);
    await child.event("session_shutdown");
    assert.equal(sub.closed, true);
    assert.equal(first.closed, false);
    const wake = await f.attach("child");
    await wake.event("session_start");
    await wake.turn("CHILD_AWAKE");
    const awake = f.connections.find(c => c.prompts.some(p => p.includes("CHILD_AWAKE")))!;
    assert.notEqual(awake.sessionId, first.sessionId);
    await wake.event("session_shutdown");
    assert.equal(awake.closed, true);
    await parent.turn("PARENT_AFTER_WAKE");
    assert.equal(first.closed, false);
    assert.match(first.prompts.at(-1)!, /PARENT_AFTER_WAKE/);
    assert.doesNotMatch(first.prompts.at(-1)!, /PARENT_FIRST|PARENT_SECOND|CHILD_/);
    const { stages } = diagnostics.status();
    assert.equal(stages["lifecycle.close.session-shutdown"]?.count, 2);
    assert.equal(stages["lifecycle.close.owner-replaced"], undefined);
    assert.equal(stages["lifecycle.close.idle-evict"], undefined);
  });
}

test("an independent generation waits for the old ACP connection to close before replay", async t => {
  const f = await sharedHostFixture(t);
  const parent = await f.attach("reloaded");
  await parent.turn("BEFORE_RELOAD");
  const first = f.connections.find(c => c.prompts.length)!;
  const closing = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  first.onClose = () => { closing.resolve(); return proceed.promise; };
  await f.attach("new-generation", { shared: false });
  const turn = parent.turn("AFTER_RELOAD");
  try {
    await Promise.race([closing.promise, turn.then(() => assert.fail("replacement skipped predecessor"))]);
    assert.equal(f.connections.some(c => c.prompts.some(p => p.includes("AFTER_RELOAD"))), false);
  } finally { proceed.resolve(); }
  await turn;
  const next = f.connections.find(c => c.prompts.some(p => p.includes("AFTER_RELOAD")))!;
  assert.equal(first.closed, true);
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(next.options.ompDiagnostics!.status().stages["lifecycle.close.owner-replaced"]?.count, 1);
});
