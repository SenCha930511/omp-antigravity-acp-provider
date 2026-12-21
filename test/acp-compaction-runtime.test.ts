import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import type { PromptRequest } from "@agentclientprotocol/sdk";
import type { AssistantMessageEvent, Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../extension/runtime.mjs";

const model = {
  id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524_288, maxTokens: 32_000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

function fixture(usagePlan?: readonly (number | undefined)[], routing?: "legacy" | "append" | "reject-refresh") {
  const connections: any[] = [];
  const requests: PromptRequest[] = [];
  const resumes: string[] = [];
  const installed: string[] = [];
  const sessions: string[] = [];
  const store = {
    async get() {},
    async save(_record: { ompInFlight: boolean }) {},
    async remove() {},
  };
  const runtime = new AntigravityRuntime((options: any) => {
    const exit = Promise.withResolvers<any>();
    let revision = 0;
    let occupancy: number | undefined;
    async function prompt(request: PromptRequest, minUsageRevision: () => number) {
      requests.push(request);
      for (const [boundary, tokens] of (usagePlan ?? []).entries()) {
        if (tokens !== undefined) { occupancy = tokens; revision++; }
        if (boundary < usagePlan!.length - 1) {
          const result = await options.handlers.onPermission({
            sessionId: request.sessionId,
            toolCall: { toolCallId: `ask-${boundary}`, title: "Confirm offline action" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
          c.permissionOutcome = result.outcome.outcome;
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
      toolRouting: routing && routing !== "legacy" ? { channel: "system-append", nativeTools: "prefer" } : undefined,
      setOmpSystemInstructions(text: string) { installed.push(text); },
      setOmpDeferSystemPromptToResume() {},
      async initialize() {
        if (!routing) return { protocolVersion: 1, agentCapabilities: {} };
        return {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.27" },
          agentCapabilities: {
            promptCapabilities: { embeddedContext: true },
            ...(routing === "legacy" ? {} : {
              sessionCapabilities: { resume: {} },
              _meta: { antigravity: { systemPrompt: { append: true } } },
            }),
          },
        };
      },
      async newSession() {
        c.id = `session-${sessions.length + 1}`;
        sessions.push(c.id);
        return { sessionId: c.id, modes, models };
      },
      async resumeSession(id: string) {
        resumes.push(id);
        if (routing === "reject-refresh" && resumes.length > 1) throw new Error("refresh refused");
        return { modes, models };
      },
      getSessionState() { return { modes, models }; },
      prompt: (request: PromptRequest) => { const start = revision; return prompt(request, () => start); },
      promptWithMinUsageRev: (request: PromptRequest, _signal: AbortSignal | undefined, minimum: () => number) => prompt(request, minimum),
      getContextUsageRevision: () => revision,
      getFreshContextTokens: (_sid: string, minimum: number) => revision > minimum ? occupancy : undefined,
      async close() { if (!c.process.alive) return; c.process.alive = false; exit.resolve({ code: 0 }); },
    };
    connections.push(c);
    return c;
  }, "yolo", routing ? store : undefined);
  const run = async (messages: Context["messages"], id: string, systemPrompt?: string, parentSessionId?: string) => {
    const events: AssistantMessageEvent[] = [];
    for await (const event of runtime.stream(model, { messages, tools: [], systemPrompt }, { sessionId: id, parentSessionId }).stream) events.push(event);
    await tick();
    return events;
  };
  const compact = (compactionId: string, status = "completed") => {
    const c = connections.at(-1);
    c.handlers.onUpdate({ sessionId: c.id, update: { sessionUpdate: "compaction_update", compactionId, status } });
  };
  return { runtime, connections, run, compact, requests, resumes, installed, sessions, store };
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

const policy = "KEEP_THIS_POLICY";

function instructionResources(request: PromptRequest) {
  return request.prompt.flatMap(block => block.type === "resource" &&
    block.resource.uri === "urn:omp:antigravity-acp:instructions" && "text" in block.resource ? [block.resource.text] : []);
}

function answer(events: AssistantMessageEvent[]) {
  const message = events.find(event => event.type === "done")?.message;
  assert.ok(message, events.find(event => event.type === "error")?.error.errorMessage);
  assert.equal(message.stopReason, "stop");
  return message;
}

for (const routing of ["append", "legacy", "reject-refresh"] as const) {
  test(`completed compaction refreshes ${routing} instructions once without replacing the session`, async () => {
    const f = fixture(undefined, routing);
    try {
      const history: Context["messages"] = [user("A")];
      const first = answer(await f.run(history, "main", policy));
      const initialResumes = f.resumes.length;
      const initialInstalls = f.installed.length;
      f.compact("one");
      history.push(first, user("B"));
      const second = answer(await f.run(history, "main", policy));
      const refreshes = routing === "legacy" ? [] : [f.sessions[0]];
      assert.deepEqual(f.resumes.slice(initialResumes), refreshes);
      assert.deepEqual(f.installed.slice(initialInstalls), refreshes.map(() => policy));
      const resources = instructionResources(f.requests[1]!);
      if (routing === "append") assert.deepEqual(resources, []);
      else {
        assert.equal(resources.length, 1);
        assert.match(resources[0]!, /KEEP_THIS_POLICY/);
        if (routing === "reject-refresh") assert.equal(resources[0], `# OMP session instructions\n\n${policy}`);
      }
      history.push(second, user("C"));
      answer(await f.run(history, "main", policy));
      assert.equal(f.sessions.length, 1);
      assert.deepEqual(f.requests.map(request => request.sessionId), Array(3).fill(f.sessions[0]));
      assert.deepEqual(f.resumes.slice(initialResumes), refreshes);
      assert.deepEqual(instructionResources(f.requests[2]!), []);
    } finally { await f.runtime.close(); }
  });
}

test("non-completing compaction updates and summary chunks do not refresh instructions", async () => {
  const f = fixture(undefined, "append");
  try {
    const first = answer(await f.run([user("A")], "main", policy));
    for (const status of ["in_progress", "failed", "cancelled"]) f.compact(status, status);
    f.connections[0].handlers.onUpdate({ sessionId: f.sessions[0],
      update: { sessionUpdate: "compaction_summary_chunk", compactionId: "summary", content: { type: "text", text: "summary" } } });
    answer(await f.run([user("A"), first, user("B")], "main", policy));
    assert.equal(f.sessions.length, 1);
    assert.deepEqual(f.resumes, [f.sessions[0]], "only the creation resume is needed");
    assert.deepEqual(instructionResources(f.requests[1]!), []);
  } finally { await f.runtime.close(); }
});

test("a second completion during checkpoint save survives admission and a failed retry save", async () => {
  const f = fixture(undefined, "legacy");
  try {
    const history: Context["messages"] = [user("A")];
    const first = answer(await f.run(history, "main", policy));
    history.push(first, user("B"));
    f.compact("one");
    let dispatches = 0;
    f.store.save = async record => {
      if (!record.ompInFlight) return;
      dispatches++;
      await tick();
      if (dispatches === 1) f.compact("two");
      if (dispatches === 2) throw new Error("checkpoint save failed");
    };
    const second = answer(await f.run(history, "main", policy));
    assert.match(instructionResources(f.requests[1]!)[0]!, /KEEP_THIS_POLICY/);
    history.push(second, user("C"));
    const failed = await f.run(history, "main", policy);
    assert.match(failed.find(event => event.type === "error")?.error.errorMessage ?? "", /checkpoint save failed/);
    assert.equal(f.requests.length, 2, "the failed attempt must not send a prompt");
    const retried = answer(await f.run(history, "main", policy));
    assert.match(instructionResources(f.requests[2]!)[0]!, /KEEP_THIS_POLICY/);
    answer(await f.run([...history, retried, user("D")], "main", policy));
    assert.deepEqual(instructionResources(f.requests[3]!), []);
    assert.equal(f.sessions.length, 1);
  } finally { await f.runtime.close(); }
});

test("a compacted /btw shadow re-applies its instructions only on the next delta", async () => {
  const f = fixture(undefined, "append");
  try {
    const id = "owner:side:conversation:btw:wire:0";
    const main = user("MAIN_HISTORY");
    answer(await f.run([main, user("SIDE_A")], id, policy, "owner"));
    f.compact("side");
    answer(await f.run([main, user("SIDE_B")], id, policy, "owner"));
    answer(await f.run([main, user("SIDE_C")], id, policy, "owner"));
    assert.equal(f.sessions.length, 1);
    assert.deepEqual(f.resumes, []);
    assert.deepEqual(f.requests.map(instructionResources), [[], [`# OMP session instructions\n\n${policy}`], []]);
    assert.doesNotMatch(JSON.stringify(f.requests.slice(1)), /MAIN_HISTORY/);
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

test("an invalid history cannot grant a parked permission or leave it waiting", async () => {
  const f = fixture([55_000, undefined]);
  try {
    const messages = [user("A")];
    const first = (await f.run(messages, "main")).find(event => event.type === "done")?.message;
    assert.equal(first?.stopReason, "toolUse");
    const approval = permissionResponse(first);
    const invalid = { ...approval, content: [{ type: "unknown" }] } as unknown as ToolResultMessage;
    const events = await f.run([...messages, first, invalid], "main");
    assert.match(events.find(event => event.type === "error")?.error.errorMessage ?? "", /message.*block/i);
    assert.equal(f.connections[0].permissionOutcome, "cancelled");
    assert.equal(f.requests.length, 1);
  } finally { await f.runtime.close(); }
});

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
