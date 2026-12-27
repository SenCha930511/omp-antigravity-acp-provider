import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { AssistantMessage, AssistantMessageEvent, Context, Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Diagnostics, instrumentRuntime } from "../extension/diagnostics.ts";
import { PERMISSION_TOOL_NAME } from "../extension/runtime/constants.ts";
import type { AntigravityModel } from "../extension/runtime/models.ts";
import { AntigravityRuntime, type OmpStreamOptions } from "../extension/runtime/runtime.ts";
import { SessionCleanup } from "../extension/session-cleanup.ts";
import { AcpSessionStore } from "../extension/session-store.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import type { SessionRpcRequest } from "../extension/tool-routing.ts";

const OLD = "POLICY_OLD\nKeep the complete original instructions.";
const NEW = "POLICY_NEW\nKeep the complete replacement instructions.";
const chat = "hot-replace-chat";
const agent = path.resolve("test/fixtures/system-prompt-wire-agent.mjs");
const model: AntigravityModel = {
  id: "gemini-3.8-flash", name: "Wire Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const otherModel: AntigravityModel = { ...model, id: "fixture-other", name: "Wire Other" };
const read: NonNullable<Context["tools"]>[number] = {
  name: "read", description: "Read the synthetic fixture path.",
  parameters: Type.Object({ path: Type.String() }),
};
const search = { ...read, name: "search", description: "Search a synthetic fixture path." };
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const result = (toolCallId: string, text: string) => ({
  role: "toolResult" as const, toolName: "read", toolCallId, isError: false, timestamp: 2,
  content: [{ type: "text" as const, text }],
});

type ResumeAction = "ok" | "method-not-found" | "timeout" | "process-exit" | "eof" | "bad-frame" | "unsupported-mode" |
  "current_mode_update" | "config_option_update" | "model-drift";
interface PeerScript {
  resume?: boolean; standard?: boolean; load?: boolean; onResume?: ResumeAction[];
  onPrompt?: { text: string; stopReason: string }[];
}
interface Rpc extends SessionRpcRequest {
  method: string;
  sessionId?: string;
  seed?: boolean;
  prompt?: { type: string; text?: string; resource?: { uri: string; text?: string } }[];
  modeAtPrompt?: string;
  modelAtPrompt?: string;
  modelId?: string;
  modeId?: string;
  value?: string;
  serverNames?: string[];
}
interface Wire {
  requests(): Rpc[];
  compact(sessionId: string): Promise<void>;
}

class FixtureStore extends AcpSessionStore {
  failDispatch = false;
  override save(record: Parameters<AcpSessionStore["save"]>[0]) {
    if (this.failDispatch && record.ompInFlight) {
      this.failDispatch = false;
      return Promise.reject(new Error("synthetic failure before replacing sessions.json"));
    }
    return super.save(record);
  }
}

async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hot-replace-"));
  const store = new FixtureStore(path.join(directory, "sessions.json"));
  const cleanup = new SessionCleanup(directory, path.join(directory, "acp"));
  cleanup.configure("off");
  const diagnostics = new Diagnostics(path.join(directory, "diagnostics.json"), true);
  const runtimes: AntigravityRuntime[] = [];
  const wires: Wire[] = [];
  const onShutdown: (() => void)[] = [];
  const retire = t.mock.method(cleanup, "retire");
  t.after(async () => {
    onShutdown.forEach(release => release());
    await Promise.all(runtimes.map(runtime => runtime.close()));
    await cleanup.stop();
    await fs.rm(directory, { recursive: true, force: true });
  });

  function start(script: PeerScript = {}, configure?: (connection: TierConnection) => void) {
    const runtime = new AntigravityRuntime(options => {
      const log = path.join(directory, `rpc-${wires.length}.ndjson`);
      const connection = new TierConnection({
        ...options, command: process.execPath, args: [agent, log, JSON.stringify(script)],
        ompNativeTools: "disabled", ompUsageMode: "off", ompCleanup: cleanup,
        ompSteerMode: "queue", operationTimeoutMs: script.onResume?.includes("timeout") ? 500 : 5_000,
        initializeTimeoutMs: 10_000, promptIdleTimeoutMs: 5_000, promptWorkIdleTimeoutMs: 5_000,
      });
      wires.push({
        requests: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as Rpc),
        async compact(sessionId) {
          await options.handlers?.onUpdate?.({ sessionId,
            update: { sessionUpdate: "compaction_update", compactionId: "wire-compaction", status: "completed" } });
        },
      });
      configure?.(connection);
      return connection;
    }, "yolo", store);
    instrumentRuntime(runtime, diagnostics);
    runtimes.push(runtime);
    return runtime;
  }

  async function checkpoint(id = chat) {
    const saved = await store.get(id);
    assert.ok(saved, `Missing persisted checkpoint for ${id}`);
    return saved;
  }

  async function ledger() {
    const file = (await fs.readdir(directory)).find(name => /^cleanup-sessions-.*\.json$/.test(name));
    assert.ok(file, "The real cleanup ledger must be written");
    return (JSON.parse(await fs.readFile(path.join(directory, file), "utf8")) as {
      sessions: { id: string; replaced?: boolean }[];
    }).sessions;
  }

  return { start, store, checkpoint, ledger, wires, diagnostics, retire, onShutdown };
}

interface TurnOptions {
  tools?: Context["tools"];
  model?: AntigravityModel;
  routing?: Pick<OmpStreamOptions, "sessionId" | "parentSessionId" | "oneOff" | "toolChoice">;
}

