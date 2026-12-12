import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { Diagnostics, instrumentRuntime } from "../extension/diagnostics.ts";
import type { AntigravityModel } from "../extension/runtime/models.ts";
import { AcpSessionStore, AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../extension/runtime.mjs";

const model: AntigravityModel = { id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
type ContinuationKind = "tools" | "permission";
type Action = "plain" | ContinuationKind | "fail" | "empty" | ContinuationKind[];
interface CheckpointGate {
  entered: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
}
const checkpointGate = (): CheckpointGate => ({
  entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(),
});

const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: {} } };
const writeTool = { name: "write", description: "Write", parameters: { type: "object", properties: {} } };
const policy = (...toolsAdded: (typeof readTool)[]) => ({ role: "system", content: "CORE_POLICY", toolsAdded, timestamp: 1 });
const removeRead = { role: "system", content: "", toolsRemoved: [{ name: "read" }], timestamp: 2 };
const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
const pictures = () => ({ ...user(""), content: [image("b2xk"), image("a2VwdA==")] });
interface FixtureRead {
  role: "toolResult";
  toolName: string;
  toolCallId: string;
  isError: boolean;
  timestamp: number;
  content: { type: "text"; text: string }[];
  prunedAt?: number;
}
const oldRead = (): FixtureRead => ({
  role: "toolResult", toolName: "read", toolCallId: "old-read", isError: false, timestamp: 2,
  content: [{ type: "text", text: "OLD_READ_OUTPUT" }],
});
function prune(result: FixtureRead) {
  result.content = [{ type: "text", text: "[Pruned]" }];
  result.prunedAt = 1;
}

