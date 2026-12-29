import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import type { SavedBranch, SavedSessionRecord } from "../extension/session-store.ts";
import {
  assistantRewriteProof, matchHistory, messageFingerprint, messagesFingerprint, mintTurnAnchor,
  visibleAssistantFingerprint, planRecovery, readBoundaryId, type HistoryBoundary, type TurnAnchor,
} from "../extension/runtime/history-boundary.ts";
import { captureImageHistoryCheckpoint } from "../extension/runtime/image-history.ts";
import { capturePrunedHistoryCheckpoint } from "../extension/runtime/pruned-history.ts";

const first = "f38ed78d-a277-47b7-b310-268d307c48b7";
const second = "904094d8-a864-45b1-9b2f-68caac0c5eac";
const retry = "904094d8-a864-45b1-9b2f-68caac0c5ead";
const text = (text: string) => ({ type: "text", text });
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown, ompAcpBoundaryId?: string) => ({
  role: "assistant", provider: "acp", model: "flash", content, ompAcpBoundaryId,
});
const history = [user("one"), assistant([text("first")]), user("two"), assistant([text("second")])];
const context = (...messages: unknown[]) => ({ messages }) as Context;
const target = context(...history, user("next"));

// Construct checkpoint inputs with the real capture functions. Expected positions,
// sources and operations below are determined by the conversation, not the hashes.
function anchor(turn: unknown[], boundaryId: string, messageId: string): TurnAnchor {
  const messages = context(...turn).messages;
  const answer = messages.pop()!;
  return {
    boundaryId, messageId, acpModelId: "flash", instructionsFingerprint: "policy",
    messageCount: messages.length, historyFingerprint: messagesFingerprint(messages),
    conversationFingerprint: messagesFingerprint(messages.filter(m => m.role !== "system")),
    expectedAssistantFingerprint: messageFingerprint(answer),
    expectedAssistantNormalized: visibleAssistantFingerprint(answer.content)!,
    pruned: capturePrunedHistoryCheckpoint(messages, m => messageFingerprint(m), { assistantProof: assistantRewriteProof }),
    images: captureImageHistoryCheckpoint(messages, m => messageFingerprint(m)),
  };
}
const start = anchor(history.slice(0, 2), first, "step-300");
const end = anchor(history, second, "step-301");

function branch(id: string, head: HistoryBoundary, anchors: TurnAnchor[] = []): SavedBranch {
  return {
    acpSessionId: id, acpModelId: head.acpModelId, lastActive: 1, ompCheckpointVersion: 1,
    ompExpectedAssistantHasOutput: true, ompInFlight: false, messageCount: head.messageCount,
    historyFingerprint: head.historyFingerprint, ompConversationFingerprint: head.conversationFingerprint,
    expectedAssistantFingerprint: head.expectedAssistantFingerprint,
    ompExpectedAssistantNormalized: head.expectedAssistantNormalized,
    ompInstructionsFingerprint: head.instructionsFingerprint,
    history: { anchors, generation: 2, lastUsed: 1, boundaryId: head.boundaryId, pruned: head.pruned, images: head.images },
  };
}
function directory({ history: active, ...head }: SavedBranch, ...parked: SavedBranch[]): SavedSessionRecord {
  return { ...head, piSessionId: "route", cwd: "/work", ompDirectory: { version: 1, revision: first, active, parked } };
}

test("reuse stops before the edited request, even if it repeats the old text", () => {
  const record = directory(branch("A", end, [start, end]));
  assert.deepEqual(matchHistory(record, target, 4, "policy").map(m => [m.kind, m.unseenStart, m.matchedBy]),
    [["head", 4, "exact"], ["anchor", 4, "exact"], ["anchor", 2, "exact"]]);
  const edit = matchHistory(record, context(...history.slice(0, 3)), 2, "policy");
  assert.deepEqual(edit.map(m => [m.messageId, m.unseenStart]), [["step-300", 2]]);
  assert.deepEqual(matchHistory(record, target, 0, "policy"), []);
  assert.deepEqual(matchHistory(directory(branch("A", start)), target, 4, "policy"), []);
});