async function turn(runtime: AntigravityRuntime, messages: Message[], systemPrompt = OLD, options: TurnOptions = {}) {
  const { tools = [], model: selection = model, routing = { sessionId: chat } } = options;
  const events: AssistantMessageEvent[] = [];
  for await (const event of runtime.stream(selection, { messages, systemPrompt, tools }, routing).stream) events.push(event);
  await tick(); // Wait for the just-finished turn's cleanup before starting another turn.
  return events;
}

function completed(events: AssistantMessageEvent[], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
  const failure = events.find(event => event.type === "error");
  if (failure) assert.fail(failure.error.errorMessage ?? "The OMP stream failed");
  const done = events.find(event => event.type === "done");
  assert.ok(done, "the OMP caller should receive a terminal answer");
  assert.equal(done.message.stopReason, stopReason);
  return done.message;
}

const failureMessage = (events: AssistantMessageEvent[]) => events.find(event => event.type === "error")?.error.errorMessage;
const antigravity = (rpc: Rpc) => rpc._meta?.antigravity;
const append = (rpc: Rpc) => antigravity(rpc)?.systemPrompt?.append;
const lifecycle = (wire: Wire) => wire.requests().filter(entry => /^session\/(new|resume|load)$/.test(entry.method));
const prompts = (wire: Wire) => wire.requests().filter(entry => entry.method === "session/prompt");

function assertNewWithPolicy(rpc: Rpc, policy: string) {
  assert.equal(rpc.method, "session/new");
  assert.ok(append(rpc)?.includes(policy), "session/new should carry the complete system policy");
}

function assertEmptyNewThenResume(wire: Wire, policy: string) {
  const [created, resumed] = lifecycle(wire);
  assert.equal(created.method, "session/new");
  assert.equal(antigravity(created)?.systemPrompt, undefined, "creation must not permanently write Slot 1");
  assert.equal(resumed?.method, "session/resume");
  assert.equal(resumed.sessionId, created.sessionId);
  assert.ok(append(resumed)?.includes(policy), "the same session's resume should install the complete policy");
  return created.sessionId;
}

function assertWarmDelta(wire: Wire, previous: number, sessionId: string, current: string, methods = ["session/resume", "session/prompt"]) {
  const delta = wire.requests().slice(previous);
  assert.deepEqual(delta.map(entry => entry.method), methods);
  assert.ok(delta.every(entry => entry.sessionId === sessionId), "the turn must stay in the original ACP session and process");
  const prompt = delta.at(-1)!;
  assert.equal(prompt.seed, false);
  const payload = JSON.stringify(prompt.prompt);
  assert.ok(payload.includes(current), "the one prompt on the wire carries the new request");
  assert.doesNotMatch(payload, /FIRST_TURN|PRUNED_READ|FULL_PRIOR_READ|POLICY_OLD|POLICY_NEW/);
  return delta;
}

test("ACP v1 wire turns preserve prompt billing and streamed server occupancy", async t => {
  const f = await fixture(t);
  const events = await turn(f.start(), [user("ACP_USAGE_WIRE")], OLD, { routing: {} });
  const { usage } = completed(events);
  assert.equal(usage.input, 31, "the SDK must preserve session/prompt's input usage");
  assert.equal(usage.output, 7, "the SDK must preserve session/prompt's output usage");
  assert.equal(usage.totalTokens, 38);
  assert.equal(usage.contextTokens, 12_345, "the streamed usage_update is independent of billing usage");
  assert.equal(usage.contextTokensSource, "server");
  assert.equal(events.flatMap(event => event.type === "text_delta" ? [event.delta] : []).join(""), "WIRE_USAGE_ANSWER");
});

test("persistent main creation keeps Slot 1 empty and installs policy through resume without losing routing metadata", async t => {
  const f = await fixture(t);
  completed(await turn(f.start(), [user("FIRST_TURN")], OLD, { tools: [read] }));
  const wire = f.wires[0];
  const id = assertEmptyNewThenResume(wire, OLD);
  const [created, resumed] = lifecycle(wire);
  assert.deepEqual(antigravity(created)?.eagerMcpServers, ["pi-bridge"]);
  assert.ok(created.serverNames?.includes("pi-bridge"), "creation registers the bridge it asks the peer to load eagerly");
  assert.deepEqual(antigravity(created)?.enabledTools, []);
  assert.match(append(resumed) ?? "", /OMP tools exposed by the authenticated pi-bridge/);
  assert.deepEqual(prompts(wire).map(entry => entry.sessionId), [id]);
  assert.deepEqual(wire.requests().map(entry => entry.method), ["initialize", "session/new", "session/resume", "session/prompt"]);
  const saved = await f.checkpoint();
  assert.equal(saved.acpSessionId, id);
  assert.ok(saved.ompInstructionsFingerprint, "the completed row records the installed policy");
  assert.equal(saved.ompInFlight, false);
  assert.equal(saved.ompCheckpointVersion, 2);
});

for (const [name, routing] of [
  ["shadow", { sessionId: "owner:side:conversation:btw:wire:0", parentSessionId: "owner" }],
  ["sessionless main", {}],
] as const) {
  test(`${name} uses only session/new with system prompt append`, async t => {
    const f = await fixture(t);
    completed(await turn(f.start(), [user("ONE_SHOT_QUESTION")], OLD, { routing }));
    const rpcs = lifecycle(f.wires[0]);
    assert.deepEqual(rpcs.map(entry => entry.method), ["session/new"]);
    assertNewWithPolicy(rpcs[0], OLD);
  });
}

