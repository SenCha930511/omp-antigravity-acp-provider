import { test } from "node:test";
import assert from "node:assert/strict";
import type { PromptRequest } from "@agentclientprotocol/sdk";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../extension/runtime.mjs";

const model = {
  id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524_288, maxTokens: 32_000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };
const user = (content: string) => ({ role: "user", content, timestamp: 1 });

function fixture(usagePlan?: readonly (number | undefined)[]) {
  const connections: any[] = [];
  const runtime = new AntigravityRuntime((options: any) => {
    const exit = Promise.withResolvers<any>();
    let revision = 0;
    let occupancy: number | undefined;
    async function prompt(request: PromptRequest, minUsageRevision: () => number) {
      for (const [boundary, tokens] of (usagePlan ?? []).entries()) {
        if (tokens !== undefined) { occupancy = tokens; revision++; }
        if (boundary < usagePlan!.length - 1) {
          const result = await options.handlers.onPermission({
            sessionId: request.sessionId,
            toolCall: { toolCallId: `ask-${boundary}`, title: "Confirm offline action" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
          if (result.outcome.outcome !== "selected") return { stopReason: "cancelled" };
        }
      }
      await options.handlers.onUpdate({ sessionId: c.id,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ANSWER" } } });
      return { stopReason: "end_turn", ...(revision > minUsageRevision() ? { _meta: { ompContextTokens: occupancy } } : {}) };
    }
    const c: any = {
      process: { alive: true, exited: exit.promise },
      handlers: options.handlers,
      async initialize() { return { protocolVersion: 1, agentCapabilities: {} }; },
      async newSession() { c.id = `session-${connections.length}`; return { sessionId: c.id, modes, models }; },
      getSessionState() { return { modes, models }; },
      prompt: (request: PromptRequest) => { const start = revision; return prompt(request, () => start); },
      promptWithMinUsageRev: (request: PromptRequest, _signal: AbortSignal | undefined, minimum: () => number) => prompt(request, minimum),
      getContextUsageRevision: () => revision,
      getFreshContextTokens: (_sid: string, minimum: number) => revision > minimum ? occupancy : undefined,
      async close() { if (!c.process.alive) return; c.process.alive = false; exit.resolve({ code: 0 }); },
    };
    connections.push(c);
    return c;
  }, "yolo");
  const run = async (messages: any[], id: string) => {
    const events: any[] = [];
    for await (const event of runtime.stream(model, { messages, tools: [] }, { sessionId: id }).stream) events.push(event);
    return events;
  };
  return { runtime, connections, run };
}

test("ACP compaction keeps a clean warm binding", async () => {
  const f = fixture();
  try {
    await f.run([user("A")], "clean");
    const binding: any = [...(f.runtime as any).resolvedBindings].find((item: any) => item.key === "sid:clean");
    f.connections[0].handlers.onUpdate({ sessionId: binding.session.sessionId,
      update: { sessionUpdate: "compaction_update", compactionId: "clean-1", status: "completed" } });
    assert.equal(binding.ompCompactionInvalidated, undefined);
    await f.run([user("A")], "clean");
    assert.equal(f.connections.length, 1, "a clean compaction must not retire the warm session");
  } finally { await f.runtime.close(); }
});

test("ACP compaction during pending work retires the binding before continuation", async () => {
  const f = fixture();
  try {
    await f.run([user("A")], "busy");
    const binding: any = [...(f.runtime as any).resolvedBindings].find((item: any) => item.key === "sid:busy");
    binding.pendingTools.set("tool-1", {
      invocation: { id: "tool-1", name: "read", arguments: {} },
      resolve() {},
    });
    f.connections[0].handlers.onUpdate({ sessionId: binding.session.sessionId,
      update: { sessionUpdate: "compaction_update", compactionId: "busy-1", status: "completed" } });
    assert.equal(binding.ompCompactionInvalidated, true);
    await f.run([user("A")], "busy");
    assert.equal(f.connections.length, 2, "the compacted pending binding must be replaced");
    assert.equal(f.connections[0].process.alive, false);
  } finally { await f.runtime.close(); }
});

function permissionResponse(message: { content: Array<{ id?: string }> }): ToolResultMessage {
  const id = message.content[0]?.id;
  assert.ok(id);
  return {
    role: "toolResult", toolName: PERMISSION_TOOL_NAME, toolCallId: id,
    content: [{ type: "text", text: "approved" }], isError: false, timestamp: 2,
    details: { kind: PERMISSION_RESULT_KIND, requestId: id, optionId: "allow", cancelled: false },
  };
}

for (const occupancy of [undefined, 62_000]) {
  test(`parked ACP continuation ${occupancy === undefined ? "rejects stale" : "accepts fresh"} final occupancy`, async () => {
    const f = fixture([55_000, undefined, occupancy]);
    const messages: Context["messages"] = [user("A")];
    const warm = () => f.runtime.hasWarmServerManagedContext("main", model.id, process.cwd(), "yolo");
    try {
      const first = (await f.run(messages, "main")).find(event => event.type === "done")?.message;
      assert.equal(first?.stopReason, "toolUse");
      assert.equal(first.usage.contextTokens, 55_000);
      assert.equal(first.usage.contextTokensSource, "server");
      assert.equal(warm(), true);

      messages.push(first, permissionResponse(first));
      const second = (await f.run(messages, "main")).find(event => event.type === "done")?.message;
      assert.equal(second?.stopReason, "toolUse");
      assert.equal(second.usage.contextTokens, undefined, "the second yield cannot reuse the first yield's update");
      assert.equal(warm(), false);

      messages.push(second, permissionResponse(second));
      const end = (await f.run(messages, "main")).find(event => event.type === "done")?.message;
      assert.equal(end?.stopReason, "stop");
      assert.equal(end.usage.contextTokensSource, occupancy === undefined ? "estimate" : "server");
      if (occupancy !== undefined) assert.equal(end.usage.contextTokens, occupancy);
      assert.equal(warm(), occupancy !== undefined);
    } finally { await f.runtime.close(); }
  });
}