function fixture(leaseStore?: Pick<AcpSessionStore, "acquireSessionLease">, { mcpHttp = false } = {}) {
  const saved = new Map<string, any>(), connections: any[] = [], runtimes: any[] = [], actions: Action[] = [];
  const keepAlive = setTimeout(() => {}, 10_000);
  const seenInFlight = new Set<string>();
  let failSave: "none" | "before" | "terminal" | "in-flight" | "after-in-flight" = "none", failRemove = false;
  let failResume = false, failNewSession = false;
  let dispatchGate: CheckpointGate | undefined, completionGate: CheckpointGate | undefined;
  let retirementGate: CheckpointGate | undefined, promptGate: CheckpointGate | undefined;
  const store = {
    ...(leaseStore ? { acquireSessionLease: leaseStore.acquireSessionLease.bind(leaseStore) } : {}),
    async get(id: string) { return structuredClone(saved.get(id)); },
    async save(record: Parameters<AcpSessionStore["save"]>[0]) {
      if (failSave === "before" || (failSave === "in-flight" && record.ompInFlight) ||
          (failSave === "terminal" && !record.ompInFlight && record.messageCount > 1)) {
        if (failSave === "in-flight") failSave = "none";
        throw new Error("synthetic checkpoint failure");
      }
      if (record.ompInFlight) seenInFlight.add(record.piSessionId);
      if (completionGate && !record.ompInFlight && seenInFlight.has(record.piSessionId) &&
          record.messageCount > 0 && record.expectedAssistantFingerprint) {
        const gate = completionGate; gate.entered.resolve(); await gate.release.promise;
        if (completionGate === gate) completionGate = undefined;
      }
      saved.set(record.piSessionId, structuredClone(record));
      if (record.ompInFlight && dispatchGate) {
        const gate = dispatchGate; gate.entered.resolve(); await gate.release.promise;
        if (dispatchGate === gate) dispatchGate = undefined;
      }
      if (failSave === "after-in-flight" && record.ompInFlight) {
        failSave = "none";
        throw new Error("synthetic failure after checkpoint replacement");
      }
    },
    async remove(id: string) { if (failRemove) throw new Error("synthetic read-only store"); saved.delete(id); },
    async removeIfMatches(id: string, acpId: string) {
      if (saved.get(id)?.acpSessionId !== acpId) return false;
      await this.remove(id); return true;
    },
  };
  function create() {
    let runtime: any;
    runtime = new AntigravityRuntime((options: any) => {
      const exit = Promise.withResolvers<any>(), closed = Promise.withResolvers<any>();
      void closed.promise.catch(() => {});
      const c: any = { process: { alive: true, exited: exit.promise }, prompts: [], resumed: [], seenCheckpoints: [], ignoreClose: false,
        forceExit() { c.process.alive = false; closed.reject(new Error("synthetic transport closed")); exit.resolve({ code: 0 }); },
        async initialize() { return { protocolVersion: 1, agentCapabilities: {
          promptCapabilities: { embeddedContext: true, image: true }, sessionCapabilities: { resume: {} },
          ...(mcpHttp ? { mcpCapabilities: { http: true } } : {}) } }; },
        async newSession() {
          if (failNewSession) { failNewSession = false; throw new Error("synthetic new-session failure"); }
          c.id = randomUUID(); return { sessionId: c.id, modes, models };
        },
        async resumeSession(id: string) {
          if (failResume) { failResume = false; throw new Error("synthetic resume failure"); }
          c.id = id; c.resumed.push(id); return { modes, models };
        },
        getSessionState() { return { modes, models }; }, holdPromptWatchdog() { return () => {}; },
        async setModel(_sessionId: string, nextModel: string) { c.modelId = nextModel; },
        async retireForReplacement() {
          if (retirementGate) {
            const gate = retirementGate; gate.entered.resolve(); await gate.release.promise;
            if (retirementGate === gate) retirementGate = undefined;
          }
        },
        async prompt(request: any) {
          c.prompts.push(structuredClone(request));
          c.seenCheckpoints.push(structuredClone(saved.get("chat")));
          if (promptGate) {
            const gate = promptGate;
            gate.entered.resolve();
            await Promise.race([gate.release.promise, closed.promise]);
            if (promptGate === gate) promptGate = undefined;
          }
          const action = actions.shift() ?? "plain";
          const binding = [...runtime.resolvedBindings].find((b: any) => b.session.sessionId === c.id) as any;
          const steps = Array.isArray(action) ? action : [action];
          for (const [index, step] of steps.entries()) {
            if (step === "tools") {
              await Promise.race([Promise.all(["one", "two"].map(id => runtime.requestPiTool(binding,
                { id: Array.isArray(action) ? `${index}-${id}` : id, name: "read", arguments: {} }))), closed.promise]);
            } else if (step === "permission") {
              await Promise.race([runtime.requestPermission(binding, { sessionId: c.id,
                toolCall: { toolCallId: "permit", title: "Allow fixture" },
                options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }), closed.promise]);
            }
          }
          // A hidden seed step only acknowledges; the final prompt answers.
          const seedStep = request.prompt.filter((block: any) => block.type === "text")
            .at(-1)?.text?.endsWith("Reply only with: OK") === true;
          if (action !== "empty") options.handlers.onUpdate({ sessionId: c.id,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: seedStep ? "OK" : "ANSWER" } } });
          if (action === "fail") throw new Error("synthetic prompt failure after output");
          return { stopReason: "end_turn" };
        },
        async close() {
          if (!c.process.alive || c.ignoreClose) return;
          c.forceExit();
        },
      };
      connections.push(c); return c;
    }, "yolo", store);
    runtimes.push(runtime); return runtime;
  }
  async function run(runtime: AntigravityRuntime, messages: unknown[], settle = true, tools: unknown[] = [],
    id = "chat", systemPrompt?: string, selectedModel = model) {
    const events: AssistantMessageEvent[] = [];
    // Fixtures include legacy transcript shapes that the runtime normalizes.
    const context = { messages, systemPrompt, tools } as Parameters<AntigravityRuntime["stream"]>[1];
    for await (const event of runtime.stream(selectedModel, context, { sessionId: id }).stream) {
      events.push(structuredClone(event));
    }
    if (settle) await tick();
    return events;
  }
  const reply = (events: any[]) => events.find(e => e.type === "done")?.message;
  async function assertWarmFollowUp(runtime: AntigravityRuntime, messages: unknown[], answer: AssistantMessage) {
    const next = await run(runtime, [...messages, answer, user("WARM_NEXT")]);
    assert.equal(reply(next)?.stopReason, "stop");
    assert.equal(connections.length, 1);
    assert.equal(connections[0].prompts.length, 2);
    const request = JSON.stringify(connections[0].prompts[1].prompt);
    assert.match(request, /WARM_NEXT/);
    assert.doesNotMatch(request, /OLD_QUESTION|OLD_READ_OUTPUT|\[Pruned\]/);
  }
  const results = (kind: "tools" | "permission", message: any) => kind === "tools"
    ? message.content.filter((block: any) => block.type === "toolCall").map((block: any) => ({ role: "toolResult", toolName: "read", toolCallId: block.id,
        content: [{ type: "text", text: "RESULT" }], timestamp: 2 }))
    : [{ role: "toolResult", toolName: PERMISSION_TOOL_NAME, toolCallId: message.content[0].id, content: [],
        details: { kind: PERMISSION_RESULT_KIND, requestId: message.content[0].id, optionId: "allow", cancelled: false }, timestamp: 2 }];
  return { saved, connections, actions, create, run, reply, results, assertWarmFollowUp,
    blockDispatch() { return dispatchGate = checkpointGate(); },
    blockCompletion() { return completionGate = checkpointGate(); },
    blockRetirement() { return retirementGate = checkpointGate(); },
    blockPrompt() { return promptGate = checkpointGate(); },
    failNextResume() { failResume = true; },
    failNextNewSession() { failNewSession = true; },
    setFailure(save: typeof failSave, remove = false) { failSave = save; failRemove = remove; },
    async close() {
      for (const gate of [dispatchGate, completionGate, retirementGate, promptGate]) gate?.release.resolve();
      failSave = "none"; failRemove = false; clearTimeout(keepAlive);
      for (const r of runtimes) await r.close();
    },
  };
}

function assertDuplicate(events: AssistantMessageEvent[], message = /already processed/i) {
  assert.equal(events.filter(e => e.type === "done").length, 0, "the duplicate must not complete a second turn");
  assert.match(events.find(e => e.type === "error")?.error.errorMessage ?? "", message);
}