test("a legacy :compact: id without oneOff installs replaceable main policy and keeps its tools", async t => {
  const f = await fixture(t);
  const sessionId = "owner:compact:wire";
  completed(await turn(f.start(), [user("FIRST_TURN")], OLD, { routing: { sessionId }, tools: [read] }));
  const id = assertEmptyNewThenResume(f.wires[0], OLD);
  assert.deepEqual(antigravity(lifecycle(f.wires[0])[1])?.eagerMcpServers, ["pi-bridge"]);
  assert.equal((await f.checkpoint(sessionId)).acpSessionId, id);
});

test("a oneOff policy goes directly to a fresh session without replacing the main policy", async t => {
  const f = await fixture(t);
  const main = f.start();
  const first = user("FIRST_TURN");
  const answer = completed(await turn(main, [first]));
  const wire = f.wires[0];
  const id = assertEmptyNewThenResume(wire, OLD);
  const previous = wire.requests().length;
  const saved = await f.checkpoint();

  completed(await turn(f.start(), [user("EXTRACT")], NEW, { routing: { oneOff: true, sessionId: chat }, tools: [read] }));
  const lifecycleEvents = lifecycle(f.wires[1]);
  assert.deepEqual(lifecycleEvents.map(entry => entry.method), ["session/new"]);
  const created = lifecycleEvents[0];
  assertNewWithPolicy(created, NEW);
  assert.notEqual(created.sessionId, id);
  assert.deepEqual(created.serverNames, ["pi-bridge"]);
  assert.deepEqual(antigravity(created)?.enabledTools, []);
  assert.match(append(created)!, /omp_/);
  assert.doesNotMatch(append(created)!, /plain text only|omp_task|wait mechanism/i);
  assert.deepEqual(await f.checkpoint(), saved);

  completed(await turn(main, [first, answer, user("FOLLOW_UP")]));
  assertWarmDelta(wire, previous, id, "FOLLOW_UP", ["session/prompt"]);
});

for (const stopReason of ["max_tokens", "max_turn_requests"]) {
  test(`oneOff returns truncated text at ${stopReason} without sending a continuation`, async t => {
    const f = await fixture(t);
    const runtime = f.start({ onPrompt: [{ text: "partial", stopReason }] });
    const answer = completed(await turn(runtime, [user("EXTRACT")], OLD, {
      routing: { oneOff: true, toolChoice: "required" }, tools: [read],
    }), "length");
    assert.deepEqual(answer.content, [{ type: "text", text: "partial" }]);
    assert.equal(prompts(f.wires[0]).length, 1);
  });
}

test("oneOff toolChoice none overrides startup tools and subsequent system additions on the wire", async t => {
  const f = await fixture(t);
  const messages: Message[] = [user("PRIOR"), { role: "system", content: "EXTRA_POLICY", toolsAdded: [search], timestamp: 2 },
    user("SUMMARIZE")];
  completed(await turn(f.start(), messages, OLD, { routing: { oneOff: true, toolChoice: "none" }, tools: [read] }));
  const wire = f.wires[0];
  const [created] = lifecycle(wire);
  assertNewWithPolicy(created, OLD);
  assert.match(append(created)!, /EXTRA_POLICY/);
  assert.deepEqual(created.serverNames, []);
  assert.deepEqual(antigravity(created)?.eagerMcpServers, []);
  assert.deepEqual(antigravity(created)?.enabledTools, []);
  for (const text of [append(created)!, JSON.stringify(prompts(wire)[0].prompt)]) {
    assert.match(text, /plain text only/i);
    assert.doesNotMatch(text, /omp_task|new tool calls|omp_read|omp_search/i);
  }
  assert.deepEqual(messages[1], { role: "system", content: "EXTRA_POLICY", toolsAdded: [search], timestamp: 2 });
});

test("standard ACP systemPrompt capability prevents private Slot 1 deferral and persists v1", async t => {
  const f = await fixture(t);
  completed(await turn(f.start({ standard: true }), [user("FIRST_TURN")]));
  const rpcs = lifecycle(f.wires[0]);
  assert.deepEqual(rpcs.map(entry => entry.method), ["session/new"]);
  assertNewWithPolicy(rpcs[0], OLD);
  assert.equal((await f.checkpoint()).ompCheckpointVersion, 1);
});

