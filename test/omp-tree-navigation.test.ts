import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import type { OmpTreeEntry } from "../extension/auth-sync.ts";
import { OmpSessionLifecycle, type NavigationSource } from "../extension/omp-session-lifecycle.ts";
import { AntigravityRuntime } from "../extension/runtime.mjs";
import type { HistoryBoundary } from "../extension/runtime/history-boundary.ts";
import { sharedHostFixture } from "./fixtures/shared-host.ts";

const providerId = "antigravity-acp-provider";
const model = { api: providerId, provider: providerId, id: "gemini-3.8-flash" };
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });

async function treeHost(t: TestContext) {
  const f = await sharedHostFixture(t);
  const host = await f.attach("main");
  const entries = new Map<string, OmpTreeEntry>();
  let leaf: string | null = null;
  const append = (id: string, message?: Message) => {
    entries.set(id, { id, parentId: leaf, type: message ? "message" : "custom_message", message });
    leaf = id;
  };
  Object.assign(host.context.sessionManager!, {
    getEntry: (id: string) => entries.get(id), getLeafId: () => leaf,
    getBranch(fromId = leaf) {
      const path = [];
      for (let entry = fromId && entries.get(fromId); entry; entry = entry.parentId && entries.get(entry.parentId)) path.push(entry);
      return path.reverse();
    },
  });
  const prepare = (targetId: string, commonAncestorId: string | null, signal?: AbortSignal) => host.event("session_before_tree", {
    type: "session_before_tree", preparation: { targetId, oldLeafId: leaf, commonAncestorId }, signal,
  });
  function commit(newLeafId: string | null) {
    const oldLeafId = leaf;
    leaf = newLeafId;
    return host.event("session_tree", { type: "session_tree", newLeafId, oldLeafId });
  }
  async function request(messages: Message[], sessionId = "main") {
    const stream = f.latest().streamSimple(model, { messages }, { sessionId, providerSessionState: host.owner });
    for await (const event of stream) {
      if (event.type === "error") throw new Error(event.error.errorMessage);
      if (event.type === "done") return event.message;
    }
    assert.fail("The provider ended without an answer");
  }
  const scope = () => host.owner.get(providerId)!;
  const managed = () => scope().managesServerContext!({ sessionId: "main", model });
  return { ...f, host, append, entries, prepare, commit, request, scope, managed };
}

test("a verified tree commit, not a cancelled attempt or another journal, synchronously retires live occupancy", async t => {
  const f = await treeHost(t);
  const opening = f.nextConnection();
  const input = user("original");
  const answer = f.request([input]);
  const conn = await opening;
  Object.assign(conn, {
    async promptWithMinUsageRev(request: Parameters<typeof conn.prompt>[0]) {
      return { ...await conn.prompt(request), _meta: { ompContextTokens: 45_000 } };
    },
  });
  f.append("u", input); f.append("a", await answer);
  await f.host.event("agent_end");
  assert.equal(f.managed(), true);
  const abort = new AbortController();
  await f.prepare("u", null, abort.signal);
  abort.abort();
  await f.host.event("session_tree", { oldLeafId: "a", newLeafId: null }, {
    ...f.host.context, sessionManager: { ...f.host.context.sessionManager, getSessionFile: () => "other.jsonl" },
  });
  assert.equal(f.managed(), true);
  await f.prepare("u", null);
  const committed = f.commit(null);
  assert.equal(f.managed(), false, "OMP asks about pre-compaction before the next provider call");
  await committed;
  await f.host.event("agent_end");
  assert.equal(f.managed(), false);
  assert.equal(conn.prompts.length, 1);
  assert.equal(conn.newSessions, 1);
  assert.equal(f.connections.length, 1, "browsing cannot start a recovery");
});

test("same-text Edit and menu Retry each admit one request, never concurrent duplicates", async t => {
  const f = await treeHost(t);
  const input = user("same input");
  f.append("prelude"); f.append("original", input); f.append("answer", await f.request([input]));
  await f.host.event("agent_end");
  for (const id of ["edit", "retry"]) {
    await f.prepare(id === "edit" ? "original" : "edit", null);
    await f.commit(null);
    const submissions = await Promise.allSettled([f.request([input]), f.request([input])]);
    const accepted = submissions.find(result => result.status === "fulfilled");
    assert.ok(accepted, "the original request was withdrawn");
    const refused = submissions.find(result => result.status === "rejected");
    assert.match(refused?.reason.message, /duplicate|already in progress/i);
    f.append(id, input); f.append(`${id}-answer`, accepted.value);
    await f.host.event("agent_end");
  }
  assert.equal(f.connections.flatMap(conn => conn.prompts).length, 3);
});

test("a newer committed navigation supersedes a request captured before deferred provider setup", async t => {
  const f = await treeHost(t);
  const question = user("original"), answer = await f.request([question]);
  f.append("u", question); f.append("a", answer);
  await f.host.event("agent_end");
  await f.prepare("u", null); await f.commit(null);
  const obsolete = f.request([question]);
  const restored = f.commit("a");
  await assert.rejects(obsolete, /navigation|superseded|stale|cancelled/i);
  await restored;
  assert.equal(f.connections.flatMap(conn => conn.prompts).length, 1);
});

