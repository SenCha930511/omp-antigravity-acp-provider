import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { InitializeResponse, McpServer, PromptRequest, SessionNotification } from "@agentclientprotocol/sdk";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Type } from "typebox";
import { Diagnostics, instrumentRuntime } from "../extension/diagnostics.ts";
import { AcpSessionStore } from "../extension/session-store.ts";
import type { AntigravityAcpConnection, AntigravityConnectionOptions } from "../extension/runtime/acp/connection.ts";
import type { PermissionMode } from "../extension/runtime/config.ts";
import type { AntigravityModel } from "../extension/runtime/models.ts";
import { AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME, type OmpStreamOptions } from "../extension/runtime/runtime.ts";
import type { RelayDelivery } from "../extension/runtime/tools/delivery.ts";
import type { ToolRelay } from "../extension/runtime/tools/relay.ts";

const oldPolicy = "POLICY_OLD";
const newPolicy = "POLICY_NEW";
const model: AntigravityModel = { id: "gemini-3.8-flash", name: "Offline Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const otherModel = { ...model, id: "fixture-other", name: "Offline other" };
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const read = { name: "read", description: "Read a fixture file", parameters: Type.Object({}) };
const toolResult = (toolCallId: string, text: string): ToolResultMessage => ({
  role: "toolResult", toolName: "read", toolCallId, isError: false, timestamp: 2, content: [{ type: "text", text }],
});
const historyA = () => [user("FIRST_QUESTION"), toolResult("older-read", "OLDER_TOOL_OUTPUT"), user("TURN_A")];
function pruned(messages: Message[]): Message[] {
  return messages.map(message => message.role === "toolResult" && message.toolCallId === "older-read"
    ? { ...message, content: [{ type: "text", text: "[Pruned]" }], prunedAt: 3 }
    : message);
}

const initialize: InitializeResponse = {
  protocolVersion: 1,
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.3" },
  agentCapabilities: {
    sessionCapabilities: { resume: {} }, promptCapabilities: { embeddedContext: true }, mcpCapabilities: { http: true },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  },
};

interface ServerSession {
  id: string;
  mode: PermissionMode;
  modelId: string;
  slot2: string;
}

// Substitute only the ACP server/transport. Runtime admission, the session
// store (including atomic replacement), and the MCP tool bridge are real.
async function fixture(t: TestContext, { relay = false, relayThresholdMs, verified = false }: {
  relay?: boolean; relayThresholdMs?: number; verified?: boolean;
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-system-prompt-admission-"));
  const store = new AcpSessionStore(path.join(root, "sessions.json"));
  const handshake = verified ? {
    ...initialize, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" },
    agentCapabilities: { ...initialize.agentCapabilities, sessionCapabilities: { resume: {}, fork: {} } },
  } : initialize;
  if (verified) await fs.writeFile(path.join(root, "warm-rewind-verified.json"), JSON.stringify({
    version: 1, agentName: handshake.agentInfo!.name, agentVersion: handshake.agentInfo!.version,
  }));
  const diagnostics = new Diagnostics(path.join(root, "diagnostics.json"), true);
  const sessions = new Map<string, ServerSession>();
  const created: string[] = [];
  const transports: { exited: Promise<{ code: number }>; close(): Promise<void> }[] = [];
  const resumed: { id: string; instructions: string }[] = [];
  const prompts: { id: string; mode: PermissionMode; instructions: string }[] = [];
  const requests: PromptRequest[] = [];
  const modeRequests: PermissionMode[] = [];
  const checkpoint = () => store.get("chat");
  type Checkpoint = Parameters<AcpSessionStore["save"]>[0];
  const save = store.save.bind(store);
  const gates: (() => void)[] = [];
  function gate() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    gates.push(release.resolve);
    return { entered: entered.promise, release: release.resolve, async hold() { entered.resolve(); await release.promise; } };
  }
  function blockSave(matches: (record: Checkpoint) => boolean, point: "before" | "after", failure?: Error) {
    const barrier = gate();
    let waiting = true;
    t.mock.method(store, "save", async (record: Checkpoint) => {
      if (!waiting || !matches(record)) return save(record);
      waiting = false;
      const retained = point === "after" ? await save(record) : undefined;
      await barrier.hold();
      if (failure) throw failure;
      return point === "before" ? save(record) : retained;
    });
    return barrier;
  }
  const control: {
    resume?: (state: ServerSession, notify: (update: SessionNotification["update"]) => void, signal?: AbortSignal) => Promise<void>;
    mode?: (state: ServerSession, mode: PermissionMode) => Promise<void>;
    model?: (state: ServerSession) => Promise<void>;
    silentA?: boolean;
    readOnPrompt?: boolean;
    afterRead?: () => Promise<void>;
    permissionAfterNotice?: boolean;
  } = {};

  function connection(options: AntigravityConnectionOptions) {
    const exit = Promise.withResolvers<{ code: number }>();
    const transportAbort = new AbortController();
    const clients = new Set<Client>();
    const toolSettled = Promise.withResolvers<void>();
    let state: ServerSession;
    let servers: McpServer[] = [];
    let instructions = "";
    const notify = (update: SessionNotification["update"]) => options.handlers?.onUpdate?.({ sessionId: state.id, update });
    const sessionState = () => ({
      modes: { currentModeId: state.mode, availableModes: [{ id: "yolo", name: "Yolo" }, { id: "default", name: "Default" }] },
      models: { currentModelId: state.modelId, availableModels: [model, otherModel].map(m => ({ modelId: m.id, name: m.name })) },
    });
    const peer = {
      process: { alive: true, exited: exit.promise },
      get closing() { return !peer.process.alive; },
      toolRouting: { channel: "system-append", nativeTools: "prefer" },
      initialize: async () => handshake,
      setOmpSystemInstructions(text: string) { instructions = text; },
      setOmpDeferSystemPromptToResume() {}, // Slot 1 is covered by the wire suite.
      getSessionState: sessionState,
      async newSession(_cwd: string, _signal?: AbortSignal, mcp: McpServer[] = []) {
        const id = `acp-${created.length + 1}`;
        state = { id, mode: "yolo", modelId: model.id, slot2: "" };
        sessions.set(id, state);
        created.push(id);
        servers = mcp;
        return { sessionId: id, ...sessionState() };
      },
      async resumeSession(id: string, _cwd: string, mcp: McpServer[], signal?: AbortSignal) {
        const previous = sessions.get(id);
        assert.ok(previous, `ACP session ${id} must exist before resuming`);
        state = previous;
        servers = mcp;
        state.slot2 = instructions;
        resumed.push({ id, instructions });
        await control.resume?.(state, notify, signal);
        signal?.throwIfAborted();
        transportAbort.signal.throwIfAborted();
        return sessionState();
      },
      async setMode(_id: string, mode: PermissionMode) {
        modeRequests.push(mode);
        if (control.mode) await control.mode(state, mode);
        else state.mode = mode;
      },
      async setModel(_id: string, nextModel: string) {
        await control.model?.(state);
        state.modelId = nextModel;
      },
      holdPromptWatchdog() { return toolSettled.resolve; },
      async prompt(request: PromptRequest) {
        requests.push(request);
        assert.equal(request.sessionId, state.id);
        prompts.push({ id: state.id, mode: state.mode, instructions: state.slot2 });
        const text = request.prompt.filter(block => block.type === "text").map(block => block.text).join("\n");
        if (control.silentA && text.includes("TURN_A") && !text.includes("TURN_B")) {
          return { stopReason: "end_turn" } as const;
        }
        let answer = text.endsWith("Reply only with: OK") ? "OK" : "ANSWER";
        if (control.readOnPrompt && text.includes("TURN_B")) {
          control.readOnPrompt = false;
          const server = servers.find(candidate => candidate.name === "pi-bridge");
          assert.ok(server && "url" in server && server.type === "http", "active turn must expose the HTTP tool bridge");
          const headers = Object.fromEntries(server.headers.map(header => [header.name, header.value]));
          const client = new Client({ name: "admission-fixture", version: "1" });
          clients.add(client);
          try {
            await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
            const result = await client.callTool({ name: "omp_read", arguments: {} }, undefined, { signal: transportAbort.signal });
            assert.notEqual(result.isError, true, JSON.stringify(result.content));
            answer = JSON.stringify(result.content);
            await control.afterRead?.();
            if (control.permissionAfterNotice) {
              assert.match(answer, /Tool still running/);
              // The first tool was relayed. A later permission continuation
              // advances the committed prefix past that still-undelivered result.
              await toolSettled.promise;
              await tick();
              const reply = await options.handlers?.onPermission?.({
                sessionId: state.id, toolCall: { toolCallId: "permission-after-read", title: "Fixture permission" },
                options: [{ name: "Deny", kind: "reject_once", optionId: "deny" }],
              });
              assert.equal(reply?.outcome.outcome, "selected");
              answer = "FINISHED_A";
            }
          } finally {
            clients.delete(client);
            await client.close();
          }
        }
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
        return { stopReason: "end_turn" } as const;
      },
      async close() {
        if (!peer.process.alive) return;
        peer.process.alive = false;
        transportAbort.abort();
        await Promise.allSettled([...clients].map(client => client.close()));
        exit.resolve({ code: 0 });
      },
    };
    transports.push({ exited: exit.promise, close: peer.close });
    return peer as unknown as AntigravityAcpConnection;
  }

  const runtimes: AntigravityRuntime[] = [];
  function create() {
    const runtime = new AntigravityRuntime(connection, "yolo", store, relayThresholdMs);
    runtimes.push(runtime);
    instrumentRuntime(runtime, diagnostics);
    return runtime;
  }
  const runtime = create();
  // Most cases exercise direct tool continuation, not the relay notice path.
  const previousRelay = process.env.OMP_ACP_TOOL_RELAY_MS;
  process.env.OMP_ACP_TOOL_RELAY_MS = relay ? "5000" : "0";
  t.after(() => {
    if (previousRelay === undefined) delete process.env.OMP_ACP_TOOL_RELAY_MS;
    else process.env.OMP_ACP_TOOL_RELAY_MS = previousRelay;
  });
  t.after(async () => {
    for (const release of gates) release();
    await Promise.all(runtimes.map(value => value.close()));
    await fs.rm(root, { recursive: true, force: true });
  });
  async function run(messages: Message[], options: { policy?: string; signal?: AbortSignal; switchModel?: boolean; tools?: boolean; on?: AntigravityRuntime;
    navigation?: OmpStreamOptions["ompNavigation"] } = {}) {
    const stream = (options.on ?? runtime).stream(options.switchModel ? otherModel : model,
      { messages, tools: options.tools ? [read] : [], systemPrompt: options.policy ?? oldPolicy },
      { sessionId: "chat", signal: options.signal, ompNavigation: options.navigation }).stream;
    for await (const event of stream) {
      if (event.type === "done") return event.message;
      if (event.type === "error") throw new Error(event.error.errorMessage);
    }
    throw new Error("Prompt stream closed without an outcome");
  }
  async function firstTurn(options: Parameters<typeof run>[1] = {}) {
    const messages = historyA();
    const answer = await run(messages, options);
    const clean = await checkpoint();
    assert.ok(clean);
    return { clean, next: [...messages, answer, user("TURN_B")] };
  }
  async function assertWarmRetry(next: Message[], id: string, on = runtime) {
    const before = prompts.length;
    const previousResumes = resumed.length;
    const previousConnections = transports.length;
    await run(next, { policy: newPolicy, on });
    assert.deepEqual(created, [id], "recovery must not issue a second session/new or cold seed");
    assert.equal(transports.length, previousConnections + 1, "recovery must use a fresh connection after dropping the mutated one");
    assert.equal(resumed.length, previousResumes + 1);
    assert.deepEqual(resumed.at(-1), { id, instructions: newPolicy });
    assert.equal(prompts.length, before + 1, "warm retry sends only its final prompt, with no seed steps");
    assert.equal(prompts.at(-1)?.id, id);
    assert.equal((await checkpoint())?.acpSessionId, id);
    assert.deepEqual(diagnostics.status().rebuilds.byReason, {});
  }
  return { runtime, create, store, checkpoint, control, created, resumed, prompts, requests, transports, modeRequests, blockSave, gate, run, firstTurn, assertWarmRetry,
    get connections() { return transports.length; },
  };
}

async function reached(entered: Promise<void>, turn: Promise<unknown>, boundary: string) {
  // Fail on the turn's actual outcome if the requested window was never reached.
  await Promise.race([entered, turn.then(() => assert.fail(`Turn completed without reaching ${boundary}`))]);
}

function runSteer(t: TestContext) {
  const previous = process.env.OMP_ACP_STEER_MODE;
  process.env.OMP_ACP_STEER_MODE = "steer";
  t.after(() => {
    if (previous === undefined) delete process.env.OMP_ACP_STEER_MODE;
    else process.env.OMP_ACP_STEER_MODE = previous;
  });
}

for (const point of ["before", "after"] as const) {
  test(`a warm hot-replace failure ${point} atomic replacement preserves completed A's queued duplicate proof`, { timeout: 4000 }, async t => {
    const f = await fixture(t);
    // Silent A needs no assistant message in B's queued transcript, so B and
    // A's duplicate can enter the queue before A finishes its terminal write.
    f.control.silentA = true;
    const messages = historyA();
    // Keep A's queue open so that queued turns can consume its completed proof.
    const completion = f.blockSave(record => !record.ompInFlight && !!record.expectedAssistantFingerprint, "after");
    const owner = f.run(messages);
    await reached(completion.entered, owner, "A's terminal write");
    const clean = await f.checkpoint();
    assert.ok(clean);
    const id = clean.acpSessionId;
    const next = [...messages, user("TURN_B")];
    const write = f.blockSave(record => record.ompInFlight === true, point, new Error("Injected checkpoint write failure"));
    const failed = f.run(next, { policy: newPolicy });
    completion.release();
    await owner;
    await reached(write.entered, failed, "B's in-flight write");
    assert.equal(f.connections, 1, "B must hot-replace on A's warm connection");
    assert.deepEqual(f.resumed.at(-1), { id, instructions: newPolicy });
    assert.equal(f.prompts.length, 1, "B must not send any prompt before its in-flight checkpoint is saved");
    assert.equal((await f.checkpoint())?.ompInFlight, point === "after");
    const exact = assert.rejects(f.run(messages), /already processed/i);
    const rewritten = assert.rejects(f.run(pruned(messages)), /already processed/i);
    await tick();
    write.release();
    await assert.rejects(failed, /Injected checkpoint write failure/);
    await Promise.all([exact, rewritten]);
    assert.equal(f.prompts.length, 1, "neither queued duplicate may send a prompt when A's proof survived");
    const recovered = await f.checkpoint();
    assert.equal(recovered?.acpSessionId, id);
    assert.equal(recovered?.ompInFlight, false);
    assert.equal(recovered?.historyFingerprint, clean.historyFingerprint);
    if (point === "before") assert.deepEqual(recovered, clean, "no new checkpoint was ever installed");
    await f.assertWarmRetry(next, id);
    assert.equal(clean.ompCheckpointVersion, 2);
  });
}

test("a write failure after rename undoes only the undispatched marker and retries on the original session", { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const { clean, next } = await f.firstTurn();
  const write = f.blockSave(record => record.ompInFlight === true, "after", new Error("Injected post-replace failure"));
  const failed = f.run(next, { policy: newPolicy });
  await reached(write.entered, failed, "B's replaced in-flight row");
  write.release();
  await assert.rejects(failed, /Injected post-replace failure/);
  const restored = await f.checkpoint();
  assert.equal(restored?.acpSessionId, clean.acpSessionId);
  assert.equal(restored?.ompInFlight, false);
  assert.equal(restored?.expectedAssistantFingerprint, clean.expectedAssistantFingerprint);
  assert.equal(f.prompts.length, 1, "failed B must not send a prompt");
  await f.assertWarmRetry(next, clean.acpSessionId);
});

test("a pruned duplicate queued behind hot replacement's blocked checkpoint does not interrupt its owner", { timeout: 4000 }, async t => {
  runSteer(t);
  const f = await fixture(t);
  const { clean, next } = await f.firstTurn();
  const write = f.blockSave(record => record.ompInFlight === true, "after");
  const owner = f.run(next, { policy: newPolicy });
  await reached(write.entered, owner, "B's in-flight write");
  const duplicate = f.run(pruned(next), { policy: newPolicy });
  let settled = false;
  void duplicate.finally(() => { settled = true; }).catch(() => {});
  try {
    await tick();
    assert.equal(settled, false, "the duplicate must wait until the owner completes, rather than enter active admission");
  } finally {
    write.release();
    await Promise.allSettled([owner, duplicate]);
  }
  assert.equal((await owner).stopReason, "stop");
  await assert.rejects(duplicate, /already processed/i);
  assert.deepEqual(f.created, [clean.acpSessionId]);
  assert.equal(f.prompts.length, 2, "there must be no second prompt for B");
  assert.equal((await f.checkpoint())?.ompInFlight, false);
});

for (const interleave of [false, true]) test(`menu Retry keeps its MCP admission through the terminal write (intervening request=${interleave})`, { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const { next } = await f.firstTurn({ tools: true });
  await f.run(next, { tools: true });
  await tick();
  const before = f.prompts.length;
  const withdrawn = f.prompts.at(-1)!.id;
  let claimed = false;
  const navigation = {
    epoch: 1, isCurrent: () => true, identity: () => "unknown" as const,
    claimRewind() { if (claimed) return false; claimed = true; return true; },
  };
  const options = { tools: true, navigation };
  const afterRead = f.gate();
  f.control.readOnPrompt = true;
  f.control.afterRead = afterRead.hold;
  const partial = await f.run(next, options);
  assert.equal(partial.stopReason, "toolUse");
  const call = partial.content.find(block => block.type === "toolCall");
  assert.ok(call);
  const advanced = [...next, partial, toolResult(call.id, "MCP_RETURNED_RESULT")];
  const terminal = f.blockSave(record => !record.ompInFlight && record.messageCount >= advanced.length, "before");
  const completion = f.run(advanced, options);
  await reached(afterRead.entered, completion, "MCP result accepted by ACP");
  const active = assert.rejects(f.run(pruned(next), options), /already in progress|duplicate/i);
  await tick();
  afterRead.release();
  await reached(terminal.entered, completion, "the terminal checkpoint");
  const intervening = interleave ? f.run([user("DIFFERENT_REQUEST")], options) : undefined;
  const queued = assert.rejects(f.run(pruned(next), options), /already processed|duplicate/i);
  await tick();
  terminal.release();
  const [answer, , , other] = await Promise.all([completion, active, queued, intervening]);
  assert.match(JSON.stringify(answer.content), /MCP_RETURNED_RESULT/);
  assert.notEqual(f.prompts[before]?.id, withdrawn, "the retry must not continue from the withdrawn ACP answer");
  if (interleave) assert.equal(other?.stopReason, "stop");
  const expected = before + 1 + Number(interleave);
  assert.equal(f.prompts.length, expected, "neither duplicate may dispatch");
  const appended = await f.run([...advanced, answer, user("AFTER_RETRY")], options);
  assert.equal(appended.stopReason, "stop");
  assert.equal(f.prompts.length, expected + 1, "normal append must still be admitted");
});

test("a pruned tool continuation resumes the already dispatched prompt under the replacement instructions", { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const { clean, next } = await f.firstTurn({ tools: true });
  f.control.readOnPrompt = true;
  const partial = await f.run(next, { policy: newPolicy, tools: true });
  assert.equal(partial.stopReason, "toolUse");
  const call = partial.content.find(block => block.type === "toolCall");
  assert.ok(call);
  const answer = await f.run([...pruned(next), partial, toolResult(call.id, "DELIVERED_RESULT")], { policy: newPolicy, tools: true });
  assert.equal(answer.stopReason, "stop");
  assert.match(JSON.stringify(answer.content), /DELIVERED_RESULT/);
  assert.deepEqual(f.created, [clean.acpSessionId]);
  assert.deepEqual(f.prompts.at(-1), { id: clean.acpSessionId, mode: "yolo", instructions: newPolicy });
  assert.equal(f.prompts.length, 2, "continuation must finish B's original ACP prompt");
  assert.equal((await f.checkpoint())?.ompInFlight, false);
});

for (const failure of ["abort during resume", "setModel fails", "mode drifts before persistence", "shutdown during resume"] as const) {
  test(`pre-dispatch failure preserves the previous clean checkpoint: ${failure}`, { timeout: 4000 }, async t => {
    const f = await fixture(t);
    const { clean, next } = await f.firstTurn();
    const id = clean.acpSessionId;
    const gate = f.gate();
    const controller = new AbortController();
    const switchingModel = failure === "setModel fails" || failure === "mode drifts before persistence";
    if (switchingModel) {
      f.control.model = async state => {
        await gate.hold();
        if (failure === "setModel fails") throw new Error("setModel rejected");
        // A live state read before dispatch sees drift even without a notification.
        state.mode = "default";
      };
    } else f.control.resume = () => gate.hold();

    const turn = f.run(next, { policy: newPolicy, signal: controller.signal, switchModel: switchingModel });
    const expectedError = failure === "setModel fails" ? /setModel rejected/i
      : failure === "mode drifts before persistence" ? /permission mode/i : /abort|cancel|clos|dispos/i;
    await reached(gate.entered, turn, failure);
    assert.deepEqual(f.resumed.at(-1), { id, instructions: newPolicy });
    if (failure === "abort during resume") controller.abort();
    const shutdown = failure === "shutdown during resume" ? f.runtime.close() : undefined;
    gate.release();
    await assert.rejects(turn, expectedError);
    await shutdown;
    assert.equal(f.prompts.length, 1, "B must never send a late prompt");
    assert.deepEqual(await f.checkpoint(), clean, "neither a cancelled checkpoint nor removal may replace clean A");
    assert.equal(clean.ompCheckpointVersion, 2);
    assert.equal((await f.runtime.snapshot()).bindings, 0, "the local connection may already have different instructions");
    delete f.control.resume;
    delete f.control.model;
    await f.assertWarmRetry(next, id, shutdown ? f.create() : f.runtime);
  });
}

test("mode drift notified during resume is corrected before its prompt without discarding the binding", { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const { clean, next } = await f.firstTurn();
  f.control.resume = async (state, notify) => {
    state.mode = "default";
    notify({ sessionUpdate: "current_mode_update", currentModeId: "default" });
  };
  assert.equal((await f.run(next, { policy: newPolicy })).stopReason, "stop");
  assert.deepEqual(f.created, [clean.acpSessionId]);
  assert.deepEqual(f.modeRequests, ["yolo"], "resume must explicitly restore the requested mode");
  assert.deepEqual(f.prompts.at(-1), { id: clean.acpSessionId, mode: "yolo", instructions: newPolicy });
  assert.equal(f.prompts.length, 2);
});

for (const outcome of ["confirms", "rejects", "does not confirm"] as const) {
  test(`a hot-replaced turn waits for the stricter mode after its checkpoint when setMode ${outcome}`, { timeout: 4000 }, async t => {
    const f = await fixture(t);
    const { clean, next } = await f.firstTurn();
    const write = f.blockSave(record => record.ompInFlight === true, "after");
    const mode = f.gate();
    f.control.mode = async (state, modeId) => {
      await mode.hold();
      if (outcome === "rejects") throw new Error("setMode rejected");
      if (outcome === "confirms") state.mode = modeId;
    };
    const future = f.run(next, { policy: newPolicy });
    const settled = future.then(answer => ({ answer }), error => ({ error }));
    await reached(write.entered, future, "B's in-flight write");
    const changed = f.runtime.setPermissionMode("default");
    try {
      await reached(mode.entered, changed, "the independent setMode request");
      write.release();
      await tick();
      assert.equal(f.prompts.length, 1, "B must not infer while the stricter mode is unconfirmed");
    } finally {
      write.release();
      mode.release();
      await changed;
      await settled;
    }
    const result = await settled;
    if (outcome === "confirms") {
      assert.ok("answer" in result, "the turn should succeed once the stricter mode is confirmed");
      assert.deepEqual(f.prompts.at(-1), { id: clean.acpSessionId, mode: "default", instructions: newPolicy });
      assert.equal(f.prompts.length, 2);
      assert.equal((await f.checkpoint())?.ompInFlight, false);
    } else {
      assert.ok("error" in result);
      assert.match(String(result.error), /before prompt|permission mode/i);
      assert.equal(f.prompts.length, 1);
      assert.equal(await f.checkpoint(), undefined, "the already-dirty checkpoint cannot be resumed after mode failure");
    }
  });
}

for (const cause of ["process exit", "runtime shutdown"] as const) {
  test(`a second owner stays locked out during a blocked checkpoint and ${cause}`, { timeout: 4000 }, async t => {
    const f = await fixture(t);
    const initialAcquire = f.store.acquireSessionLease.bind(f.store);
    const released = Promise.withResolvers<void>();
    let unlocking: Promise<void> | undefined;
    t.mock.method(f.store, "acquireSessionLease", async (id: string, compromised: () => void) => {
      const release = await initialAcquire(id, compromised);
      return () => {
        unlocking = release();
        void unlocking.then(released.resolve, released.reject);
        return unlocking;
      };
    });
    const { clean, next } = await f.firstTurn();
    const rename = fs.rename.bind(fs);
    const checkpoint = f.gate();
    const rollback = f.gate();
    const writes = [checkpoint, rollback];
    t.mock.method(fs, "rename", async (from: string, to: string) => {
      if (to === f.store.file) await writes.shift()?.hold();
      return rename(from, to);
    });
    const pending = f.run(next, { policy: newPolicy });
    await reached(checkpoint.entered, pending, "the real in-flight registry rename");
    const shutdown = cause === "runtime shutdown" ? f.runtime.close() : f.transports[0].close();
    const secondStore = new AcpSessionStore(f.store.file);
    async function tryCompetingLease() {
      const release = await secondStore.acquireSessionLease("chat", () => {});
      await release();
    }
    try {
      await f.transports[0].exited;
      await tick();
      // If the first owner started an early unlock in response to exit, let
      // that actual filesystem unlock finish before testing the competing lock.
      await unlocking;
      await assert.rejects(tryCompetingLease, /already open in another ACP runtime/);
      checkpoint.release();
      await Promise.race([
        rollback.entered,
        released.promise.then(() => assert.fail("the first owner unlocked before rolling back its undispatched marker")),
      ]);
      await assert.rejects(tryCompetingLease, /already open in another ACP runtime/);
    } finally {
      checkpoint.release();
      rollback.release();
      await Promise.allSettled([pending, shutdown]);
    }
    await assert.rejects(pending, /clos|dispos/i);
    await released.promise;
    assert.equal(f.prompts.length, 1, "the exiting owner must not send a late prompt");
    const restored = await f.checkpoint();
    assert.equal(restored?.ompInFlight, false);
    assert.equal(restored?.historyFingerprint, clean.historyFingerprint);
    assert.equal(restored?.acpSessionId, clean.acpSessionId);

    const secondRuntime = f.create();
    assert.equal((await f.run(next, { policy: newPolicy, on: secondRuntime })).stopReason, "stop");
    const secondCheckpoint = await f.checkpoint();
    assert.equal(secondCheckpoint?.acpSessionId, clean.acpSessionId);
    assert.equal(secondCheckpoint?.ompInFlight, false);
  });
}

async function parkRelay(t: TestContext) {
  const f = await fixture(t, { relay: true, relayThresholdMs: 10, verified: true });
  f.control.readOnPrompt = true;
  f.control.permissionAfterNotice = true;
  const options = { tools: true };
  const request = [user("TURN_B")];
  const partial = await f.run(request, options);
  const call = partial.content.find(block => block.type === "toolCall");
  assert.ok(call);
  const advanced = [...request, partial, toolResult(call.id, "PENDING_A_ONLY")];
  const permission = await f.run(advanced, options);
  const ask = permission.content.find(block => block.type === "toolCall");
  assert.ok(ask && ask.name === PERMISSION_TOOL_NAME);
  const denial: ToolResultMessage = {
    ...toolResult(ask.id, "Denied"), toolName: PERMISSION_TOOL_NAME,
    details: { kind: PERMISSION_RESULT_KIND, requestId: ask.id, cancelled: false, optionId: "deny" },
  };
  const history = [...advanced, permission, denial];
  const final = await f.run(history, options);
  assert.equal(final.stopReason, "stop");
  const original = await f.checkpoint();
  assert.ok(original);
  assert.equal(original.ompPendingDeliveries?.[0]?.callId, call.id);
  const alternate = await f.run([user("OTHER_BRANCH")], options);
  assert.equal(alternate.stopReason, "stop");
  const active = await f.checkpoint();
  assert.ok(active && active.acpSessionId !== original.acpSessionId);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)?.prompt), /PENDING_A_ONLY|<tool_result/);
  const parked = active.ompDirectory?.parked.find(branch => branch.acpSessionId === original.acpSessionId);
  assert.equal(parked?.ompPendingDeliveries?.[0]?.callId, call.id);
  assert.doesNotMatch(await fs.readFile(f.store.file, "utf8"), /PENDING_A_ONLY/);
  return { f, original, history: [...history, final] };
}