for (const compacted of [false, true]) {
  test(`standard ACP systemPrompt: refreshes tools without replacing policy${compacted ? " after compaction" : ""}`, async t => {
    const f = await fixture(t);
    let connection!: TierConnection;
    const runtime = f.start({ standard: true, resume: true }, peer => { connection = peer; });
    const history = [user("FIRST_TURN")];
    const answer = completed(await turn(runtime, history, OLD, { tools: [read] }));
    const wire = f.wires[0];
    const id = (await f.checkpoint()).acpSessionId;
    const [created] = lifecycle(wire);
    assertNewWithPolicy(created, OLD);
    assert.ok(created.serverNames?.includes("pi-bridge"));
    const setInstructions = t.mock.method(connection, "setOmpSystemInstructions");
    const offset = wire.requests().length;
    if (compacted) await wire.compact(id);
    const tools = [read, search];
    history.push(answer, user("UPDATED_TOOLS"));
    const next = completed(await turn(runtime, history, OLD, { tools }));
    const delta = wire.requests().slice(offset);
    assert.deepEqual(delta.map(rpc => [rpc.method, rpc.sessionId]), [["session/resume", id], ["session/prompt", id]]);
    const [resumed, prompt] = delta;
    assert.ok(resumed.serverNames?.includes("pi-bridge"));
    assert.equal(append(resumed), append(created));
    const instructions = prompt.prompt?.find(block => block.resource?.uri === "urn:omp:antigravity-acp:instructions");
    if (compacted) assert.ok(instructions?.resource?.text?.includes(OLD));
    else assert.equal(instructions, undefined);

    const beforeUnchanged = wire.requests().length;
    completed(await turn(runtime, [...history, next, user("UNCHANGED_TOOLS")], OLD, { tools }));
    assertWarmDelta(wire, beforeUnchanged, id, "UNCHANGED_TOOLS", ["session/prompt"]);
    assert.equal(setInstructions.mock.callCount(), 0);
    assert.equal(f.wires.length, 1);
  });
}

for (const scenario of ["policy only", "last tool removed", "model switched", "resume already selected the requested model", "tool result pruned"] as const) {
  test(`${scenario}: an instruction edit replaces Slot 2 in place with no history seed`, async t => {
    const f = await fixture(t);
    const runtime = f.start({ onResume: ["ok", scenario === "resume already selected the requested model" ? "model-drift" : "ok"] });
    const tools = scenario === "last tool removed" ? [read] : [];
    const olderResult = result("prior-read", "FULL_PRIOR_READ");
    const history = scenario === "tool result pruned" ? [user("OLDER_QUESTION"), olderResult, user("FIRST_TURN")] : [user("FIRST_TURN")];
    const answer = completed(await turn(runtime, history, OLD, { tools }));
    const previous = await f.checkpoint();
    const wire = f.wires[0];
    const offset = wire.requests().length;
    const switched = scenario === "model switched" || scenario === "resume already selected the requested model";
    const prefix = scenario === "tool result pruned"
      ? [history[0], { ...result("prior-read", "PRUNED_READ"), prunedAt: 2 }, history[2]]
      : history;
    completed(await turn(runtime, [...prefix, answer, user("WARM_NEXT")], NEW, { model: switched ? otherModel : model }));
    assert.equal(f.wires.length, 1);
    const delta = assertWarmDelta(wire, offset, previous.acpSessionId, "WARM_NEXT", scenario === "model switched"
      ? ["session/resume", "session/set_model", "session/prompt"] : undefined);
    assert.ok(append(delta[0])?.includes(NEW));
    assert.doesNotMatch(append(delta[0]) ?? "", /POLICY_OLD/);
    if (scenario === "last tool removed") {
      assert.deepEqual(antigravity(lifecycle(wire)[1])?.eagerMcpServers, ["pi-bridge"]);
      assert.deepEqual(antigravity(delta[0])?.eagerMcpServers, []);
      assert.doesNotMatch(append(delta[0]) ?? "", /OMP tools exposed by|\bomp_(?:read|task)\b/);
    }
    if (scenario === "model switched") assert.equal(delta[1].modelId, otherModel.id);
    if (switched) assert.equal(delta.at(-1)?.modelAtPrompt, otherModel.id);
    assert.equal(f.diagnostics.status().rebuilds.count, 0);
    assert.equal(f.diagnostics.status().stages["history.seed.step"], undefined);
    const saved = await f.checkpoint();
    assert.equal(saved.acpSessionId, previous.acpSessionId);
    assert.ok(saved.ompInstructionsFingerprint);
    assert.notEqual(saved.ompInstructionsFingerprint, previous.ompInstructionsFingerprint);
    assert.equal(saved.ompCheckpointVersion, 2);
  });
}

for (const scenario of ["tools", "tools refused", "tools + policy + compaction"] as const) {
  test(`${scenario}: refreshes once with the new projection, then sends only deltas`, async t => {
    const f = await fixture(t);
    const projections: string[][] = [];
    const runtime = f.start({ onResume: ["ok", scenario === "tools refused" ? "method-not-found" : "ok"] }, connection => {
      const setNames = t.mock.method(connection, "setOmpProjectedToolNames");
      const resume = connection.resumeSession.bind(connection);
      t.mock.method(connection, "resumeSession", (...args: Parameters<TierConnection["resumeSession"]>) => {
        projections.push([...(setNames.mock.calls.at(-1)?.arguments[0] ?? [])]);
        return resume(...args);
      });
    });
    const history = [user("FIRST_TURN")];
    const answer = completed(await turn(runtime, history, OLD, { tools: [read] }));
    const wire = f.wires[0];
    const id = (await f.checkpoint()).acpSessionId;
    const offset = wire.requests().length;
    const compound = scenario === "tools + policy + compaction";
    if (compound) await wire.compact(id);
    const policy = compound ? NEW : OLD;
    const tools = [read, search];
    history.push(answer, user("UPDATED_TOOLS"));
    const next = completed(await turn(runtime, history, policy, { tools }));
    const [refreshed] = assertWarmDelta(wire, offset, id, "UPDATED_TOOLS");
    assert.ok(append(refreshed)?.includes(policy));
    assert.deepEqual(projections, [["read"], ["read", "search"]]);
    const beforeUnchanged = wire.requests().length;
    completed(await turn(runtime, [...history, next, user("UNCHANGED_TOOLS")], policy, { tools: [read, { ...search }] }));
    assertWarmDelta(wire, beforeUnchanged, id, "UNCHANGED_TOOLS", ["session/prompt"]);
    assert.equal(f.wires.length, 1);
    assert.equal(f.diagnostics.status().rebuilds.count, 0);
  });
}

