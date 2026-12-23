import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AcpForkSetupError } from "../extension/runtime/acp/connection.ts";
import type { OmpModelPromptEvidence } from "../extension/runtime/runtime.ts";
import { SessionCleanup } from "../extension/session-cleanup.ts";
import { TierConnection } from "../extension/tier-connection.ts";

const agent = path.resolve("test/fixtures/fork-tier-wire-agent.mjs");
const evidence = (): OmpModelPromptEvidence => ({
  messageId: undefined, anchorInvalidated: false, sawMutedOrHiddenActivity: false,
  finalOutput: "none",
});
const request = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: "text" as const, text }] });

function fixture(t: TestContext, options: Partial<ConstructorParameters<typeof TierConnection>[0]> = {}, root?: string) {
  const cwd = fs.realpathSync(root ?? fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-evidence-")));
  const connection = new TierConnection({
    cwd, entryPath: agent, ompAcpDirectory: cwd, ompUsageMode: "off", operationTimeoutMs: 2_000,
    promptIdleTimeoutMs: 2_000, promptWorkIdleTimeoutMs: 2_000, ...options,
  });
  t.after(async () => {
    await connection.close();
    await options.ompCleanup?.stop();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { connection, cwd };
}

for (const [prompt, chunks, expected] of [
  ["held", [["Your previous", "step-10"]], "step-10"],
  ["missing-final", [["real output\n", "step-20"], ["last", undefined]], undefined],
  ["invalid-thought", [["real output\n", "step-20"], ["last", "step-051"]], undefined],
  ["held-invalid", [["real output\n", "step-20"], ["Your previous", "invalid"]], undefined],
  ["held-then-thought", [["Your previous", "step-10"], ["thought", "step-12"]], "step-12"],
  ["formatting-notice", [["real output", "step-20"], ["\n", undefined]], "step-20"],
  ["continue-first-valid", [["Your previous", "step-10"], [" continued", "step-12"]], "step-12"],
  ["continue-first-invalid", [["Your previous", "step-10"], [" continued", "step-012"]], undefined],
] as const) {
  test(`model evidence retains the correct emitted anchor: ${prompt}`, async t => {
    const seen: [string, unknown][] = [];
    const { connection, cwd } = fixture(t, { handlers: { onUpdate: ({ update }) => {
      if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && update.content.type === "text") {
        seen.push([update.content.text, "messageId" in update ? update.messageId : undefined]);
      }
    } } });
    const { sessionId } = await connection.newSession(cwd);
    const captured = evidence();
    const response = await connection.promptWithMinUsageRev(request(sessionId, prompt), undefined, () => 0, captured);
    assert.equal(response.stopReason, "end_turn");
    assert.deepEqual(seen, chunks);
    assert.equal(captured.messageId, expected);
    assert.equal(captured.finalOutput, expected ? "identified" : "unidentified");
  });
}

for (const ompDebugToolUpdates of [false, true]) {
  test(`only a final answer after a settled handoff can anchor a turn (debug=${ompDebugToolUpdates})`, async t => {
    const { connection, cwd } = fixture(t, { ompDebugToolUpdates });
    const { sessionId } = await connection.newSession(cwd);
    for (const kind of ["before-tool", "before-permission", "after-tool", "pending-with-answer", "orphan-with-answer"]) {
      const captured = evidence();
      await connection.promptWithMinUsageRev(request(sessionId, kind), undefined, () => 0, captured);
      const answered = !kind.startsWith("before-");
      assert.equal(captured.messageId, answered ? "step-30" : undefined, kind);
      assert.equal(captured.finalOutput, answered ? "identified" : "none", kind);
      if (answered) assert.equal(captured.sawMutedOrHiddenActivity, kind !== "after-tool", kind);
    }
  });
}

test("a complete held output-limit notice neither sets an anchor nor starts another prompt", async t => {
  const { connection, cwd } = fixture(t);
  const { sessionId } = await connection.newSession(cwd);
  const captured = evidence();
  const response = await connection.promptWithMinUsageRev(request(sessionId, "limit-notice"), undefined, () => 0, captured);
  assert.equal(response.stopReason, "max_tokens");
  assert.deepEqual(captured, evidence());
});

test("model evidence excludes /usage, session/load replay and the hidden seed on the same session", async t => {
  const replay: string[] = [];
  const { connection, cwd } = fixture(t, { ompUsageMode: "auto", env: { ...process.env, FORK_TIER_USAGE: "1" },
    handlers: { onUpdate: ({ update }) => { replay.push(update.sessionUpdate); }, onHiddenToolAttempt: () => replay.push("tool") } });
  const sessionId = randomUUID();
  await connection.loadSession(sessionId, cwd);
  assert.deepEqual(replay, [], "load must not act as business output or tool activity");
  assert.equal(connection.getContextUsageRevision(sessionId), 0, "replay must not grant server-context authority");
  await connection.promptWithoutUsageDeltas(request(sessionId, "seed"));
  const captured = evidence();
  const response = await connection.promptWithMinUsageRev(request(sessionId, "silent"), undefined, () => 0, captured);
  assert.equal(response.usage?.totalTokens, 25, "the fixture's /usage responses were actually consumed");
  assert.deepEqual(captured, evidence());
});

for (const kind of ["muted-text", "muted-thought", "muted-tool", "muted-permission", "hidden-tool", "hidden-tool-update", "permission"] as const) {
  test(`observes ${kind} even when no model content reaches OMP`, async t => {
    const controller = new AbortController();
    const muted = kind.startsWith("muted-");
    const output: string[] = [];
    const { connection, cwd } = fixture(t, { handlers: { onUpdate: ({ update }) => {
      if (update.sessionUpdate === "plan") controller.abort(new Error("User cancelled"));
      else output.push(update.sessionUpdate);
    } } });
    const { sessionId } = await connection.newSession(cwd);
    const captured = evidence();
    const response = await connection.promptWithMinUsageRev(request(sessionId, kind), controller.signal, () => 0, captured);
    assert.equal(response.stopReason, muted ? "cancelled" : "end_turn");
    assert.deepEqual(output, [], "safety evidence need not become visible output");
    assert.deepEqual(captured, { ...evidence(), sawMutedOrHiddenActivity: true, anchorInvalidated: muted });
  });
}

test("a fork inherits billing history without charging it as the child's first prompt", async t => {
  const { connection, cwd } = fixture(t, {
    ompUsageMode: "auto", ompNativeTools: "prefer", env: { ...process.env, FORK_TIER_USAGE: "1", FORK_TIER_REUSE_CHILD: "1" },
  });
  const parent = (await connection.newSession(cwd)).sessionId;
  assert.equal((await connection.prompt(request(parent, "bill-parent"))).usage?.totalTokens, 100);
  const input = { sessionId: parent, cwd, mcpServers: [], messageId: "step-4", includeSystemPrompt: true };
  const child = (await connection.forkSession(input)).sessionId;
  assert.equal((await connection.prompt(request(child, "silent"))).usage?.totalTokens, 25);
  assert.equal(await connection.closeSupersededSession(child), true);
  // A server may reuse a now-unloaded id. Its local usage baseline must not
  // outlive the fork, even when the caller did not retire the first child.
  assert.equal((await connection.forkSession(input)).sessionId, child);
  const response = await connection.prompt(request(child, "silent"));
  assert.deepEqual(response.usage, { inputTokens: 25, outputTokens: 0, thoughtTokens: 0, totalTokens: 25, cachedReadTokens: 0 });
  assert.equal(connection.usageQueryCount, 5, "only forked sessions need a fresh pre-prompt baseline");
});

test("confirmed unload forgets usage and releases only the unloaded session without retiring it", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-unload-")));
  const cleanup = new SessionCleanup(root, root);
  const { connection, cwd } = fixture(t, { ompCleanup: cleanup, env: { ...process.env, FORK_TIER_USAGE: "1" } }, root);
  const { sessionId } = await connection.newSession(cwd);
  const other = await connection.newSession(cwd);
  const file = sessionFile(root, sessionId);
  connection.setOmpContextWindow(sessionId, 8192);
  await connection.prompt(request(sessionId, "held"));
  assert.equal(await connection.closeSupersededSession(sessionId), true);
  await connection.releaseUnloadedSession(sessionId);
  await cleanup.confirm("chat", other.sessionId);
  assert.equal(cleanup.status().active, 1);
  assert.equal(fs.existsSync(file), true);
  assert.equal(connection.getOmpContextWindow(sessionId), undefined);
  assert.equal(await connection.waitForUsageCommand(sessionId, 0), false);
  assert.equal(await connection.waitForUsageCommand(other.sessionId, 0), true);
  await connection.resumeSession(sessionId, cwd);
  await cleanup.collect();
  assert.equal(cleanup.status().active, 2);
  assert.equal((await connection.prompt(request(sessionId, "silent"))).stopReason, "end_turn");
});

test("a rejected restore cannot leave replayed commands or a phantom loaded session behind", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-rejected-")));
  const cleanup = new SessionCleanup(root, root);
  const { connection, cwd } = fixture(t, { ompCleanup: cleanup, env: { ...process.env, FORK_TIER_REJECT_RESTORE: "1" } }, root);
  const sessionId = randomUUID();
  await cleanup.release(await cleanup.acquire(sessionId, true, process.pid));
  await assert.rejects(connection.resumeSession(sessionId, cwd), { code: "protocol" });
  assert.equal(await connection.waitForUsageCommand(sessionId, 0), false);
  await cleanup.collect();
  assert.equal(cleanup.status().active, 0);
  assert.equal(await connection.closeSupersededSession(sessionId), false, "nothing was loaded");
});