test("a parked permission resumes on the same prompt after OMP prunes an older tool result", async () => {
  const f = fixture();
  try {
    const runtime = f.create();
    const result = { role: "toolResult", toolName: "read", toolCallId: "old-read", prunedAt: undefined as number | undefined,
      timestamp: 2, content: [{ type: "text", text: "OLD_READ_OUTPUT" }] };
    const history = [user("OLD_QUESTION"), result, user("REQUEST_NEEDING_PERMISSION")];
    f.actions.push("permission");
    const partial = f.reply(await f.run(runtime, history));
    assert.equal(partial.stopReason, "toolUse");
    result.content = [{ type: "text", text: "PRUNED_OUTPUT" }];
    result.prunedAt = 1;
    const final = f.reply(await f.run(runtime, [...history, partial, ...f.results("permission", partial)]));
    assert.equal(final.stopReason, "stop");
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
  } finally { await f.close(); }
});

for (const rewrite of ["system delta", "pruned copy"]) {
  test(`a parked permission rejects a duplicate carrying a ${rewrite} and still accepts the real result`, async () => {
    const f = fixture();
    try {
      const r = f.create(), result = oldRead();
      const history = [policy(readTool, writeTool), user("OLD_QUESTION"), result, user("NEEDS_PERMISSION")];
      f.actions.push("permission");
      const partial = f.reply(await f.run(r, history));
      assert.equal(partial?.stopReason, "toolUse");

      const copy = structuredClone(result);
      prune(copy);
      const duplicate = rewrite === "system delta" ? [...history, removeRead] : history.map(message => message === result ? copy : message);
      const rejected = await f.run(r, duplicate);
      const final = f.reply(await f.run(r, [...history, partial, ...f.results("permission", partial)]));

      assertDuplicate(rejected, /already in progress/i);
      assert.equal(final?.stopReason, "stop");
      assert.equal(f.connections.length, 1);
      assert.equal(f.connections[0].prompts.length, 1);
    } finally { await f.close(); }
  });
}

test("separate runtimes cannot restore the same session until its owner closes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lease-runtime-"));
  const f = fixture(new AcpSessionStore(path.join(root, "sessions.json")));
  try {
    const a = f.create(), b = f.create(), first = user("FIRST");
    const answer = f.reply(await f.run(a, [first]));
    const id = f.connections[0].id;
    const blocked = await f.run(b, [first, answer, user("NEXT")]);
    assert.match(blocked.find(e => e.type === "error")?.error.errorMessage, /already open/);
    assert.equal(f.connections.at(-1).prompts.length, 0);
    assert.equal(f.saved.get("chat").acpSessionId, id);
    await a.close();
    assert.equal(f.reply(await f.run(b, [first, answer, user("NEXT")]))?.stopReason, "stop");
    assert.deepEqual(f.connections.at(-1).resumed, [id]);
  } finally { await f.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("lost session ownership closes an active prompt without saving a clean checkpoint", async () => {
  let compromise: () => void = () => {};
  const f = fixture({ async acquireSessionLease(_id: string, callback: () => void) { compromise = callback; return async () => {}; } });
  try {
    const r = f.create(); f.actions.push("tools");
    assert.equal(f.reply(await f.run(r, [user("WAIT_FOR_TOOLS")]))?.stopReason, "toolUse");
    assert.equal(f.saved.get("chat").ompInFlight, true);
    compromise();
    await tick(); await tick();
    assert.equal(f.connections[0].process.alive, false);
    assert.notEqual(f.saved.get("chat")?.ompInFlight, false);
  } finally { await f.close(); }
});

test("a timed-out close keeps ownership until the actual ACP process exits", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lease-exit-"));
  const f = fixture(new AcpSessionStore(path.join(root, "sessions.json")));
  let connection: any;
  try {
    const a = f.create(), b = f.create(), first = user("FIRST");
    const answer = f.reply(await f.run(a, [first]));
    connection = f.connections[0]; connection.ignoreClose = true;
    await a.close();
    const blocked = await f.run(b, [first, answer, user("NEXT")]);
    assert.match(blocked.find(e => e.type === "error")?.error.errorMessage, /already open/);
    connection.forceExit();
    await tick(); await tick();
    assert.equal(f.reply(await f.run(b, [first, answer, user("NEXT")]))?.stopReason, "stop");
  } finally { if (connection?.process.alive) connection.forceExit(); await f.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("ownership remains held while a retired binding removes its old mapping", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lease-retirement-"));
  const f = fixture(new AcpSessionStore(path.join(root, "sessions.json")));
  try {
    const a = f.create(), b = f.create(), first = user("FIRST");
    const answer = f.reply(await f.run(a, [first]));
    answer.content = [{ type: "text", text: "EDITED" }];
    const next = [first, answer, user("NEXT")], gate = f.blockRetirement();
    const rebuilding = f.run(a, next);
    await gate.entered.promise;
    await tick();
    const blocked = await f.run(b, next);
    assert.match(blocked.find(e => e.type === "error")?.error.errorMessage, /already open/);
    gate.release.resolve();
    await rebuilding;
  } finally { await f.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("compaction or reconstructed history handoff waits for process exit and succeeds without lease error", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lease-reconstruct-"));
  const f = fixture(new AcpSessionStore(path.join(root, "sessions.json")));
  try {
    const r = f.create(), first = user("FIRST");
    const answer = f.reply(await f.run(r, [first]));
    assert.equal(answer?.stopReason, "stop");

    f.connections[0].close = async function() {
      setTimeout(() => { this.forceExit(); }, 15);
    };

    const compacted = [user("Summary: previous conversation. COMPACT_DONE.")];
    const events = await f.run(r, compacted);
    const err = events.find((e: any) => e.type === "error");
    assert.equal(err, undefined, "Compaction reconstruction must not fail with already open lease error");
    assert.equal(f.reply(events)?.stopReason, "stop");
  } finally { await f.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("dispatch persists an in-flight marker and completed turns clear it before warm restoration", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST");
    const answer = f.reply(await f.run(r, [first]));
    assert.equal(f.connections[0].seenCheckpoints[0]?.ompInFlight, true);
    assert.equal(f.saved.get("chat").ompCheckpointVersion, 1);
    assert.equal(f.saved.get("chat").ompInFlight, false);
    const id = f.connections[0].id;
    await r.close();
    await f.run(f.create(), [first, answer, user("NEXT")]);
    assert.deepEqual(f.connections.at(-1).resumed, [id]);
  } finally { await f.close(); }
});

test("unknown prompt failures retire the binding and its mapping", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FAILED"); f.actions.push("fail");
    const events = await f.run(r, [first]);
    assert.ok(events.some(e => e.type === "error"));
    assert.equal(f.connections[0].process.alive, false);
    assert.equal(f.saved.has("chat"), false);
    await f.run(r, [first, events.find(e => e.type === "error").error, user("NEW")]);
    assert.deepEqual(f.connections.at(-1).resumed, []);
  } finally { await f.close(); }
});

test("failed terminal checkpoint plus failed removal never restores a remotely completed turn from an older boundary", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST"), answer = f.reply(await f.run(r, [first]));
    const id = f.connections[0].id;
    f.setFailure("terminal", true);
    const failed = await f.run(r, [first, answer, user("REMOTE_COMPLETED")]);
    assert.ok(failed.some(e => e.type === "error"));
    assert.equal(f.saved.get("chat").ompInFlight, true, "The durable marker must survive failed final save/removal");
    f.setFailure("none"); await r.close();
    await f.run(f.create(), [first, answer, user("REMOTE_COMPLETED"), failed.find(e => e.type === "error").error, user("NEW")]);
    assert.deepEqual(f.connections.at(-1).resumed, []);
    assert.notEqual(f.connections.at(-1).id, id);
  } finally { await f.close(); }
});

test("failed pre-dispatch checkpoint does not send a prompt or discard a known-good conversation", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST"), answer = f.reply(await f.run(r, [first]));
    f.setFailure("before");
    assert.ok((await f.run(r, [first, answer, user("NEXT")])).some(e => e.type === "error"));
    assert.equal(f.connections[0].prompts.length, 1);
    assert.equal(f.connections[0].process.alive, true);
    f.setFailure("none"); await f.run(r, [first, answer, user("NEXT")]);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 2);
  } finally { await f.close(); }
});