test("cancelled, in-flight and incomplete heads do not hide a prior settled anchor", () => {
  for (const flags of [{ ompCancelledCheckpoint: true }, { ompInFlight: true }, { ompExpectedAssistantHasOutput: false }]) {
    const record = directory({ ...branch("A", end, [start]), ...flags });
    assert.deepEqual(matchHistory(record, target, 4, "policy").map(m => [m.kind, m.messageId]), [["anchor", "step-300"]]);
  }
  const cancelled = directory({ ...branch("A", end), ompCancelledCheckpoint: true });
  assert.deepEqual(matchHistory(cancelled, target, 4, "policy"), []);
});

test("only a trusted final physical output can locate a settled end_turn", () => {
  const evidence = { messageId: "step-9", finalOutput: "identified" as const, anchorInvalidated: false,
    sawMutedOrHiddenActivity: false };
  assert.equal(mintTurnAnchor(end, evidence, "end_turn", true)?.messageId, "step-9");
  for (const change of [{ messageId: "step-09" }, { messageId: undefined }, { finalOutput: "unidentified" as const },
    { finalOutput: undefined }, { anchorInvalidated: true }, { sawMutedOrHiddenActivity: true }]) {
    assert.equal(mintTurnAnchor(end, { ...evidence, ...change }, "end_turn", true), undefined);
  }
  for (const reason of ["cancelled", "max_tokens", "max_turn_requests"] as const) {
    assert.equal(mintTurnAnchor(end, evidence, reason, true), undefined);
  }
  assert.equal(mintTurnAnchor(end, evidence, "end_turn", false), undefined);
});

test("same-visible retries require identity even if one source is unavailable; shared earlier answers survive", () => {
  const a = branch("active", end, [start, end]);
  const b = branch("parked", { ...end, boundaryId: retry }, [{ ...start, messageId: "step-7" }]);
  const record = directory(a, b);
  const ambiguous = matchHistory(record, target, 4, "policy");
  assert.deepEqual(ambiguous.map(m => m.unseenStart), [2, 2]);
  const fork = planRecovery(ambiguous, 4, "parked", true);
  assert.equal(fork.kind, "fork");
  assert.equal(fork.match.messageId, "step-7");
  const marked = context(...history.slice(0, 3), assistant([text("second")], retry), user("next"));
  const selected = matchHistory(record, marked, 4, "policy");
  assert.deepEqual(selected.filter(m => m.unseenStart === 4).map(m => m.acpSessionId), ["parked"]);
  const confirmed = matchHistory(record, target, 4, "policy", b => b.boundaryId === retry ? "confirmed" : "unknown");
  assert.equal(planRecovery(confirmed, 4, "active", true).kind, "resume");
  assert.deepEqual(matchHistory(record, marked, 4, "policy", () => "conflict"), []);
  const offline = directory(a, { ...b, history: { ...b.history, unavailable: true } });
  assert.deepEqual(matchHistory(offline, target, 4, "policy").map(m => m.unseenStart), [2]);
  assert.deepEqual(matchHistory(offline, marked, 4, "policy").map(m => m.unseenStart), [2]);
});

test("a competing head without a fork step still makes an earlier cut ambiguous", () => {
  const cancelled = { ...branch("A", end, [start]), ompCancelledCheckpoint: true };
  const earlier = branch("B", { ...start, boundaryId: retry });
  assert.deepEqual(matchHistory(directory(cancelled, earlier), target, 4, "policy"), []);
});

test("a known conflicting ancestor rules out a deeper match on that branch", () => {
  const record = directory(branch("A", end, [start, end]));
  const changed = context(history[0], assistant([text("first")], retry), ...history.slice(2), user("next"));
  assert.deepEqual(matchHistory(record, changed, 4, "policy"), []);
});

