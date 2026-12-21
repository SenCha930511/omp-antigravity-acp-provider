import assert from "node:assert/strict";
import test from "node:test";
import { normalizeHistoryContent, visibleAssistantFingerprint } from "../extension/runtime/history-boundary.ts";

const text = { type: "text", text: "answer", textSignature: "signature" };
const thought = { type: "thinking", thinking: "private", thinkingSignature: "proof", itemId: "id",
  summary: false, narration: true, redacted: false };
const call = { type: "toolCall", id: "call", name: "task", arguments: { count: 3 }, thoughtSignature: "proof",
  namespace: "ns", customWireName: "wire", rawBlock: "raw", argumentsError: "detail", providerMetadata: { raw: true } };
const image = { type: "image", data: "abc", mimeType: "image/png", detail: "high" };

test("only reviewed fields survive projection, in order, without changing the host blocks", () => {
  const original = [thought, text, call, image];
  const decorated = original.map(block => Object.freeze({ ...block, presentation: 42 }));
  assert.deepEqual(normalizeHistoryContent(decorated), original);
  assert.equal(normalizeHistoryContent(original), original);
  assert.deepEqual(normalizeHistoryContent("plain"), [{ type: "text", text: "plain" }]);
  assert.equal(normalizeHistoryContent(decorated)?.[2]?.type, "toolCall");
});

test("visible proof discards only thinking and unsigned empty text, and needs a substantive answer", () => {
  const empty = { type: "text", text: "" };
  const expected = visibleAssistantFingerprint([text, call]);
  assert.ok(expected);
  assert.equal(visibleAssistantFingerprint([thought, empty, text, call]), expected);
  assert.notEqual(visibleAssistantFingerprint([{ ...empty, textSignature: "signed" }, text, call]), expected);
  assert.ok(visibleAssistantFingerprint([call]));
  for (const content of [[], [empty], [thought], [thought, { ...empty, text: " \t" }], [image], [text, { type: "future" }]]) {
    assert.equal(visibleAssistantFingerprint(content), undefined);
  }
});

test("one malformed block invalidates the entire content without reading accessors", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  let reads = 0;
  const getter = { get value() { reads++; return 1; } };
  for (const content of [undefined, Array(1), new Proxy([text], {}), [text, { type: "future" }],
    [text, { ...call, id: 12 }], [text, { ...call, providerMetadata: { invalid: NaN } }],
    [text, { type: "thinking", get thinking() { reads++; return "secret"; } }],
    ...[cycle, null, { invalid: NaN }, { value: undefined }, { nested: Array(1) }, getter].map(args => [text, { ...call, arguments: args }]),
  ]) assert.equal(normalizeHistoryContent(content), undefined);
  assert.equal(reads, 0);
  const shared = { nested: [1, 2] };
  const aliased = [{ ...call, arguments: { left: shared, right: shared } }];
  assert.deepEqual(normalizeHistoryContent(aliased), aliased);
});