test("shutdown during the pre-dispatch checkpoint cannot send a late prompt", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockDispatch();
    const pending = f.run(r, [user("WAITING_FOR_CHECKPOINT")]);
    await gate.entered.promise;
    const closing = r.close(); await tick(); gate.release.resolve();
    assert.ok((await pending).some(e => e.type === "error")); await closing;
    assert.equal(f.connections[0].prompts.length, 0);
  } finally { await f.close(); }
});

test("concurrent identical user snapshots dispatch once without replacing the first response", async () => {
  const f = fixture();
  try {
    const r = f.create(), messages = [user("SAME_ADMITTED_REQUEST")];
    const [one, two] = await Promise.all([f.run(r, messages), f.run(r, messages)]);
    const events = [...one, ...two];
    assert.equal(events.filter(e => e.type === "done").length, 1);
    assert.match(events.find(e => e.type === "error")?.error.errorMessage, /already.*(?:processed|progress)/i);
    assert.equal(f.connections.reduce((sum, c) => sum + c.prompts.length, 0), 1);
  } finally { await f.close(); }
});

test("a duplicate arriving during a blocked checkpoint cannot fail the owner or send a second prompt", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockDispatch(), messages = [user("BLOCKED_DUPLICATE")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const duplicate = f.run(r, messages);
    gate.release.resolve();
    const [one, two] = await Promise.all([owner, duplicate]);
    assert.ok(one.some(e => e.type === "done"));
    assert.match(two.find(e => e.type === "error")?.error.errorMessage, /already.*(?:processed|progress)/i);
    assert.equal(f.connections.reduce((sum, c) => sum + c.prompts.length, 0), 1);
  } finally { await f.close(); }
});

test("queued duplicate rejects pruning that happens while waiting and the next turn stays warm", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), result = oldRead();
    const messages = [user("OLD_QUESTION"), result, user("QUEUED_DUP_REQUEST")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const duplicate = f.run(r, messages);
    await tick();
    prune(result);
    gate.release.resolve();

    const answer = f.reply(await owner);
    assert.equal(answer?.stopReason, "stop");
    assertDuplicate(await duplicate);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
    await f.assertWarmFollowUp(r, messages, answer);
  } finally { await f.close(); }
});

