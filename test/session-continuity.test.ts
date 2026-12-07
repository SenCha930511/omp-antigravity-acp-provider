import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AcpSessionStore, AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../extension/runtime.mjs";

const model = { id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
const models = { currentModelId: model.id, availableModels: [{ modelId: model.id, name: "Flash" }] };
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
type ContinuationKind = "tools" | "permission";
type Action = "plain" | ContinuationKind | "fail" | "empty" | ContinuationKind[];

function fixture(leaseStore?: any) {
  const saved = new Map<string, any>(), connections: any[] = [], runtimes: any[] = [], actions: Action[] = [];
  const keepAlive = setTimeout(() => {}, 10_000);
  let failSave: "none" | "before" | "terminal" = "none", failRemove = false;
  let checkpointGate: { entered: ReturnType<typeof Promise.withResolvers<void>>; release: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  let retirementGate: { entered: ReturnType<typeof Promise.withResolvers<void>>; release: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  const store = {
    ...(leaseStore ? { acquireSessionLease: leaseStore.acquireSessionLease.bind(leaseStore) } : {}),
    async get(id: string) { return structuredClone(saved.get(id)); },
    async save(record: any) {
      if (failSave === "before" || (failSave === "terminal" && !record.ompInFlight && record.messageCount > 1)) {
        throw new Error("synthetic checkpoint failure");
      }
      saved.set(record.piSessionId, structuredClone(record));
      if (record.ompInFlight && checkpointGate) {
        const gate = checkpointGate; gate.entered.resolve(); await gate.release.promise;
        if (checkpointGate === gate) checkpointGate = undefined;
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
          promptCapabilities: { embeddedContext: true }, sessionCapabilities: { resume: {} } } }; },
        async newSession() { c.id = randomUUID(); return { sessionId: c.id, modes, models }; },
        async resumeSession(id: string) { c.id = id; c.resumed.push(id); return { modes, models }; },
        getSessionState() { return { modes, models }; }, holdPromptWatchdog() { return () => {}; },
        async retireForReplacement() {
          if (retirementGate) {
            const gate = retirementGate; gate.entered.resolve(); await gate.release.promise;
            if (retirementGate === gate) retirementGate = undefined;
          }
        },
        async prompt(request: any) {
          c.prompts.push(structuredClone(request));
          c.seenCheckpoints.push(structuredClone(saved.get("chat")));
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
  async function run(runtime: any, messages: any[], settle = true, tools: any[] = [], id = "chat", systemPrompt?: string) {
    const events: any[] = [];
    for await (const event of runtime.stream(model, { messages, systemPrompt, tools }, { sessionId: id }).stream) {
      events.push(structuredClone(event));
    }
    if (settle) await tick();
    return events;
  }
  const reply = (events: any[]) => events.find(e => e.type === "done")?.message;
  const results = (kind: "tools" | "permission", message: any) => kind === "tools"
    ? message.content.filter((block: any) => block.type === "toolCall").map((block: any) => ({ role: "toolResult", toolName: "read", toolCallId: block.id,
        content: [{ type: "text", text: "RESULT" }], timestamp: 2 }))
    : [{ role: "toolResult", toolName: PERMISSION_TOOL_NAME, toolCallId: message.content[0].id, content: [],
        details: { kind: PERMISSION_RESULT_KIND, requestId: message.content[0].id, optionId: "allow", cancelled: false }, timestamp: 2 }];
  return { saved, connections, actions, create, run, reply, results,
    blockDispatch() { checkpointGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }; return checkpointGate; },
    blockRetirement() { retirementGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }; return retirementGate; },
    setFailure(save: typeof failSave, remove = false) { failSave = save; failRemove = remove; },
    async close() { checkpointGate?.release.resolve(); retirementGate?.release.resolve(); failSave = "none"; failRemove = false; clearTimeout(keepAlive); for (const r of runtimes) await r.close(); },
  };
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

test("legacy mappings without a durable dispatch marker are rebuilt once", async () => {
  const f = fixture();
  try {
    const r = f.create(), first = user("FIRST"), answer = f.reply(await f.run(r, [first]));
    delete f.saved.get("chat").ompCheckpointVersion;
    delete f.saved.get("chat").ompInFlight;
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