test("pending deliveries still require the same identity and assistant tool arguments", () => {
  const call = (path: string) => assistant([{ type: "toolCall", id: "tool", name: "read", arguments: { path } }]);
  const cut = anchor([user("read"), call("here")], first, "step-9");
  const record = directory({ ...branch("A", cut), ompPendingDeliveries: [
    { callId: "tool", toolName: "read", resultFingerprint: "proof" },
  ] });
  const result = { role: "toolResult", toolName: "read", toolCallId: "tool", isError: false, content: [text("ok")] };
  const incoming = (path: string) => context(user("read"), { ...call(path), model: "new" }, result);
  assert.deepEqual(matchHistory(record, incoming("here"), 2, "policy").map(m => m.kind), ["head"]);
  assert.deepEqual(matchHistory(record, incoming("there"), 2, "policy"), []);
  assert.deepEqual(matchHistory(record, incoming("here"), 2, "policy", () => "conflict"), []);
});

test("identity does not override content, a conflicting marker, or a contradictory thought", () => {
  const thought = { type: "thinking", thinking: "before" };
  const answer = assistant([thought, text("result")]);
  const record = directory(branch("A", anchor([user("one"), answer], first, "step-8")));
  const matches = (reply: unknown, question = "one") => matchHistory(record,
    context(user(question), reply, user("next")), 2, "policy", () => "confirmed");
  assert.equal(matches(answer).length, 1);
  assert.equal(matches(assistant("result", first)).length, 1);
  assert.deepEqual(matches(answer, "changed"), []);
  assert.deepEqual(matches({ ...answer, ompAcpBoundaryId: retry }), []);
  for (const blocks of [[{ ...thought, thinking: "different" }, text("result")], [text("res")], [text("")],
    [text("result"), { type: "toolCall", id: "new", name: "read", arguments: {} }]]) {
    assert.deepEqual(matches(assistant(blocks, first)), []);
  }
  assert.equal(readBoundaryId(context({ ...user("one"), ompAcpBoundaryId: first }).messages[0]!), undefined);
  assert.equal(readBoundaryId(context(assistant("result", "not-a-uuid")).messages[0]!), undefined);
});

test("timed answers match but visible compatibility retains signatures and opaque JSON payloads", () => {
  const thought = { type: "thinking", thinking: "private", thinkingSignature: "proof" };
  const signed = { ...text("result"), textSignature: "text-proof" };
  const payload = (duration: number) => ({ blocks: [{ ...thought, duration }] });
  const call = { type: "toolCall", id: "call", name: "read", thoughtSignature: "tool-proof",
    arguments: payload(1), providerMetadata: payload(2) };
  const head = anchor([user("one"), assistant([thought, signed, call])], first, "step-2");
  const record = directory(branch("A", head));
  const matches = (content: unknown[]) => matchHistory(record, context(user("one"), assistant(content, first)), 2, "policy");
  assert.equal(matches([{ ...thought, duration: 100 }, signed, call]).length, 1);
  assert.equal(matches([text(""), signed, call]).length, 1);
  assert.deepEqual(matches([{ ...thought, thinkingSignature: "different" }, signed, call]), []);
  for (const blocks of [
    [text("result"), call], [signed, { ...call, thoughtSignature: "different" }],
    [signed, { ...call, arguments: payload(7) }], [signed, { ...call, providerMetadata: payload(7) }],
    [signed, call, { type: "future" }],
  ]) {
    assert.deepEqual(matches(blocks), []);
    assert.deepEqual(matches([thought, ...blocks]), []);
  }
  // Before scoped visible hashes the provider discarded both signatures.
  record.ompExpectedAssistantNormalized = messageFingerprint(context({
    ...assistant([text("result"), { type: "toolCall", id: "call", name: "read", arguments: payload(1) }]),
    provider: "antigravity-acp-provider", model: "",
  }).messages[0]!);
  assert.deepEqual(matches([text("result"), { type: "toolCall", id: "call", name: "read", arguments: payload(1) }]), []);
});

test("a malformed tool argument cannot alias a valid null in the serialized digest", () => {
  const call = (value: unknown) => assistant([{ type: "toolCall", id: "id", name: "check", arguments: { value } }]);
  const head = anchor([user("check"), call(null)], first, "step-7");
  const record = directory(branch("A", head));
  assert.deepEqual(matchHistory(record, context(user("check"), call(NaN), user("next")), 2, "policy"), []);
});