test("queued same-instruction tool removal rejects without changing the owner's tool projection", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), first = user("SYSTEM_DELTA_DUP");
    const messages = [policy(readTool, writeTool), first];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const [binding] = r.resolvedBindings;
    const { toolFingerprint } = binding;
    const omittedTools = structuredClone(binding.omittedTools);
    assert.deepEqual(omittedTools.map((tool: { name: string }) => tool.name), ["read", "write"]);
    const duplicate = f.run(r, [...messages, removeRead]);
    await tick();
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assertDuplicate(await duplicate);
    const [live] = r.resolvedBindings;
    assert.equal(live.toolFingerprint, toolFingerprint);
    assert.deepEqual(live.omittedTools, omittedTools);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
  } finally { await f.close(); }
});

test("a cloned pruned duplicate does not replace the accepted unpruned prefix", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), result = oldRead();
    const messages = [user("OLD_QUESTION"), result, user("CLONED_DUP_REQUEST")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const pruned = structuredClone(result);
    prune(pruned);
    const duplicate = f.run(r, [structuredClone(messages[0]), pruned, structuredClone(messages[2])]);
    await tick();
    gate.release.resolve();

    const answer = f.reply(await owner);
    assert.equal(answer?.stopReason, "stop");
    assertDuplicate(await duplicate);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
    await f.assertWarmFollowUp(r, messages, answer);
  } finally { await f.close(); }
});

test("queued duplicate rejects oldest-image eviction without sending another prompt", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), images = pictures();
    const messages = [images, user("IMAGE_DUP_REQUEST")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const duplicate = f.run(r, messages);
    await tick();
    images.content.shift();
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assertDuplicate(await duplicate);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
  } finally { await f.close(); }
});

test("queued duplicate rejects combined system delta, image eviction and tool-result pruning", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), images = pictures(), result = oldRead();
    const messages = [policy(readTool, writeTool), images, result, user("COMPOUND_DUP_REQUEST")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const duplicate = f.run(r, [...messages, removeRead]);
    await tick();
    images.content.shift();
    prune(result);
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assertDuplicate(await duplicate);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
  } finally { await f.close(); }
});

test("queued duplicates keep the completed prune proof after ACP exits", async t => {
  for (const restore of [false, true]) {
    await t.test(restore ? "after a restore fails before dispatch" : "without spawning a replacement", async () => {
      const f = fixture();
      try {
        const r = f.create(), gate = f.blockCompletion(), result = oldRead();
        const messages = [user("OLD_QUESTION"), result, user("EXIT_DUP_REQUEST")];
        const owner = f.run(r, messages);
        await gate.entered.promise;
        const [connection] = f.connections;
        let followUp;
        if (restore) {
          const [binding] = r.resolvedBindings;
          const answer = structuredClone(binding.writer.message);
          f.setFailure("in-flight");
          followUp = f.run(r, [...structuredClone(messages), answer, user("INTERVENING_NEXT")]);
        }
        const duplicate = f.run(r, messages);
        await tick();
        prune(result);
        connection.forceExit();
        gate.release.resolve();

        assert.equal(f.reply(await owner)?.stopReason, "stop");
        if (followUp) {
          const failed = await followUp;
          assert.match(failed.find(e => e.type === "error")?.error.errorMessage ?? "", /synthetic checkpoint failure/);
          assert.deepEqual(f.connections[1].resumed, [connection.id]);
          assert.equal(f.connections[1].prompts.length, 0);
        }
        assertDuplicate(await duplicate);
        assert.equal(f.connections.length, restore ? 2 : 1);
        assert.equal(connection.prompts.length, 1);
      } finally { await f.close(); }
    });
  }
});

test("a failed warm follow-up does not replace the completed prefix used to reject a queued duplicate", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), result = oldRead();
    const history = [user("OLD_QUESTION"), result, user("WARM_DUP_REQUEST")];
    // A silent owner leaves no assistant content to supply to the follow-up.
    f.actions.push("empty");
    const owner = f.run(r, history);
    await gate.entered.promise;
    const copy = structuredClone(result);
    prune(copy);
    f.setFailure("in-flight");
    const followUp = f.run(r, [history[0], copy, history[2], user("FAILED_WARM_NEXT")]);
    const duplicate = f.run(r, history);
    await tick();
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assert.match((await followUp).find(e => e.type === "error")?.error.errorMessage ?? "", /synthetic checkpoint failure/);
    assertDuplicate(await duplicate);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
  } finally { await f.close(); }
});

test("a failed write that replaced the saved checkpoint cannot leave an old queue admission proof", async () => {
  const f = fixture();
  try {
    const r = f.create(), completion = f.blockCompletion();
    const messages = [user("COMPLETED_BEFORE_FAILED_WRITE")];
    f.actions.push("empty");
    const owner = f.run(r, messages);
    await completion.entered.promise;
    const old = f.connections[0];
    const dispatch = f.blockDispatch();
    f.setFailure("after-in-flight");
    const followUp = f.run(r, [...messages, user("FAILED_AFTER_REPLACE")]);
    const waiter = f.run(r, messages);
    await tick();
    old.forceExit();
    completion.release.resolve();
    await dispatch.entered.promise;
    assert.equal(f.saved.get("chat").ompInFlight, true, "the store already replaced the clean record");
    const restored = f.connections[1];
    assert.deepEqual(restored.resumed, [old.id]);
    restored.forceExit();
    dispatch.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assert.match((await followUp).find(e => e.type === "error")?.error.errorMessage ?? "", /failure after checkpoint replacement/);
    assert.equal(restored.prompts.length, 0);
    assert.equal(f.reply(await waiter)?.stopReason, "stop");
    assert.equal(f.connections.length, 3);
    assert.deepEqual(f.connections[2].resumed, []);
    assert.equal(f.connections[2].prompts.length, 1);
  } finally { await f.close(); }
});

