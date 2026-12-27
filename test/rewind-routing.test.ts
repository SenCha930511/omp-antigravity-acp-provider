import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPromptParts, ColdRebuildSeedOverflowError, type TransferMessage } from "../extension/runtime/prompt.ts";

const request = { role: "user", content: "CURRENT_PRIVATE_REQUEST" };
const first = { role: "user", content: "already absorbed" };
const call = { role: "assistant", content: [{ type: "toolCall", id: "r", name: "read", arguments: {} }] };
const result = { role: "toolResult", toolName: "read", toolCallId: "r", content: "tool reply" };
const final = { role: "assistant", content: "finished" };
function replay(history: TransferMessage[]) {
  return buildPromptParts({ messages: [first, ...history, request] }, false, 1, {
    historyReplay: { start: 1, end: history.length + 1 }, contextWindow: 2_000_000,
  });
}

test("warm replay treats completed tools as inert data and keeps current input out of history", () => {
  const parts = replay([call, result, final]);
  const data = parts.prompt.find(b => b.type === "resource")?.resource?.text;
  assert.ok(data);
  assert.match(data, /tool reply/);
  assert.doesNotMatch(data, /already absorbed|CURRENT_PRIVATE_REQUEST/);
  assert.equal(parts.prompt.at(-1)?.text, request.content);
});

test("history replay refuses incomplete, reordered or mismatched batches", () => {
  for (const history of [[call], [result, call, final], [call, { ...result, toolName: "write" }, final],
    [call, { ...result, toolCallId: "s" }, final], [call, result, result, final], [call, request, result, final]]) {
    assert.throws(() => replay(history), /tool/i);
  }
});

test("history replay accepts completed batches before aborts, mid-turn user injections, tool-terminated turns, and pruned results", () => {
  const interrupted = replay([call, result, { role: "assistant", content: [] }, { role: "user", content: "interrupted-thinking" }]);
  assert.equal(interrupted.prompt.at(-1)?.text, request.content);

  const toolTerminated = replay([call, result]);
  assert.equal(toolTerminated.prompt.at(-1)?.text, request.content);

  const call2 = { role: "assistant", content: [{ type: "toolCall", id: "r2", name: "read", arguments: {} }] };
  const result2 = { role: "toolResult", toolName: "read", toolCallId: "r2", content: "tool reply 2" };
  const injected = replay([call, result, { role: "user", content: "subdir-agents-injection" }, call2, result2, final]);
  assert.equal(injected.prompt.at(-1)?.text, request.content);

  const prunedResult = { ...result, prunedAt: 42 } as TransferMessage;
  const pruned = replay([call, prunedResult, final]);
  const data = pruned.prompt.find(b => b.type === "resource")?.resource?.text;
  assert.ok(data);
  assert.match(data, /\[tool result pruned by OMP\]/);
  assert.doesNotMatch(data, /tool reply/);
});

test("a warm suffix gets the same cap as cold history, independently of the absorbed prefix", () => {
  assert.throws(() => replay([{ ...final, content: "长".repeat(600_000) }]), ColdRebuildSeedOverflowError);
});