test("a failed dispatch checkpoint leaves an already-synced tool refresh pending for retry", async t => {
  const f = await fixture(t);
  const runtime = f.start();
  const first = user("FIRST_TURN");
  const answer = completed(await turn(runtime, [first], OLD, { tools: [read] }));
  const wire = f.wires[0];
  const id = (await f.checkpoint()).acpSessionId;
  const offset = wire.requests().length;
  const next = [first, answer, user("RETRY_TOOLS")];
  const tools = [read, search];
  f.store.failDispatch = true;
  assert.match(failureMessage(await turn(runtime, next, OLD, { tools })) ?? "", /before replacing sessions\.json/);
  assert.deepEqual(wire.requests().slice(offset).map(entry => entry.method), ["session/resume"]);
  const retryOffset = wire.requests().length;
  completed(await turn(runtime, next, OLD, { tools }));
  assertWarmDelta(wire, retryOffset, id, "RETRY_TOOLS");
  assert.equal(f.wires.length, 1);
});

for (const reason of ["instructions-changed", "mode-changed"] as const) {
  test(`refresh rebuilds on ${reason} instead of silently continuing with stale policy or mode`, async t => {
    const f = await fixture(t);
    const edit = reason === "instructions-changed";
    const runtime = f.start({ onResume: ["ok", edit ? "method-not-found" : "unsupported-mode"] });
    const question = user("FIRST_TURN");
    const answer = completed(await turn(runtime, [question], OLD, { tools: [read] }));
    const wire = f.wires[0];
    const id = (await f.checkpoint()).acpSessionId;
    const offset = wire.requests().length;
    if (edit) await wire.compact(id);
    const policy = edit ? NEW : OLD;
    completed(await turn(runtime, [question, answer, user("REFRESH")], policy, { tools: [read, search] }));
    assert.deepEqual(wire.requests().slice(offset).map(entry => [entry.method, entry.sessionId]), [["session/resume", id]]);
    assert.equal(f.wires.length, 2);
    assert.notEqual(assertEmptyNewThenResume(f.wires[1], policy), id);
    assert.deepEqual(f.diagnostics.status().rebuilds.byReason, { [`main:${reason}`]: 1 });
  });
}

test("a parked first-turn tool change stays pending until the next idle admission", async t => {
  const f = await fixture(t);
  const runtime = f.start();
  const question = user("PARK_ON_READ");
  const partial = completed(await turn(runtime, [question], OLD, { tools: [read] }), "toolUse");
  const call = partial.content.find(block => block.type === "toolCall");
  assert.ok(call);
  const wire = f.wires[0];
  const id = (await f.checkpoint()).acpSessionId;
  const offset = wire.requests().length;
  const tools = [read, search];
  const history = [question, partial, result(call.id, "READ_SUCCEEDED")];
  const reply = completed(await turn(runtime, history, OLD, { tools }));
  assert.ok(reply.content.some(block => block.type === "text" && block.text.includes("TOOL_REPLY:READ_SUCCEEDED")));
  assert.deepEqual(wire.requests().slice(offset), [], "do not resume a prompt parked on its MCP result");
  history.push(reply, user("AFTER_TOOL_CHANGE"));
  const next = completed(await turn(runtime, history, OLD, { tools }));
  assertWarmDelta(wire, offset, id, "AFTER_TOOL_CHANGE");
  const unchanged = wire.requests().length;
  completed(await turn(runtime, [...history, next, user("AFTER_REFRESH")], OLD, { tools }));
  assertWarmDelta(wire, unchanged, id, "AFTER_REFRESH", ["session/prompt"]);
  assert.equal(f.wires.length, 1);
});

for (const initial of ["permission only", "all omitted"] as const) {
  test(`${initial}: adding read registers a live pi-bridge on a replacement session`, async t => {
    const f = await fixture(t);
    const runtime = f.start();
    const tools = initial === "permission only"
      ? [{ ...read, name: PERMISSION_TOOL_NAME }]
      : [{ ...read, name: "omitted", parameters: Type.String() }];
    const question = user("FIRST_TURN");
    const answer = completed(await turn(runtime, [question], OLD, { tools }));
    const oldId = (await f.checkpoint()).acpSessionId;
    assert.ok(!lifecycle(f.wires[0])[0].serverNames?.includes("pi-bridge"));
    const history = [question, answer, user("PARK_ON_READ")];
    const partial = completed(await turn(runtime, history, OLD, { tools: [read] }), "toolUse");
    const call = partial.content.find(block => block.type === "toolCall");
    assert.ok(call);
    assert.equal(call.name, "read");
    assert.equal(f.wires.length, 2);
    assert.notEqual(assertEmptyNewThenResume(f.wires[1], OLD), oldId);
    assert.ok(lifecycle(f.wires[1]).every(entry => entry.serverNames?.includes("pi-bridge")));
    assert.deepEqual(f.diagnostics.status().rebuilds.byReason, { "main:tools-incompatible": 1 });
    const reply = completed(await turn(runtime, [...history, partial, result(call.id, "READ_SUCCEEDED")], OLD, { tools: [read] }));
    assert.ok(reply.content.some(block => block.type === "text" && block.text.includes("TOOL_REPLY:READ_SUCCEEDED")));
  });
}