test("a direct close timeout keeps the old lease even when the loaded session has empty state", async t => {
  // Match cleanup's native realpath, including expanded Windows short names.
  const root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-direct-close-")));
  const cleanup = new SessionCleanup(root, root);
  const { connection, cwd } = fixture(t, { ompCleanup: cleanup, env: { ...process.env, FORK_TIER_HOLD_CLOSE: "1" } }, root);
  const parent = (await connection.newSession(cwd)).sessionId;
  const child = (await connection.forkSession({ sessionId: parent, cwd, mcpServers: [], messageId: "step-4", includeSystemPrompt: false })).sessionId;
  const file = sessionFile(root, parent);
  assert.equal(await connection.closeSupersededSession(parent, 20), false);
  await connection.retireForReplacement("chat", parent);
  await connection.confirmReplacement("chat", child);
  await cleanup.collect();
  assert.ok(fs.existsSync(file), "an empty decoded state still means the old session is loaded");
  assert.equal((await connection.prompt(request(child, "silent"))).stopReason, "end_turn");
  await connection.close();
  await cleanup.collect();
  assert.equal(fs.existsSync(file), false, "process exit releases the exclusive lease");
});

test("malformed child state still permits owned disposal after temporarily deferred registration", async t => {
  const root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), "omp-tier-bad-fork-")));
  const cleanup = new SessionCleanup(root, root);
  const { connection, cwd } = fixture(t, { ompCleanup: cleanup, env: { ...process.env, FORK_TIER_BAD_STATE: "1" } }, root);
  const parent = (await connection.newSession(cwd)).sessionId;
  t.mock.method(cleanup, "acquire", async () => { throw new Error("temporary cleanup registration failure"); }, { times: 1 });
  let child: string | undefined;
  await assert.rejects(connection.forkSession({ sessionId: parent, cwd, mcpServers: [], messageId: "step-4", includeSystemPrompt: false }), error => {
    assert.ok(error instanceof AcpForkSetupError);
    child = error.childSessionId;
    return true;
  });
  assert.ok(child);
  const file = sessionFile(root, child);
  assert.equal(await connection.closeSupersededSession(child), true);
  await connection.discardSession(child);
  await cleanup.collect();
  assert.equal(fs.existsSync(file), false, "the failed child is owned and can be reclaimed without closing the parent");
  assert.equal((await connection.prompt(request(parent, "silent"))).stopReason, "end_turn");
});

function sessionFile(directory: string, id: string) {
  const conversations = path.join(directory, "conversations");
  fs.mkdirSync(conversations, { recursive: true });
  const file = path.join(conversations, `${id}.db`);
  fs.writeFileSync(file, "fixture");
  return file;
}