for (const restart of [false, true]) {
  test(`a parked relay result survives a branch switch${restart ? " and restart" : ""} and is delivered once`, { timeout: 4000 }, async t => {
    const { f, original, history } = await parkRelay(t);
    if (restart) await f.runtime.close();
    const options = { tools: true, on: restart ? f.create() : f.runtime };
    const next = [...history, user("BACK_TO_A")];
    const back = await f.run(next, options);
    assert.equal(back.stopReason, "stop");
    const request = f.requests.at(-1)!;
    assert.equal(request.sessionId, original.acpSessionId);
    const prompt = JSON.stringify(request.prompt);
    assert.match(prompt, /<tool_result/);
    assert.equal(prompt.split("PENDING_A_ONLY").length - 1, 1);
    assert.equal((await f.checkpoint())?.ompPendingDeliveries, undefined);
    await f.run([...next, back, user("FOLLOWING")], options);
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1)?.prompt), /PENDING_A_ONLY|<tool_result/);
  });
}

for (const [toolName, restart] of [["read", false], [PERMISSION_TOOL_NAME, false], [PERMISSION_TOOL_NAME, true]] as const) {
  test(`verified pruning of ${toolName} preserves a parked delivery (restart=${restart})`, { timeout: 4000 }, async t => {
    const { f, original, history } = await parkRelay(t);
    if (restart) await f.runtime.close();
    const options = { tools: true, on: restart ? f.create() : f.runtime };
    const rewritten: Message[] = history.map(message => message.role === "toolResult" && message.toolName === toolName
      ? { ...message, content: [{ type: "text", text: "[Pruned]" }], prunedAt: 4 } : message);
    const next = [...rewritten, user("BACK_TO_A")];
    const answer = await f.run(next, options);
    assert.equal(f.requests.at(-1)?.sessionId, original.acpSessionId);
    assert.equal(JSON.stringify(f.requests.at(-1)?.prompt).split("PENDING_A_ONLY").length - 1, 1);
    assert.equal((await f.checkpoint())?.ompPendingDeliveries, undefined);
    await f.run([...next, answer, user("FOLLOWING")], options);
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1)?.prompt), /PENDING_A_ONLY/);
  });
}