test("only replaceable instructions permit a different policy; system-only deltas preserve the conversation", () => {
  const system = { role: "system", content: "date 1" };
  const source = branch("A", anchor([system, ...history], second, "step-8"));
  const changed = context({ ...system, content: "date 2" }, ...history, user("next"));
  assert.equal(matchHistory(directory(source), changed, 5, "policy")[0]?.matchedBy, "system-delta");
  assert.deepEqual(matchHistory(directory(source), changed, 5, "new policy"), []);
  assert.deepEqual(matchHistory(directory(source), context(system, ...history, user("next")), 5, "new policy"), []);
  assert.equal(matchHistory(directory({ ...source, ompCheckpointVersion: 2 }), changed, 5, "new policy")[0]?.matchedBy, "system-delta");
});

test("mixed image and tool rewrites require independent slot proofs, even across earlier cuts", () => {
  const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
  const [old, newer] = [image("A"), image("B")];
  const call = assistant([{ type: "toolCall", id: "id", name: "read", arguments: { path: "a" } }]);
  const result = { role: "toolResult", toolName: "read", toolCallId: "id", isError: false, content: [text("large")] };
  const reply = assistant([text("done")]);
  const cut = anchor([user([old, newer]), call, result, reply], first, "step-11");
  const record = directory(branch("A", cut, [cut]));
  const pruned = { ...result, content: [text("pruned")], prunedAt: 42 };
  const next = user(Array(5).fill(image("C")));
  const rewrite = (images: unknown[], tool = pruned, source = record, assistantMessage: unknown = call) =>
    matchHistory(source, context(user(images), assistantMessage, tool, reply, next), 4, "policy");
  const marked = [newer, text("[1 image omitted: provider image limit]")];
  assert.deepEqual(rewrite(marked).map(m => m.matchedBy), ["rewrite", "rewrite"]);
  assert.deepEqual(rewrite([old, newer]).map(m => m.matchedBy), ["rewrite", "rewrite"]);
  const collapsedCall = { ...call, content: [{ type: "toolCall", id: "id", name: "read", arguments: {} }], shakeRewriteAt: 42 };
  assert.deepEqual(rewrite(marked, pruned, record, collapsedCall).map(m => m.matchedBy), ["rewrite", "rewrite"]);
  assert.deepEqual(rewrite([newer]), []); // The *whole request* exceeds the marker-free budget.
  assert.deepEqual(rewrite([old, marked[1]]), []);
  assert.deepEqual(rewrite([newer, text("[2 images omitted: provider image limit]")]), []);
  for (const change of [{ toolCallId: "other" }, { toolName: "edit" }, { isError: true }, { prunedAt: NaN }]) {
    assert.deepEqual(rewrite(marked, { ...pruned, ...change }), []);
  }
  for (const missing of [{ pruned: undefined }, { images: undefined }]) {
    assert.deepEqual(rewrite(marked, pruned, directory(branch("A", { ...cut, ...missing }))), []);
  }
});