test("only one new business request on the verified retained prefix can claim a withdrawn user entry", async () => {
  const lifecycle = new OmpSessionLifecycle(async () => {});
  const ticket = lifecycle.capture("main");
  const kept = { id: "kept", parentId: null, type: "message",
    message: { role: "user", content: [{ type: "text", text: "kept" }], timestamp: 1 } satisfies Message };
  const notice = { id: "notice", parentId: "kept", type: "custom_message" };
  const target = { id: "withdrawn", parentId: "notice", type: "message", message: user("same") };
  const prior = [kept, notice, target];
  const source: NavigationSource = {
    token: {}, isCurrent: () => true,
    manager: {
      getLeafId: () => kept.id, getEntry: id => prior.find(row => row.id === id),
      getBranch: id => id === target.id ? prior : [kept],
    },
  };
  const prepare = { targetId: target.id, oldLeafId: target.id, commonAncestorId: kept.id };
  const capture = (messages: Message[], journal = source) => lifecycle.captureNavigation(ticket, { messages }, journal)!;
  const content = [kept.message, target.message];
  const before = capture(content);
  assert.equal(before.claimRewind(), false, "same input and /retry are not evidence of an edit");
  lifecycle.commitNavigation("main", ticket.scope, source, kept.id, prepare);
  assert.equal(before.isCurrent(), false);
  assert.equal(capture([user("unrelated"), target.message]).claimRewind(), false);
  assert.equal(capture(content, { ...source, token: {} }).claimRewind(), false);
  const developer = { role: "developer", content: [{ type: "text", text: "new attachment" }], timestamp: 1 } as unknown as Message;
  const reminder = "<system-reminder>\nToday: 2026-12-19; current working directory: '/work'. Do not repeat this information in your reply.\n</system-reminder>";
  const projected = { ...user("kept"), content: [{ type: "text", text: reminder }, { type: "text", text: "kept" }] } as Message;
  assert.equal(capture([{ ...projected, content: [{ type: "text", text: "unrelated" }, { type: "text", text: "kept" }] } as Message,
    target.message]).claimRewind(), false, "ordinary provider additions are not trusted reminders");
  const edit = capture([projected, developer, target.message]), duplicate = capture(content);
  assert.equal(edit.claimRewind(), true, "a prelude is part of the new request, not retained history");
  assert.equal(duplicate.claimRewind(), false);
  lifecycle.commitNavigation("main", ticket.scope, source, kept.id, { ...prepare, commonAncestorId: null });
  assert.equal(capture(content).claimRewind(), false, "mismatched tree preparation must not bypass deduplication");
  lifecycle.commitNavigation("main", ticket.scope, source, kept.id, { ...prepare, commonAncestorId: target.id });
  assert.equal(capture(content).claimRewind(), true, "official OMP computes the common ancestor before removing the target user");
  lifecycle.finish(ticket);
  await lifecycle.closeAll();
});

test("journal identity is only evidence for an aligned assistant on the verified branch and owner", async t => {
  const f = await treeHost(t);
  const stream = t.mock.method(AntigravityRuntime.prototype, "stream");
  const question = user("first"), answer = await f.request([question]);
  const id = "41d108c9-3341-4e63-9d23-32208c1fb2dd";
  const other = "b36bb19d-3f0e-4d91-bda3-379754385cab";
  const thought = { type: "thinking" as const, thinking: "reason" };
  const retained = { ...answer, content: [thought, ...answer.content] };
  f.append("u", question); f.append("a", { ...retained, ompAcpBoundaryId: id } as Message);
  await f.host.event("agent_end");
  const { ompAcpBoundaryId: _removed, ...visible } = answer as typeof answer & { ompAcpBoundaryId?: string };
  const timed = { ...visible, content: [{ ...thought, duration: 123 }, ...visible.content] };
  await f.request([question, timed, user("next")]);
  const evidence = stream.mock.calls.at(-1)?.arguments[2]?.ompNavigation;
  assert.ok(evidence);
  const boundary = { messageCount: 1, boundaryId: id } as HistoryBoundary;
  assert.equal(evidence.identity(boundary), "confirmed");
  assert.equal(evidence.identity({ ...boundary, boundaryId: other }), "conflict");
  await f.request([question, { ...visible, content: [{ ...thought, thinking: "edited" }, ...visible.content] }, user("edit")]);
  assert.equal(stream.mock.calls.at(-1)?.arguments[2]?.ompNavigation?.identity(boundary), "unknown");
  await f.host.event("session_switch", { reason: "btw" }, {
    ...f.host.context, sessionManager: { getSessionId: () => "main:side:short", getSessionFile: () => "side.jsonl" },
  });
  assert.equal(evidence.isCurrent(), true, "a side request must not retire the foreground journal");
  await f.commit("u");
  assert.equal(evidence.isCurrent(), false);
  assert.equal(evidence.identity(boundary), "unknown");
  await f.commit("a");
  f.entries.set("a", { id: "a", parentId: "u", type: "message", message: visible });
  await f.request([question, visible, user("third")]);
  const unmarked = stream.mock.calls.at(-1)?.arguments[2]?.ompNavigation;
  assert.equal(unmarked?.identity(boundary), "unknown");
  f.scope().close();
  assert.equal(unmarked?.isCurrent(), false);
  await f.request([user("fresh")], "rotated");
  const fresh = stream.mock.calls.at(-1)?.arguments[2]?.ompNavigation;
  assert.equal(fresh?.claimRewind(), false, "/fresh cannot claim a withdrawn turn from its predecessor");
  assert.equal(fresh?.identity(boundary), "unknown");
});