test("a queued request can dispatch after a failed restore retires the completed checkpoint", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion();
    const messages = [user("OLD_QUESTION"), oldRead(), user("RETIRED_REQUEST")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const [connection] = f.connections;
    f.failNextResume();
    f.failNextNewSession();
    const intervening = f.run(r, [...messages, user("FAILED_REPLACEMENT")]);
    const waiter = f.run(r, messages);
    await tick();
    connection.forceExit();
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assert.match((await intervening).find(e => e.type === "error")?.error.errorMessage ?? "", /synthetic new-session failure/);
    assert.equal(f.reply(await waiter)?.stopReason, "stop");
    assert.equal(f.connections.length, 3);
    assert.equal(f.connections[1].prompts.length, 0);
    assert.equal(f.connections[2].prompts.length, 1);
    assert.deepEqual(f.connections[2].resumed, []);
    assert.notEqual(f.saved.get("chat").acpSessionId, connection.id);
  } finally { await f.close(); }
});

test("a live duplicate adding the first MCP tool rejects immediately without interrupting the owner", async () => {
  const f = fixture(undefined, { mcpHttp: true });
  try {
    const r = f.create(), gate = f.blockPrompt(), first = user("LIVE_TOOL_DUP");
    const owner = f.run(r, [policy(), first]);
    await gate.entered.promise;
    const duplicate = f.run(r, [policy(readTool), first], false);
    const rejected = await Promise.race([duplicate, tick().then(() => undefined)]);
    assert.ok(rejected, "rejection must not wait for the active prompt to finish");
    assertDuplicate(rejected, /already in progress/i);
    assert.equal(f.connections[0].process.alive, true);
    assert.equal(f.connections.length, 1);

    gate.release.resolve();
    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, 1);
  } finally { await f.close(); }
});

test("a queued same-length request with an evicted prefix can switch models on the warm session", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion(), images = pictures();
    const messages = [images, user("MODEL_SWITCH_REQUEST")];
    const owner = f.run(r, messages);
    await gate.entered.promise;
    const nextModel = { ...model, id: "fixture-other" };
    const switched = f.run(r, messages, true, [], "chat", undefined, nextModel);
    await tick();
    images.content.shift();
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assert.equal(f.reply(await switched)?.stopReason, "stop");
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].modelId, nextModel.id);
    assert.equal(f.connections[0].prompts.length, 2);
    assert.match(JSON.stringify(f.connections[0].prompts[1].prompt), /MODEL_SWITCH_REQUEST/);
  } finally { await f.close(); }
});

for (const [failure, failureMessage] of [
  ["in-flight", /synthetic checkpoint failure/],
  ["after-in-flight", /failure after checkpoint replacement/],
] as const) {
  for (const useCompletedModel of [true, false]) {
    test(`queued ${useCompletedModel ? "duplicate" : "retry"} uses the completed model after ${failure} save failure`, async () => {
      const f = fixture();
      try {
        const r = f.create(), gate = f.blockCompletion();
        const messages = [user("MODEL_SWITCH_REQUEST")], nextModel = { ...model, id: "fixture-other" };
        const owner = f.run(r, messages);
        await gate.entered.promise;
        f.setFailure(failure);
        const switched = f.run(r, messages, true, [], "chat", undefined, nextModel);
        const waiter = f.run(r, messages, true, [], "chat", undefined, useCompletedModel ? model : nextModel);
        await tick();
        gate.release.resolve();

        assert.equal(f.reply(await owner)?.stopReason, "stop");
        assert.match((await switched).find(e => e.type === "error")?.error.errorMessage ?? "", failureMessage);
        const events = await waiter;
        assert.equal(f.connections.length, 1);
        if (useCompletedModel) {
          assertDuplicate(events);
          assert.equal(f.connections[0].prompts.length, 1);
        } else {
          assert.equal(f.reply(events)?.stopReason, "stop");
          assert.equal(f.connections[0].prompts.length, 2);
        }
        assert.equal(f.connections[0].modelId, nextModel.id);
      } finally { await f.close(); }
    });
  }
}

test("health drift while queued takes precedence over a changed history when rebuilding", async () => {
  const f = fixture();
  try {
    const r = f.create(), gate = f.blockCompletion();
    const diagnostics = new Diagnostics("unused", true);
    instrumentRuntime(r, diagnostics);
    const owner = f.run(r, [user("ORIGINAL")], true, [], "chat", "OLD_POLICY");
    await gate.entered.promise;
    const followUp = f.run(r, [user("EDITED")], true, [], "chat", "NEW_POLICY");
    await tick();
    f.connections[0].getSessionState = () => ({ modes: { ...modes, currentModeId: "default" }, models });
    gate.release.resolve();

    assert.equal(f.reply(await owner)?.stopReason, "stop");
    assert.equal(f.reply(await followUp)?.stopReason, "stop");
    assert.equal(f.connections.length, 2);
    assert.deepEqual(diagnostics.status().rebuilds.byReason, { "main:mode-changed": 1 });
  } finally { await f.close(); }
});