test("a failed branch publication leaves the original delivery available for retry", { timeout: 4000 }, async t => {
  const { f, original, history } = await parkRelay(t);
  const next = [...history, user("BACK_TO_A")];
  const before = f.prompts.length;
  const publish = f.blockSave(row => row.acpSessionId === original.acpSessionId && !row.ompInFlight,
    "before", new Error("Injected branch publication failure"));
  const failed = f.run(next, { tools: true });
  await reached(publish.entered, failed, "publication of the branch owed a result");
  publish.release();
  await assert.rejects(failed, /Injected branch publication failure/);
  assert.equal(f.prompts.length, before);
  const parked = (await f.checkpoint())?.ompDirectory?.parked.find(branch => branch.acpSessionId === original.acpSessionId);
  assert.ok(parked?.ompPendingDeliveries?.length);
  await f.run(next, { tools: true });
  assert.equal(f.requests.at(-1)?.sessionId, original.acpSessionId);
  assert.equal(JSON.stringify(f.requests.at(-1)?.prompt).split("PENDING_A_ONLY").length - 1, 1);
  assert.equal((await f.checkpoint())?.ompPendingDeliveries, undefined);
});

for (const state of ["pruned", "missing"] as const) {
  test(`a ${state} result after restart cannot silently resume its branch or rerun the tool`, { timeout: 4000 }, async t => {
    const { f, original, history } = await parkRelay(t);
    await f.runtime.close();
    const trimmed: Message[] = history.flatMap<Message>(message => {
      if (message.role !== "toolResult" || message.toolName !== "read") return [message];
      if (state === "missing") return [];
      const pruned = { ...message, content: [{ type: "text" as const, text: "[Pruned]" }], prunedAt: 4 };
      return [pruned];
    });
    const before = f.prompts.length;
    await assert.rejects(f.run([...trimmed, user("BACK_TO_A")], { tools: true, on: f.create() }), /delivery|tool/i);
    assert.equal(f.prompts.length, before);
    const parked = (await f.checkpoint())?.ompDirectory?.parked.find(branch => branch.acpSessionId === original.acpSessionId);
    assert.ok(parked?.ompPendingDeliveries?.length);
  });
}

