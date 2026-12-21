import { test } from "node:test";
import assert from "node:assert/strict";
import { createHistoryFingerprintMemo } from "../extension/runtime/binding.ts";
import { messageFingerprint, messagesFingerprint } from "../extension/runtime/history-boundary.ts";
import { AntigravityRuntime, Type } from "../extension/runtime.mjs";

// Fresh outer objects cannot hit a previous WeakMap entry. Preserve the nested
// data exactly, including aliases, getters, custom arrays and in-place edits.
const long = "中英文\n𠮷".repeat(1000);

test("per-runtime system/tool memo matches original digests through TypeBox and in-place schema edits", async () => {
  const runtime = new AntigravityRuntime(undefined, "yolo");
  const tools: any[] = [{ name: "read", description: "read", execute: async () => {},
    parameters: Type.Object({ path: Type.String() }) }];
  const system: any = { role: "system", content: long, toolsAdded: tools };
  const check = () => {
    assert.equal(runtime["ompMessageFingerprint"]({ ...system }), messageFingerprint({ ...system }));
    const cached = runtime["ompToolsFingerprint"]([...tools]);
    const memo = runtime["ompToolsMemo"];
    try {
      Reflect.set(runtime, "ompToolsMemo", (_value: unknown, compute: () => string) => compute());
      assert.equal(cached, runtime["ompToolsFingerprint"](tools));
    } finally { Reflect.set(runtime, "ompToolsMemo", memo); }
  };
  for (const edit of [() => {}, () => {}, () => { tools[0].parameters.properties.path.description = "edited"; },
    () => { tools[0].parameters.required = []; }, () => { tools[0].description = "new description"; },
    () => { system.sections = { policy: "new rules" }; },
    () => { Object.defineProperty(tools[0].parameters, "hidden", { configurable: true, enumerable: false, value: 1 }); },
    () => { delete tools[0].parameters.hidden; tools[0].parameters[Symbol.for("fixture")] = true; },
    () => { delete tools[0].parameters[Symbol.for("fixture")]; tools[0].execute = async () => {}; }]) { edit(); check(); }
  await runtime.close();
});

test("in-place host timing and presentation edits do not change the answer or absorbed prefix", () => {
  const thought: any = { type: "thinking", thinking: long };
  const answer: any = { role: "assistant", provider: "acp", model: "flash", content: [thought, { type: "text", text: "done" }] };
  const input: any = { role: "user", content: [{ type: "image", data: "abc", mimeType: "image/png" }] };
  const digest = () => [messageFingerprint(answer), messagesFingerprint([input, answer])];
  const original = digest();
  for (const duration of [0, 123, undefined]) {
    if (duration === undefined) delete thought.duration;
    else thought.duration = duration;
    answer.content[1].uiLabel = "new";
    input.content[0].preview = true;
    const snapshot = structuredClone([input, answer]);
    assert.deepEqual(digest(), original);
    assert.deepEqual([input, answer], snapshot);
  }
  let before = original;
  for (const change of [() => thought.thinking += "edit", () => answer.content.reverse(), () => input.content[0].data = "def"]) {
    change();
    const updated = digest();
    assert.notEqual(updated[1], before[1]);
    assert.equal(updated[1], messagesFingerprint(structuredClone([input, answer])));
    before = updated;
  }
});

test("history fingerprints preserve exact digests after nested historical mutations", () => {
  const messages: any[] = [
    { role: "system", content: long, sections: [{ name: "rules" }], toolsAdded: ["read"] },
    { role: "user", content: [{ type: "text", text: long }] },
    { role: "assistant", provider: "acp", model: "flash", content: [{ type: "thinking", thinking: long },
      { type: "toolCall", id: "call", name: "read", arguments: { values: [1, 2], optional: null } }] },
    { role: "toolResult", toolCallId: "call", toolName: "read", isError: false, content: [{ type: "text", text: long }] },
  ];
  const check = () => assert.equal(messagesFingerprint(messages), messagesFingerprint(messages.map(m => ({ ...m }))));
  for (const edit of [() => {}, () => {}, () => { messages[0].sections[0].name = "edited"; },
    () => { messages[0].toolsRemoved = ["read"]; }, () => { messages[1].content[0].text += "edit"; },
    () => { messages[2].model = "changed"; }, () => { messages[2].provider = "changed"; },
    () => { messages[2].content[1].arguments.values.reverse(); },
    () => { delete messages[2].content[1].arguments.optional; },
    () => { messages[2].content.push({ type: "text", text: "partial" }); },
    () => { messages[3].toolCallId = "other"; }, () => { messages[3].isError = true; },
    () => { messages[3].content[0].text = "small"; },
    () => { messages[1].role = "assistant"; }, () => { messages.reverse(); }]) { edit(); check(); }
  check();
  assert.equal(messagesFingerprint(structuredClone(messages)), messagesFingerprint(messages));
});

test("memo validates before reuse, ignores unselected metadata, and skips small payloads", () => {
  const memo = createHistoryFingerprintMemo();
  const message: any = { role: "user", content: long };
  let calls = 0;
  const digest = () => memo(message, { role: message.role, content: message.content }, () => String(++calls));
  assert.equal(digest(), "1");
  message.timestamp = 3;
  assert.equal(digest(), "1");
  message.content += "new";
  assert.equal(digest(), "2");
  message.content = "small";
  assert.equal(digest(), "3");
  assert.equal(digest(), "4");
});

test("unreviewed fields do not enter the digest even if they are not serializable", () => {
  const message: any = { role: "user", content: [{ type: "text", text: long }] };
  const before = messageFingerprint(message);
  message.content[0].display = message;
  assert.equal(messageFingerprint(message), before);
  assert.equal(messageFingerprint({ ...message, content: long }), before);
});