for (const notification of ["current_mode_update", "config_option_update"] as const) {
  test(`${notification} during resume is reconciled before prompting on the same session`, async t => {
    const f = await fixture(t);
    const runtime = f.start({ onResume: ["ok", notification] });
    const first = user("FIRST_TURN");
    const answer = completed(await turn(runtime, [first]));
    const previous = await f.checkpoint();
    const wire = f.wires[0];
    const offset = wire.requests().length;
    completed(await turn(runtime, [first, answer, user("MODE_FOLLOWUP")], NEW));
    assert.equal(f.wires.length, 1);
    const modeMethod = notification === "current_mode_update" ? "session/set_mode" : "session/set_config_option";
    const delta = assertWarmDelta(wire, offset, previous.acpSessionId, "MODE_FOLLOWUP", ["session/resume", modeMethod, "session/prompt"]);
    assert.equal(delta[1].modeId ?? delta[1].value, "yolo");
    assert.equal(delta[2].modeAtPrompt, "yolo", "the peer must have applied the requested mode before receiving a prompt");
    assert.equal(f.diagnostics.status().rebuilds.count, 0);
  });
}

test("cross-process v2 restore preserves the prior disk row on a pre-replace failure, then resumes without seeding", async t => {
  const f = await fixture(t);
  const first = f.start();
  const question = user("FIRST_TURN");
  const answer = completed(await turn(first, [question]));
  const old = await f.checkpoint();
  assert.equal(old.ompCheckpointVersion, 2);
  await first.close();
  const oldBytes = await fs.readFile(f.store.file);

  const next = [question, answer, user("RESTART_NEXT")];
  f.store.failDispatch = true;
  const interrupted = f.start();
  assert.match(failureMessage(await turn(interrupted, next, NEW)) ?? "", /before replacing sessions\.json/);
  assert.deepEqual(lifecycle(f.wires[1]).map(entry => [entry.method, entry.sessionId]), [["session/resume", old.acpSessionId]]);
  assert.ok(append(lifecycle(f.wires[1])[0])?.includes(NEW));
  assert.deepEqual(prompts(f.wires[1]), []);
  assert.deepEqual(await fs.readFile(f.store.file), oldBytes, "pre-dispatch failure must not publish the new instructions or mark the old row in flight");
  await interrupted.close();

  completed(await turn(f.start(), next, NEW));
  assertWarmDelta(f.wires[2], 1, old.acpSessionId, "RESTART_NEXT");
  assert.equal(f.diagnostics.status().rebuilds.count, 0);
  assert.equal(f.diagnostics.status().stages["history.seed.step"], undefined);
  const saved = await f.checkpoint();
  assert.equal(saved.acpSessionId, old.acpSessionId);
  assert.equal(saved.ompCheckpointVersion, 2);
  assert.ok(saved.ompInstructionsFingerprint);
  assert.notEqual(saved.ompInstructionsFingerprint, old.ompInstructionsFingerprint);
});

for (const [failure, expectedError] of [
  ["timeout", /session\/resume timed out/],
  ["process-exit", /process exited with code 17|ACP connection closed/i],
  ["eof", /ACP connection closed/i],
] as const) {
  test(`warm resume ${failure}: preserves the prior checkpoint and lets the next attempt resume the same id`, async t => {
    const f = await fixture(t);
    const runtime = f.start(
      { onResume: ["ok", failure] },
      failure === "eof" ? connection => {
        let stderr = "";
        let ended = false;
        connection.process.child.stderr.on("data", (chunk: string | Buffer) => {
          if (ended) return;
          stderr += String(chunk);
          if (stderr.includes("WIRE_AGENT_EOF")) {
            ended = true;
            connection.process.child.stdout.push(null);
          }
        });
      } : undefined,
    );
    const question = user("FIRST_TURN");
    const answer = completed(await turn(runtime, [question]));
    const old = await f.checkpoint();
    assert.equal(old.ompCheckpointVersion, 2);
    assert.equal(old.ompInFlight, false);
    const original = await fs.readFile(f.store.file);
    const wire = f.wires[0];
    const offset = wire.requests().length;
    const next = [question, answer, user("RETRY_AFTER_TRANSPORT_LOSS")];

    const failed = await turn(runtime, next, NEW);
    const attempted = wire.requests().slice(offset);
    assert.deepEqual(attempted.map(({ method, sessionId }) => [method, sessionId]), [["session/resume", old.acpSessionId]]);
    assert.ok(append(attempted[0])?.includes(NEW));
    assert.deepEqual(f.wires.slice(1).flatMap(connection => connection.requests().map(entry => entry.method)), [],
      "pre-dispatch transport loss must not issue session/new or prompt through a replacement connection");
    assert.match(failureMessage(failed) ?? "", expectedError);
    assert.deepEqual(await fs.readFile(f.store.file), original, "the failed turn must leave the completed v2 row intact");

    completed(await turn(runtime, next, NEW));
    assert.equal(f.wires.length, 2, "retry must open one fresh ACP transport");
    const [replacement] = assertWarmDelta(f.wires[1], 1, old.acpSessionId, "RETRY_AFTER_TRANSPORT_LOSS");
    assert.ok(append(replacement)?.includes(NEW));
    const saved = await f.checkpoint();
    assert.equal(saved.acpSessionId, old.acpSessionId);
    assert.equal(saved.ompCheckpointVersion, 2);
    assert.equal(saved.ompInFlight, false);
    assert.ok(saved.ompInstructionsFingerprint);
    assert.notEqual(saved.ompInstructionsFingerprint, old.ompInstructionsFingerprint);
    assert.equal(f.diagnostics.status().rebuilds.count, 0);
  });
}

