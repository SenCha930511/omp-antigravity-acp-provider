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

test("history replay accepts a user message after a completed batch, a turn ending on a tool result, and pruned results", () => {
  const promptData = (history: TransferMessage[]) => {
    const parts = replay(history);
    const data = parts.prompt.find(b => b.type === "resource")?.resource?.text;
    assert.ok(data);
    return data;
  };
  assert.match(promptData([call, result]), /tool reply/);
  const steered = promptData([call, result, { role: "user", content: "injected note" }, final]);
  assert.match(steered, /tool reply/);
  assert.match(steered, /injected note/);
  const pruned = promptData([call, { ...result, prunedAt: 1 }, final]);
  assert.match(pruned, /\[tool result pruned by OMP\]/);
  assert.doesNotMatch(pruned, /tool reply/);
});

test("a warm suffix gets the same cap as cold history, independently of the absorbed prefix", () => {
  assert.throws(() => replay([{ ...final, content: "长".repeat(600_000) }]), ColdRebuildSeedOverflowError);
});