for (const version of [undefined, 2]) test(`legacy routing rebuilds an incompatible v${version ?? "unknown"} checkpoint once`, async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST"), answer = f.reply(await f.run(r, [first]));
    f.saved.get("chat").ompCheckpointVersion = version;
    if (version === undefined) delete f.saved.get("chat").ompInFlight;
    await r.close(); await f.run(f.create(), [first, answer, user("NEXT")]);
    assert.deepEqual(f.connections.at(-1).resumed, []);
    assert.equal(f.saved.get("chat").ompCheckpointVersion, 1);
    assert.equal(f.saved.get("chat").ompInFlight, false);
  } finally { await f.close(); }
});

test("legacy checkpoint without normalized fingerprint rebuilds an edited assistant boundary", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("LEGACY_EDIT_FIRST"), answer = f.reply(await f.run(r, [first]));
    delete f.saved.get("chat").ompExpectedAssistantNormalized;
    delete f.saved.get("chat").ompExpectedAssistantHasOutput;
    answer.content = [{ type: "text", text: "LEGACY_EDITED_BOUNDARY" }];
    await r.close();
    await f.run(f.create(), [first, answer, user("LEGACY_EDIT_NEXT")]);
    assert.deepEqual(f.connections.at(-1).resumed, [], "legacy edited boundary must rebuild, not accept any assistant message");
    assert.match(JSON.stringify(f.connections.at(-1).prompts.at(-1).prompt), /LEGACY_EDIT_FIRST/);
  } finally { await f.close(); }
});

test("legacy checkpoint without output flag rebuilds when the expected assistant is missing", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("LEGACY_MISSING_FIRST");
    await f.run(r, [first]);
    delete f.saved.get("chat").ompExpectedAssistantNormalized;
    delete f.saved.get("chat").ompExpectedAssistantHasOutput;
    await r.close();
    await f.run(f.create(), [first, user("LEGACY_MISSING_NEXT")]);
    assert.deepEqual(f.connections.at(-1).resumed, [], "legacy missing answer must rebuild");
    assert.match(JSON.stringify(f.connections.at(-1).prompts.at(-1).prompt), /LEGACY_MISSING_FIRST/);
  } finally { await f.close(); }
});

test("oversized local input is split without breaking a completed warm session", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST"), answer = f.reply(await f.run(r, [first]));
    const huge = user("OVERSIZED_" + "x".repeat(200_000) + "_END");
    const events = await f.run(r, [first, answer, huge]);
    assert.equal(events.some(e => e.type === "error"), false);
    assert.ok(f.connections[0].prompts.length >= 3, "expected a seed prompt and a final prompt");
    assert.equal(f.connections[0].process.alive, true);
    assert.equal(f.saved.get("chat").ompInFlight, false);
    const beforeFollowup = f.connections[0].prompts.length;
    const oversizedAnswer = f.reply(events);
    assert.ok(oversizedAnswer);
    await f.run(r, [first, answer, huge, oversizedAnswer, user("SMALLER_REQUEST")]);
    assert.equal(f.connections.length, 1);
    assert.equal(f.connections[0].prompts.length, beforeFollowup + 1);
  } finally { await f.close(); }
});

test("a concurrent caller waits for retirement instead of restoring the old clean mapping", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST"), answer = f.reply(await f.run(r, [first]));
    const oldId = f.connections[0].id;
    answer.content = [{ type: "text", text: "EDITED" }];
    const context = [first, answer, user("FOLLOWUP")], gate = f.blockRetirement();
    const one = f.run(r, context);
    await gate.entered.promise;
    const two = f.run(r, context);
    await tick();
    assert.equal(f.connections.length, 1, "Do not create a connection that can reload the retiring mapping");
    gate.release.resolve(); await one; await two;
    assert.ok(f.connections.slice(1).every(c => !c.resumed.includes(oldId)));
  } finally { await f.close(); }
});

for (const kind of ["tools", "permission"] as const) {
  test(`missing ${kind} results reconstruct a new session without resurrecting the old mapping`, async () => {
    const f = fixture();
    try {
      const r = f.create(), first = user("TASK"); f.actions.push(kind);
      const answer = f.reply(await f.run(r, [first])), oldId = f.connections[0].id;
      const partial = kind === "tools" ? f.results(kind, answer).slice(0, 1) : [];
      assert.ok(f.reply(await f.run(r, [first, answer, ...partial])));
      assert.notEqual(f.connections.at(-1).id, oldId);
      assert.deepEqual(f.connections.at(-1).resumed, []);
      assert.equal(f.saved.get("chat").acpSessionId, f.connections.at(-1).id);
      assert.equal(f.saved.get("chat").ompInFlight, false);
    } finally { await f.close(); }
  });

  test(`concurrent ${kind} continuations have one owner and terminate both streams`, { timeout: 3000 }, async () => {
    const f = fixture();
    let one: any, two: any;
    try {
      const r = f.create(), first = user("TASK"); f.actions.push(kind);
      const answer = f.reply(await f.run(r, [first]));
      const context = { messages: [first, answer, ...f.results(kind, answer)], tools: [] };
      one = r.stream(model, context, { sessionId: "chat" });
      two = r.stream(model, context, { sessionId: "chat" });
      await tick(); await tick();
      assert.equal(one.finished, true); assert.equal(two.finished, true);
      const collect = async (writer: any) => { const events = []; for await (const e of writer.stream) events.push(e); return events; };
      const events = [...await collect(one), ...await collect(two)];
      assert.equal(events.filter(e => e.type === "done").length, 1);
      assert.match(events.find(e => e.type === "error")?.error.errorMessage, /continuation.*already/i);
      assert.equal(f.connections.length, 1);
      assert.equal(f.connections[0].prompts.length, 1);
    } finally { one?.fail(new Error("fixture cleanup")); two?.fail(new Error("fixture cleanup")); await f.close(); }
  });
}