for (const failure of ["none", "write", "model"] as const) {
  const scenario = failure === "none" ? "a policy-only hot replacement"
    : failure === "write" ? "a retry after the in-flight write fails"
    : "a retry after setModel fails before the delivery decision";
  test(`${scenario} delivers a settled relay result exactly once`, { timeout: 4000 }, async t => {
    const f = await fixture(t, { relay: true });
    const { clean, next } = await f.firstTurn();
    // Use the existing runtime-delivery setup seam for a relay result already
    // settled by OMP but never fetched by ACP. Exercise delivery through stream().
    const internals = f.runtime as unknown as { resolvedBindings: Set<{ relay: ToolRelay; delivery: RelayDelivery }> };
    const [warm] = internals.resolvedBindings;
    assert.ok(warm);
    // After another tool continuation advances the OMP checkpoint, a
    // result can already be in that prefix even though ACP got only a notice.
    // A warm retry won't replay the prefix, so it still owes the envelope.
    const inCommittedPrefix = failure === "write";
    const invocation = { id: inCommittedPrefix ? "older-read" : "relay-one", name: "read", arguments: { path: "/fixture" } };
    const resultText = inCommittedPrefix ? "OLDER_TOOL_OUTPUT" : "SETTLED_RELAY_RESULT";
    await warm.relay.call(invocation, async () => ({ content: [{ type: "text", text: resultText }] }));
    warm.delivery.observe(invocation, invocation.id);

    const options = { policy: newPolicy, switchModel: failure === "model" };
    if (failure === "write") {
      const save = f.blockSave(record => record.ompInFlight === true, "before", new Error("Injected pre-replace failure"));
      const failed = f.run(next, options);
      await reached(save.entered, failed, "the in-flight checkpoint");
      save.release();
      await assert.rejects(failed, /Injected pre-replace failure/);
    } else if (failure === "model") {
      f.control.model = async () => { throw new Error("Injected setModel failure"); };
      await assert.rejects(f.run(next, options), /Injected setModel failure/);
      delete f.control.model;
    }
    if (failure !== "none") {
      assert.deepEqual(f.resumed.at(-1), { id: clean.acpSessionId, instructions: newPolicy });
      assert.equal(f.requests.length, 1, "failed B must not send a prompt or consume the relay result");
      assert.deepEqual(await f.checkpoint(), clean);
    }

    const answer = await f.run(next, options);
    assert.deepEqual(f.created, [clean.acpSessionId], "B should reuse the same ACP session");
    assert.equal(f.requests.length, 2, "B must send only one prompt");
    const payload = JSON.stringify(f.requests[1].prompt);
    assert.match(payload, /<tool_result[ >]/);
    assert.equal(payload.split(resultText).length - 1, 1, "B's prompt must carry exactly one copy of the result");
    await f.run([...next, answer, user("NEXT_AFTER_B")], options);
    assert.ok(!JSON.stringify(f.requests.at(-1)?.prompt).includes(resultText), "the following turn must not replay the result again");
  });
}
