import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { McpServer, PromptRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk/unstable";
import type { AssistantMessageEvent, Context } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";
import type { AntigravityAcpConnection, AntigravityConnectionHandlers } from "../extension/runtime/acp/connection.ts";
import { AntigravityRuntime, type OmpStreamOptions } from "../extension/runtime/runtime.ts";
import { model, user } from "./fixtures/fork-runtime.ts";

const extract = {
  name: "record.item", description: "Report the identified item.",
  parameters: Type.Object({ item: Type.Object({ label: Type.String(), counts: Type.Array(Type.Number()) }) }),
};
const context: Context = {
  messages: [user("SOURCE"), { role: "system", content: "Use the supplied schema.", toolsAdded: [extract], timestamp: 2 }, user("REPORT")],
};
const sessionId = "one-off";
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: model.name }] };

interface Peer {
  handlers: AntigravityConnectionHandlers;
  signal?: AbortSignal;
  servers: McpServer[];
  prompt: PromptRequest["prompt"];
}

// The ACP peer runs in memory so it can wait for the actual HTTP MCP responses
// before acknowledging cancellation. A premature connection close is observable.
function fixture(t: TestContext, respond: (peer: Peer) => Promise<void>, seed?: (peer: Peer) => void) {
  const prompts: Peer[] = [];
  const discarded: string[] = [];
  let holds = 0;
  let closedDuringPrompt = false;
  const runtime = new AntigravityRuntime(({ handlers }) => {
    const exit = Promise.withResolvers<void>();
    const process = { alive: true, exited: exit.promise };
    let servers: McpServer[] = [];
    let active = false;
    return {
      process,
      async initialize() {
        return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { embeddedContext: true } } };
      },
      async newSession(_cwd: string, _signal: AbortSignal, mcp: McpServer[]) {
        servers = mcp;
        return { sessionId, modes, models };
      },
      getSessionState() { return { modes, models }; },
      holdPromptWatchdog() { holds++; return () => { holds--; }; },
      async prompt({ prompt }: PromptRequest, signal?: AbortSignal) {
        const peer = { handlers: handlers!, signal, servers, prompt };
        prompts.push(peer);
        active = true;
        try {
          if (seed && JSON.stringify(prompt).includes("Reply only with: OK")) {
            seed(peer);
            await handlers!.onUpdate!({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } });
            return { stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 2, thoughtTokens: 1, totalTokens: 13 } };
          }
          await respond(peer);
          await handlers!.onUpdate!({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TEXT" } } });
          return { stopReason: signal?.aborted ? "cancelled" : "end_turn" };
        } finally { active = false; }
      },
      async discardSession(id: string) { discarded.push(id); },
      async close() {
        closedDuringPrompt ||= active;
        process.alive = false;
        exit.resolve();
      },
    } as unknown as AntigravityAcpConnection;
  });
  t.after(() => runtime.close());
  async function run(input: Context, options: OmpStreamOptions = {}, onEvent?: (event: AssistantMessageEvent) => void) {
    const events: AssistantMessageEvent[] = [];
    for await (const event of runtime.stream(model, input, { ...options, oneOff: true }).stream) {
      events.push(event);
      onEvent?.(event);
    }
    await runtime.close();
    assert.equal(closedDuringPrompt, false, "the request owner must let prompt cancellation drain before closing the connection");
    assert.equal(holds, 0, "all MCP watchdog holds must be released");
    assert.deepEqual(discarded, [sessionId]);
    if (!seed) assert.equal(prompts.length, 1, "a one-off answer must not trigger another prompt");
    const terminals = events.filter(e => e.type === "done" || e.type === "error");
    assert.equal(terminals.length, 1);
    return { events, terminal: terminals[0]!, peer: prompts[0]! };
  }
  return run;
}

async function withBridge(servers: McpServer[], use: (client: Client) => Promise<void>) {
  const bridge = servers.find(server => server.name === "pi-bridge");
  assert.ok(bridge && "url" in bridge);
  const client = new Client({ name: "one-off-peer", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), {
      requestInit: { headers: Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value])) },
    }));
    await use(client);
  } finally { await client.close(); }
}