test("a tool-set change during a parked continuation keeps the warm session", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("ASK_CONTINUATION"); f.actions.push("tools");
    const askTool = { name: "ask", description: "", parameters: { type: "object", properties: {} } };
    const answer = f.reply(await f.run(r, [first], true, [askTool], "ask-cont", "FIXTURE_RULES"));
    const events = await f.run(r, [first, answer, ...f.results("tools", answer)], true, [], "ask-cont", "FIXTURE_RULES");
    assert.equal(f.connections.length, 1, "removing a tool during a continuation must not cold rebuild");
    assert.equal(f.connections[0].prompts.length, 1);
    assert.ok(events.some(e => e.type === "done"));
  } finally { await f.close(); }
});

for (const sequence of [
  ["tools", "tools"], ["permission", "permission"],
  ["tools", "permission", "tools"], ["permission", "tools", "permission"],
] satisfies ContinuationKind[][]) {
  test(`one ACP prompt accepts successive continuation batches: ${sequence.join(" → ")}`, { timeout: 3000 }, async () => {
    const f = fixture();
    try {
      const r = f.create(), history: any[] = [user("MULTI_STEP_TASK")];
      f.actions.push(sequence);
      let events = await f.run(r, history, false);
      for (const kind of sequence) {
        assert.equal(events.some(e => e.type === "error"), false, "A normal next batch must not be rejected as a duplicate");
        const answer = f.reply(events);
        assert.equal(answer?.stopReason, "toolUse");
        history.push(answer, ...f.results(kind, answer));
        events = await f.run(r, history, false);
      }
      assert.equal(events.some(e => e.type === "error"), false);
      assert.equal(f.reply(events)?.stopReason, "stop");
      assert.equal(f.connections.length, 1);
      assert.equal(f.connections[0].prompts.length, 1, "Every batch resumes the original prompt");
      assert.equal(f.saved.get("chat").ompInFlight, false);
    } finally { await f.close(); }
  });
}

for (const changed of ["edited", "missing", "unchanged", "empty"] as const) {
  test(`completed assistant boundary: ${changed}`, async () => {
    const f = fixture();
    try {
      const r = f.create(), first = user("FIRST"); if (changed === "empty") f.actions.push("empty");
      const answer = f.reply(await f.run(r, [first]));
      if (changed === "edited") answer.content = [{ type: "text", text: "DIFFERENT" }];
      const retained = changed === "missing" ? [] : [answer];
      await f.run(r, [first, ...retained, user("FOLLOWUP")]);
      assert.equal(f.connections.length, ["edited", "missing"].includes(changed) ? 2 : 1);
    } finally { await f.close(); }
  });
}

test("identical resend (OMP /retry) regenerates on the warm ACP session", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST");
    assert.equal(f.reply(await f.run(r, [first]))?.stopReason, "stop");
    const retried = await f.run(r, [first]);
    assert.equal(f.reply(retried)?.stopReason, "stop");
    assert.equal(f.connections.length, 1, "/retry must not rebuild the ACP session");
    const prompt = JSON.stringify(f.connections[0].prompts.at(-1).prompt);
    assert.match(prompt, /OMP retry request/, "the regenerate nudge replaces the cold replay");
    assert.match(prompt, /FIRST/, "the original request is restated for regeneration");
    assert.doesNotMatch(prompt, /Prior OMP conversation/, "no history replay is sent");
    // The regenerated answer becomes the expected boundary; a follow-up stays warm.
    await f.run(r, [first, f.reply(retried), user("AFTER_RETRY")]);
    assert.equal(f.connections.length, 1, "the regenerated boundary must stay warm");
    const follow = JSON.stringify(f.connections[0].prompts.at(-1).prompt);
    assert.match(follow, /AFTER_RETRY/);
    assert.doesNotMatch(follow, /Prior OMP conversation/);
  } finally { await f.close(); }
});

test("identical resend after an empty answer also regenerates warmly", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST");
    f.actions.push("empty");
    await f.run(r, [first]);
    await f.run(r, [first]);
    assert.equal(f.connections.length, 1, "an empty prior answer must not force a rebuild");
    assert.match(JSON.stringify(f.connections[0].prompts.at(-1).prompt), /OMP retry request/);
  } finally { await f.close(); }
});