for (const origin of ["initial resume rejected", "server did not advertise resume"] as const) {
  test(`${origin}: a later resume-capable process parks v1 and installs fresh v2`, async t => {
    const f = await fixture(t);
    const first = f.start(origin === "initial resume rejected" ? { onResume: ["method-not-found"] } : { resume: false });
    const firstQuestion = user("FIRST_TURN");
    const firstAnswer = completed(await turn(first, [firstQuestion]));
    const old = await f.checkpoint();
    assert.equal(old.ompCheckpointVersion, 1);
    const wire = lifecycle(f.wires[0]);
    if (origin === "initial resume rejected") {
      assert.deepEqual(wire.map(entry => entry.method), ["session/new", "session/resume", "session/new"]);
      const discarded = assertEmptyNewThenResume(f.wires[0], OLD);
      assert.notEqual(discarded, old.acpSessionId);
      assert.equal((await f.ledger()).find(entry => entry.id === discarded)?.replaced, true);
    } else assert.deepEqual(wire.map(entry => entry.method), ["session/new"]);
    assertNewWithPolicy(wire.at(-1)!, OLD);
    assert.equal(old.acpSessionId, wire.at(-1)?.sessionId);
    await first.close();

    const second = f.start();
    const followup = [firstQuestion, firstAnswer, user("AFTER_CUTOVER")];
    const answer = completed(await turn(second, followup, NEW));
    const id = assertEmptyNewThenResume(f.wires[1], NEW);
    assert.notEqual(id, old.acpSessionId);
    assert.deepEqual(lifecycle(f.wires[1]).map(entry => entry.sessionId), [id, id]);
    assert.equal((await f.checkpoint()).ompCheckpointVersion, 2);
    await second.close();

    completed(await turn(f.start(), [...followup, answer, user("AFTER_REOPEN")], NEW));
    assertWarmDelta(f.wires[2], 1, id!, "AFTER_REOPEN");
    assert.equal(f.retire.mock.calls.filter(call => call.arguments[1] === old.acpSessionId).length, 0);
    assert.deepEqual((await f.checkpoint()).ompDirectory?.parked.map(branch => branch.acpSessionId), [old.acpSessionId]);
  });
}

test("a cross-process session/load fallback reuses the id but persists a non-replaceable v1 checkpoint", async t => {
  const f = await fixture(t);
  const first = f.start();
  const question = user("FIRST_TURN");
  const answer = completed(await turn(first, [question]));
  const old = await f.checkpoint();
  assert.equal(old.ompCheckpointVersion, 2);
  await first.close();

  const restored = f.start({ load: true, onResume: ["method-not-found"] });
  const continuation = [question, answer, user("LOADED_NEXT")];
  const next = completed(await turn(restored, continuation));
  assertWarmDelta(f.wires[1], 1, old.acpSessionId, "LOADED_NEXT", ["session/resume", "session/load", "session/prompt"]);
  const saved = await f.checkpoint();
  assert.equal(saved.acpSessionId, old.acpSessionId);
  assert.equal(saved.ompInstructionsFingerprint, old.ompInstructionsFingerprint);
  assert.equal(saved.ompCheckpointVersion, 1);

  const offset = f.wires[1].requests().length;
  completed(await turn(restored, [...continuation, next, user("AFTER_LOAD_EDIT")], NEW));
  assert.deepEqual(f.wires[1].requests().slice(offset).filter(entry => entry.method === "session/resume"), []);
  assert.notEqual(assertEmptyNewThenResume(f.wires[2], NEW), old.acpSessionId);
  assert.deepEqual(f.diagnostics.status().rebuilds.byReason, { "main:instructions-changed": 1 });
});