for (const cancel of ["before batch", "after batch", "internal only"] as const) {
  test(`oneOff releases real MCP calls without tool results: ${cancel}`, { timeout: 5000 }, async t => {
    const controller = new AbortController();
    const inputs = [{ item: { label: "甲", counts: [11, 21] } }, { item: { label: "乙", counts: [13, 34] } }];
    const batch = cancel === "before batch" ? inputs.slice(0, 1) : inputs;
    let results: unknown[] = [];
    const run = fixture(t, async ({ servers }) => withBridge(servers, async client => {
      const calls = await Promise.all(batch.map(args => client.callTool({ name: "omp_record_item", arguments: args })));
      results = calls.map(call => call.isError);
    }));
    const { terminal, events, peer } = await run(context, { signal: controller.signal, toolChoice: "required" }, event => {
      if (cancel === "before batch" && event.type === "toolcall_end") controller.abort();
      if (cancel === "after batch" && event.type === "done") controller.abort(new Error("late cancellation"));
    });
    assert.deepEqual(peer.servers.map(server => server.name), ["pi-bridge"]);
    assert.equal(peer.signal?.aborted, true);
    assert.notEqual(peer.signal?.reason?.name, "AbortError", "oneOff cancellation must not request steering");
    assert.deepEqual(results, batch.map(() => true), "the bridge must not claim to have executed a tool");
    const calls = events.filter(e => e.type === "toolcall_end").map(e => e.toolCall);
    assert.deepEqual(calls.map(c => c.name), batch.map(() => "record.item"));
    assert.deepEqual(new Set(calls.map(c => c.arguments)), new Set(batch));
    if (cancel === "before batch") {
      assert.equal(terminal.type, "error");
      assert.equal(terminal.reason, "aborted");
      assert.deepEqual(terminal.error.content, calls, "an aborted batch must not collect later text");
    } else {
      assert.equal(terminal.type, "done");
      assert.equal(terminal.reason, "toolUse");
      assert.deepEqual(terminal.message.content, calls, "late model text must not mutate a delivered tool answer");
    }
  });
}

test("cancelling a hidden oneOff input step ends the stream without exposing the acknowledgement", { timeout: 3000 }, async t => {
  const controller = new AbortController();
  let cancelled = false;
  const run = fixture(t, async () => assert.fail("cancelled input must not reach the final prompt"), peer => {
    controller.abort();
    cancelled = peer.signal?.aborted === true;
  });
  const { terminal, events } = await run({ messages: [user("x".repeat(220_000))] }, { signal: controller.signal });
  assert.equal(cancelled, true);
  assert.deepEqual(events.map(e => e.type), ["error"]);
  assert.equal(terminal.reason, "aborted");
});

test("a oneOff tool answer includes the completed hidden input steps in its usage", { timeout: 5000 }, async t => {
  let steps = 0;
  const run = fixture(t, async ({ servers }) => withBridge(servers, async client => {
    await client.callTool({ name: "omp_record_item", arguments: { item: { label: "answer", counts: [1] } } });
  }), () => { steps++; });
  const { terminal } = await run({ messages: [user("x".repeat(220_000))], tools: [extract] });
  assert.ok(steps > 0);
  assert.equal(terminal.type, "done");
  assert.equal(terminal.reason, "toolUse");
  assert.equal(terminal.message.usage.input, 11 * steps);
  assert.equal(terminal.message.usage.output, 2 * steps);
  assert.equal(terminal.message.usage.reasoning, steps);
  assert.equal(terminal.message.usage.totalTokens, 13 * steps);
});

test("oneOff accepts text instead of inventing structured output from ACP activity or invalid MCP arguments", async t => {
  let invalid: unknown;
  const run = fixture(t, async ({ handlers, servers }) => {
    await handlers.onUpdate!({ sessionId, update: { sessionUpdate: "tool_call", toolCallId: "status", title: "record.item", status: "pending" } });
    await withBridge(servers, async client => {
      invalid = (await client.callTool({ name: "omp_record_item", arguments: { item: { counts: [] } } })).isError;
    });
  });
  const { terminal, peer } = await run(context, { toolChoice: { type: "tool", name: extract.name } });
  assert.equal(invalid, true);
  assert.equal(terminal.type, "done");
  assert.equal(terminal.reason, "stop");
  assert.deepEqual(terminal.message.content, [{ type: "text", text: "TEXT" }]);
  const payload = JSON.stringify(peer.prompt);
  assert.match(payload, /SOURCE/);
  assert.match(payload, /REPORT/);
  assert.match(payload, /omp_/);
  assert.doesNotMatch(payload, /plain text only|omp_task|wait mechanism/i);
});

test("oneOff declines ACP permission without prompting OMP and prohibits tools in a text-only request", async t => {
  let decision: RequestPermissionResponse | undefined;
  const run = fixture(t, async ({ handlers }) => {
    decision = await handlers.onPermission!({ sessionId, toolCall: { toolCallId: "native", title: "read" },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] });
  });
  const { terminal, peer } = await run({ tools: [extract], messages: [
    user("NOTE"), { role: "system", content: "", toolsRemoved: [{ name: extract.name }], timestamp: 2 }, user("SUMMARIZE"),
  ] });
  assert.deepEqual(decision, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(peer.servers, []);
  assert.equal(terminal.type, "done");
  assert.equal(terminal.reason, "stop");
  assert.deepEqual(terminal.message.content, [{ type: "text", text: "TEXT" }]);
  assert.match(JSON.stringify(peer.prompt), /plain text only/i);
  assert.doesNotMatch(JSON.stringify(peer.prompt), /omp_task|new tool calls/i);
});