test("OMP /shake one-way rewrites keep warm sessions while prose and non-stub edits rebuild", () => {
  const thinking = { type: "thinking", thinking: "plan" };
  const callBlock = (args: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: "toolCall", id: "call-1", name: "bash", arguments: args, ...extra,
  });
  const result = { role: "toolResult", toolCallId: "call-1", toolName: "bash", isError: false, content: [text("long output")] };
  const answer = assistant([text("done")]);
  const originalAssistant = assistant([thinking, text("running"),
    callBlock({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" })]);
  const cut = anchor([user("run"), originalAssistant, result, answer], first, "step-20");
  assert.equal(cut.pruned?.hasToolResults, true);
  assert.equal(cut.pruned?.hasAssistantRewrites, true);
  const record = directory(branch("A", cut, [cut]));
  const next = user("next");
  const rewrite = (assistantMessage: unknown, toolResult: unknown = result, source = record) =>
    matchHistory(source, context(user("run"), assistantMessage, toolResult, answer, next), 4, "policy");
  const matched = (assistantMessage: unknown, toolResult: unknown = result) =>
    rewrite(assistantMessage, toolResult).map(m => m.matchedBy);

  const compacted = { ...result, content: [text("summary")], compactedAt: 7 };
  assert.deepEqual(matched(originalAssistant, compacted), ["rewrite", "rewrite"]);

  const stripped = { ...originalAssistant, content: [text("running"),
    callBlock({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" })], shakeRewriteAt: 11 };
  assert.deepEqual(matched(stripped), ["rewrite", "rewrite"]);

  const collapsedAssistant = { ...originalAssistant, content: [text("running"), callBlock({})], shakeRewriteAt: 12 };
  const collapsedResult = { ...result, content: [text("[tool exchange collapsed]")], collapsedStub: true, shakeRewriteAt: 12 };
  assert.deepEqual(matched(collapsedAssistant, collapsedResult), ["rewrite", "rewrite"]);

  const combinedAssistant = { ...originalAssistant, content: [text("running"), callBlock({})], shakeRewriteAt: 13 };
  const combinedResult = { ...result, content: [text("compacted summary")], compactedAt: 13 };
  assert.deepEqual(matched(combinedAssistant, combinedResult), ["rewrite", "rewrite"]);

  for (const [assistantMessage, toolResult] of [
    [{ ...originalAssistant, content: [thinking, text("edited"),
      callBlock({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" })], shakeRewriteAt: 14 }, result],
    [{ ...originalAssistant, content: [thinking, text("running"),
      callBlock({ command: "different" }, { rawBlock: "raw", thoughtSignature: "sig" })], shakeRewriteAt: 15 }, result],
    [{ ...originalAssistant, content: [thinking, text("running"), callBlock({}, { id: "other" })], shakeRewriteAt: 16 }, result],
    [{ ...originalAssistant, content: [thinking, text("running"), callBlock({}, { rawBlock: "raw" })], shakeRewriteAt: 17 }, result],
    [{ ...originalAssistant, content: [text("running"), thinking,
      callBlock({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" })], shakeRewriteAt: 18 }, result],
    [originalAssistant, { ...compacted, toolName: "grep" }],
    [{ ...originalAssistant, content: [text("running"),
      callBlock({ command: "npm test" }, { rawBlock: "raw", thoughtSignature: "sig" })] }, result],
    [originalAssistant, { ...result, content: [text("summary")] }],
  ] as const) {
    assert.deepEqual(rewrite(assistantMessage, toolResult), []);
  }
});

test("an assistant-only /shake rewrite matches through the assistant rewrite guard", () => {
  const original = assistant([{ type: "thinking", thinking: "plan" }, text("answer")]);
  const answer = assistant([text("done")]);
  const cut = anchor([user("question"), original, answer], first, "step-30");
  assert.equal(cut.pruned?.hasToolResults, false);
  assert.equal(cut.pruned?.hasAssistantRewrites, true);
  const record = directory(branch("A", cut, [cut]));
  const matches = (assistantMessage: unknown) =>
    matchHistory(record, context(user("question"), assistantMessage, answer, user("next")), 3, "policy").map(m => m.matchedBy);
  assert.deepEqual(matches({ ...original, content: [text("answer")], shakeRewriteAt: 5 }), ["rewrite", "rewrite"]);
  assert.deepEqual(matches({ ...original, content: [text("edited")], shakeRewriteAt: 5 }), []);
  assert.deepEqual(matches({ ...original, content: [text("answer")] }), []);
});

test("planner prefers full heads, then deepest eligible cut rather than largest server step", () => {
  const deeper = { ...end, messageId: "step-2" };
  const record = directory(branch("A", end, [start]), branch("B", end, [deeper]));
  const matches = matchHistory(record, target, 4, "policy");
  const live = planRecovery(matches, 4, "B", true);
  assert.equal(live.kind, "continue");
  assert.equal(live.match.acpSessionId, "B");
  assert.equal(planRecovery(matches, 4, undefined, true).kind, "resume");
  const fork = planRecovery([...matches].reverse(), 6, "A", true);
  assert.equal(fork.kind, "fork");
  assert.equal(fork.match.messageId, "step-2");
  const fallback = planRecovery(matches, 6, "A", false);
  assert.equal(fallback.kind, "fork");
  assert.equal(fallback.match.messageId, "step-300");
  assert.equal(planRecovery(matches, 4, undefined, false).kind, "cold");
});