for (const scenario of ["timeout", "bad-frame", "close-during-discard"] as const) {
  test(`initial resume ${scenario}: a closing live process gets no fallback session/new`, { timeout: 5_000 }, async t => {
    const f = await fixture(t);
    const release = Promise.withResolvers<void>();
    f.onShutdown.push(release.resolve);
    const states: Array<{ alive: boolean; closing: unknown }> = [];
    let newAttempts = 0;
    const runtime = f.start({ onResume: [scenario === "close-during-discard" ? "method-not-found" : scenario] }, connection => {
      let discarded = false;
      let closing = false;
      const closeProcess = connection.process.close.bind(connection.process);
      const close = connection.close.bind(connection);
      const discard = connection.discardSession.bind(connection);
      // Keep the real child's exit behind a gate. Both runtime guards must
      // decide while the OS process is still alive, not after `exit` wins.
      t.mock.method(connection.process, "close", async () => {
        await release.promise;
        return closeProcess();
      });
      t.mock.method(connection, "close", () => {
        if (discarded || closing) release.resolve();
        closing = true;
        return close();
      });
      t.mock.method(connection, "discardSession", async (id: string) => {
        const transportState = () => ({ alive: connection.process.alive, closing: connection.closing === true });
        states.push(transportState());
        await discard(id);
        if (scenario === "close-during-discard") void connection.close();
        states.push(transportState());
        discarded = true;
      });
      // A broken input stream could prevent an attempted request from
      // reaching the peer, so observe both the call and the wire.
      const newSession = connection.newSession.bind(connection);
      t.mock.method(connection, "newSession", (...args: Parameters<TierConnection["newSession"]>) => {
        newAttempts++;
        return newSession(...args);
      });
    });
    const events = await turn(runtime, [user("FIRST_TURN")]);
    const wire = f.wires[0];
    assert.deepEqual(states, [
      { alive: true, closing: scenario !== "close-during-discard" }, { alive: true, closing: true },
    ]);
    assert.equal(newAttempts, 1, "the runtime must not even attempt a second session/new");
    assert.deepEqual(lifecycle(wire).map(entry => entry.method), ["session/new", "session/resume"]);
    assert.deepEqual(prompts(wire), []);
    assert.match(failureMessage(events) ?? "", scenario === "timeout" ? /session\/resume timed out/
      : scenario === "bad-frame" ? /malformed|invalid|JSON/i : /Method not found/i);
    assert.equal(await f.store.get(chat), undefined);
    const discarded = lifecycle(wire)[0].sessionId;
    assert.equal((await f.ledger()).find(entry => entry.id === discarded)?.replaced, true);
  });
}

for (const reason of ["prefix-mismatch", "history-shortened", "method-not-found", "unsupported-mode"] as const) {
  test(`compound edit: ${reason} is attributed to the actual rebuild cause`, async t => {
    const precheck = reason === "prefix-mismatch" || reason === "history-shortened";
    const shortened = reason === "history-shortened";
    const f = await fixture(t);
    const runtime = f.start({ onResume: ["ok", precheck ? "ok" : reason] });
    const question = user(shortened ? "EMPTY_OUTPUT_TURN" : "FIRST_TURN");
    const first = shortened ? [user("TRUNCATED_PRIOR_HISTORY"), question] : [question];
    const answer = completed(await turn(runtime, first));
    const old = await f.checkpoint();
    if (shortened) assert.equal(old.ompExpectedAssistantHasOutput, false);
    const warmWire = f.wires[0];
    const offset = warmWire.requests().length;
    const request = user("COMPOUND_FOLLOWUP");
    const next = shortened ? [request] : [reason === "prefix-mismatch" ? user("EDITED_USER_PREFIX") : question, answer, request];
    completed(await turn(runtime, next, NEW));
    assert.equal(f.wires.length, 2);
    const attempted = warmWire.requests().slice(offset).filter(entry => entry.method === "session/resume");
    assert.deepEqual(attempted.map(entry => entry.sessionId), precheck ? [] : [old.acpSessionId]);
    assert.equal(warmWire.requests().slice(offset).some(entry => entry.method === "session/prompt"), false);
    assert.notEqual(assertEmptyNewThenResume(f.wires[1], NEW), old.acpSessionId);
    const { byReason, recent } = f.diagnostics.status().rebuilds;
    assert.deepEqual(byReason, { [`main:${precheck ? reason : "instructions-changed"}`]: 1 });
    if (reason === "prefix-mismatch") {
      const mismatch = recent[0]?.firstMismatch;
      assert.ok(mismatch, "the rebuild reports where the non-system edit was first observed");
      assert.equal(mismatch.expectedRole, "user");
      assert.equal(mismatch.actualRole, "user");
      assert.equal(mismatch.reason, "digest-mismatch");
    }
  });
}

test("a parked MCP tool continues under the original policy and replaces instructions only on the next idle turn", async t => {
  const f = await fixture(t);
  const runtime = f.start();
  const question = user("PARK_ON_READ");
  const tools = [read];
  const partial = completed(await turn(runtime, [question], OLD, { tools }), "toolUse");
  const tool = partial.content.find(block => block.type === "toolCall");
  assert.ok(tool, "the real MCP bridge must yield the read call to OMP");
  assert.equal(tool.name, "read");
  const old = await f.checkpoint();
  assert.equal(old.ompInFlight, true);
  const wire = f.wires[0];
  const offset = wire.requests().length;
  const continuation = [question, partial, result(tool.id, "READ_SUCCEEDED")];
  const resumed = completed(await turn(runtime, continuation, NEW, { tools }));
  assert.ok(resumed.content.some(block => block.type === "text" && block.text.includes("TOOL_REPLY:READ_SUCCEEDED")));
  assert.deepEqual(wire.requests().slice(offset), [], "the original ACP prompt receives the result without a second prompt or resume");
  const settled = await f.checkpoint();
  assert.equal(settled.acpSessionId, old.acpSessionId);
  assert.equal(settled.ompInstructionsFingerprint, old.ompInstructionsFingerprint);
  assert.equal(settled.ompInFlight, false);

  completed(await turn(runtime, [...continuation, resumed, user("AFTER_TOOL")], NEW, { tools }));
  assert.equal(f.wires.length, 1);
  const [replacement] = assertWarmDelta(wire, offset, old.acpSessionId, "AFTER_TOOL");
  assert.ok(append(replacement)?.includes(NEW));
  assert.notEqual((await f.checkpoint()).ompInstructionsFingerprint, old.ompInstructionsFingerprint);
  assert.equal(f.diagnostics.status().rebuilds.count, 0);
});
