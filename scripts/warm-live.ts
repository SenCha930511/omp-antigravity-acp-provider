// The CLI gate must work before npm install. Load the ACP client and MCP
// dependencies only after explicit opt-in, inside the redacted error boundary.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { InitializeResponse, McpServer, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { writeJsonAtomic } from "../extension/fs-atomic.ts";
import { resolveAdapterStateDir } from "../extension/state-path.ts";
import { choices, selector } from "../extension/selectors.ts";
import { isCanonicalForkMessageId, sessionRoutingRequest, supportsReplaceableSystemPrompt,
  supportsTargetedSessionFork, WARM_REWIND_EVIDENCE } from "../extension/tool-routing.ts";
import type { TierConnection } from "../extension/tier-connection.ts";
import type { AntigravityConnectionHandlers } from "../extension/runtime/acp/connection.ts";

export const nonce = () => randomBytes(8).toString("hex");
export const markers = (text: string) => text.match(/\b[0-9a-f]{16}\b/g) ?? [];

export type RewindScenario = "zero-v2" | "thinking" | "partial" | "completed-v1" | "completed-v2" |
  "tool" | "multi-turn" | "resume" | "cross-process" | "chain-cut" | "chain-ancestor";
type Scenario = "fork" | "rewind" | "zero-v1" | RewindScenario;
type Stage = "arguments" | "initialize" | "capabilities" | "new" | "configure" | "prompt" | "cancel" |
  "fork" | "unload" | "resume" | "replay" | "transcript" | "tools" | "cleanup" | "evidence" |
  "answer" | "usage" | "anchor" | "stop" | "activity" | "policy" | "history" | "receipt";
interface Progress { scenario: Scenario; stage: Stage }
interface Resource { close(): Promise<void> }
interface WarmGate {
  cwd: string;
  stage(value: Stage): void;
  scenario(value: Scenario): void;
  register(id: string): string;
  track<T extends Resource>(resource: T): T;
  agent: NonNullable<InitializeResponse["agentInfo"]>;
  initialize: InitializeResponse;
  connection: TierConnection;
  reconnect(): Promise<TierConnection>;
  configure(client: TierConnection, id: string, effort?: "high" | "low"): Promise<void>;
  prompt(client: TierConnection, id: string, text: string, cancel?: Cancellation, receiptMarker?: string): Promise<Transcript>;
  anchor(turn: Transcript): string;
  unload(client: TierConnection, id: string): Promise<void>;
  reader(): Promise<(id: string, mcpServers?: McpServer[]) => Promise<Transcript>>;
}

export async function runWarmLive(name: "fork" | "rewind", verify: (gate: WarmGate) => Promise<void>) {
  const progress: Progress = { scenario: name, stage: "arguments" };
  const usage = `Usage: bun scripts/verify-warm-${name}-live.ts --live [--agy /absolute/path/to/agy]${name === "fork" ? " [--cancel-after-ms 100]" : ""}
Requires a signed-in official agy ACP >= 1.5.31 and Gemini 3.8 Flash or Gemini 4 Neon. Consumes quota and creates ACP sessions.
Uses a temporary workspace and synthetic data. ACP session history may remain in the agy profile.${name === "rewind" ? "\nRuns a synthetic local MCP tool. Clears prior verification for this OMP profile and records the server version only on a complete pass." : ""}`;
  try {
    const { values } = parseArgs({ options: {
      live: { type: "boolean" }, help: { type: "boolean", short: "h" }, agy: { type: "string" },
      ...(name === "fork" && { "cancel-after-ms": { type: "string" as const } }),
    } });
    if (values.help) return console.log(usage);
    if (!values.live) {
      console.error(`Pass --live explicitly; no ACP process was started.\n${usage}`);
      process.exitCode = 1;
      return;
    }
    const delay = Number(values["cancel-after-ms"] ?? 100);
    assert.ok(Number.isSafeInteger(delay) && delay >= 1 && delay <= 1_000);
    assert.ok(values.agy === undefined || path.isAbsolute(values.agy));
    // TierConnection can otherwise print selector values outside this allowlist.
    delete process.env.OMP_ACP_TRACE;
    const evidenceFile = name === "rewind" ? path.join(resolveAdapterStateDir(), WARM_REWIND_EVIDENCE) : undefined;
    if (evidenceFile) {
      // A failed or interrupted revalidation must not preserve a stale pass.
      progress.stage = "evidence";
      await rm(evidenceFile, { force: true });
    }
    progress.stage = "initialize";
    const cwd = await mkdtemp(path.join(os.tmpdir(), `omp-warm-${name}-live-`));
    const resources: Resource[] = [];
    let gate: WarmGate;
    try {
      gate = await createGate(values.agy ?? "agy", cwd, delay, progress, resources);
      await verify(gate);
      progress.stage = "cleanup";
    } finally {
      try {
        await Promise.all(resources.map(resource => resource.close()));
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
    if (evidenceFile) {
      progress.stage = "evidence";
      writeJsonAtomic(evidenceFile, {
        version: 1, agentName: gate.agent.name, agentVersion: gate.agent.version,
      });
    }
    console.log(JSON.stringify({ scenario: name, version: gate.agent.version, result: "passed" }));
  } catch {
    // Never surface argv, ACP errors, child stderr, or model-dependent assertion diffs.
    console.error(JSON.stringify({ scenario: progress.scenario, result: "failed", stage: progress.stage }));
    process.exitCode = 1;
  }
}

// Observe the unfiltered ACP stream, including muted tool and thought traffic.
function observe(id: string, onChunk?: (kind: "thinking" | "partial", text: string) => void, receiptMarker?: string) {
  const result: Transcript = { user: "", assistant: "", thoughts: "", modelActivity: false, unexpected: false,
    anchor: undefined, used: 0, tools: new Map() };
  const onUpdate = ({ sessionId, update }: SessionNotification) => {
    if (sessionId !== id) return;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        if (update.content.type === "text") result.user += update.content.text;
        else result.unexpected = true;
        break;
      case "agent_message_chunk":
        result.modelActivity = true;
        if (update.content.type !== "text") result.unexpected = true;
        else if (update.content.text) {
          result.assistant += update.content.text;
          result.anchor = update.messageId ?? undefined;
          onChunk?.("partial", result.assistant);
        }
        break;
      case "agent_thought_chunk":
        result.modelActivity = true;
        result.anchor = undefined;
        if (update.content.type === "text") {
          result.thoughts += update.content.text;
          onChunk?.("thinking", result.thoughts);
        }
        break;
      case "tool_call":
      case "tool_call_update": {
        result.anchor = undefined;
        const tool = result.tools.get(update.toolCallId) ?? { completed: false, history: "" };
        tool.history += JSON.stringify(update);
        if (update.status) tool.completed = update.status === "completed";
        result.tools.set(update.toolCallId, tool);
        break;
      }
      case "usage_update":
        if (Number.isSafeInteger(update.used) && update.used > 0 && update.size >= update.used) result.used = update.used;
        break;
      case "compaction_update":
      case "compaction_summary_chunk":
      case "plan":
      case "plan_update":
      case "plan_removed":
      case "subagent_update":
        result.unexpected = true;
    }
  };
  const onPermission: NonNullable<AntigravityConnectionHandlers["onPermission"]> = async request => {
    const { title, rawInput } = request.toolCall;
    const once = request.options.find(option => option.kind === "allow_once");
    // Only this prompt exposes the isolated receipt bridge. Never approve
    // another call, a different session, or an enduring permission.
    if (receiptMarker && !result.unexpected && request.sessionId === id && once &&
        title?.includes("pi-bridge") && title.endsWith("omp_rewind_receipt") &&
        rawInput && typeof rawInput === "object" && "marker" in rawInput && rawInput.marker === receiptMarker) {
      receiptMarker = undefined;
      return { outcome: { outcome: "selected", optionId: once.optionId } };
    }
    result.unexpected = true;
    return { outcome: { outcome: "cancelled" } };
  };
  return { result, handlers: { onUpdate, onPermission } };
}

export interface Transcript {
  user: string;
  assistant: string;
  thoughts: string;
  modelActivity: boolean;
  unexpected: boolean;
  anchor: string | undefined;
  used: number;
  tools: Map<string, { completed: boolean; history: string }>;
}

type Cancellation = "zero" | "thinking" | { partial: string };

async function createGate(command: string, cwd: string, delay: number, progress: Progress, resources: Resource[]): Promise<WarmGate> {
  // Keep the adapter dependency graph behind runWarmLive's offline CLI gate.
  const { TierConnection } = await import("../extension/tier-connection.ts");
  const { thoughtRoute } = await import("../extension/model-catalog.ts");
  const options = { cwd, launch: { command, args: ["acp", "--app_data_dir=antigravity-acp"] }, operationTimeoutMs: 15_000 };
  const ids = new Set<string>();
  const track = <T extends Resource>(resource: T) => { resources.push(resource); return resource; };
  const stage = (value: Stage) => { progress.stage = value; };
  const scenario = (value: Scenario) => { progress.scenario = value; };
  const register = (id: string) => {
    assert.ok(!ids.has(id));
    ids.add(id);
    return id;
  };
  async function connect() {
    stage("initialize");
    const connection = track(new TierConnection({ ...options, ompNativeTools: "disabled" }));
    const initialize = await connection.initialize();
    stage("capabilities");
    assert.ok(initialize.agentInfo && supportsTargetedSessionFork(initialize) && supportsReplaceableSystemPrompt(initialize));
    assert.ok(initialize.agentCapabilities?.sessionCapabilities?.close && initialize.agentCapabilities.loadSession);
    return { connection, agent: initialize.agentInfo, initialize };
  }
  const { connection, agent, initialize } = await connect();
  async function reconnect() {
    const next = await connect();
    assert.equal(next.agent.version, agent.version);
    return next.connection;
  }
  let model: string | undefined;
  async function configure(client: TierConnection, id: string, effort: "high" | "low" = "low") {
    stage("configure");
    await client.setMode(id, "default");
    if (!model) {
      const offered = choices(selector(client.getSessionState(id), "model"));
      model = ["gemini-3.8-flash", "gemini-4-neon"].find(candidate => offered.some(choice => choice.value === candidate));
      assert.ok(model);
    }
    await client.setModel(id, thoughtRoute(model, effort));
  }
  async function prompt(client: TierConnection, sessionId: string, text: string, cancel?: Cancellation, receiptMarker?: string) {
    stage(cancel ? "cancel" : "prompt");
    const generation = client.process.generation;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(90_000);
    const { result, handlers } = observe(sessionId, (kind, body) => {
      if ((cancel === "thinking" && kind === "thinking" && body.trim()) ||
        (typeof cancel === "object" && kind === "partial" && body.includes(cancel.partial))) controller.abort();
    }, receiptMarker);
    client.setHandlers(handlers);
    const pending = client.promptWithoutUsageDeltas({ sessionId, prompt: [{ type: "text", text }] },
      AbortSignal.any([controller.signal, deadline]));
    const timer = cancel === "zero" ? setTimeout(() => controller.abort(), delay) : undefined;
    try {
      const response = await pending;
      assert.ok(!deadline.aborted && client.process.alive && !client.closing && client.process.generation === generation);
      stage("activity");
      assert.ok(!result.unexpected && (receiptMarker || !result.tools.size));
      stage(cancel ? "cancel" : "stop");
      if (cancel) {
        assert.ok(controller.signal.aborted && response.stopReason === "cancelled");
        if (cancel === "zero") assert.ok(!result.modelActivity);
        if (cancel === "thinking") assert.ok(result.thoughts.trim() && !result.assistant.trim());
      } else {
        assert.equal(response.stopReason, "end_turn");
        stage("answer");
        assert.ok(result.assistant.trim());
      }
      const cached = response.usage?.cachedReadTokens;
      if (typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0) {
        console.log(JSON.stringify({ scenario: progress.scenario, cachedReadTokens: cached }));
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  function anchor(turn: Transcript) {
    stage("anchor");
    assert.ok(isCanonicalForkMessageId(turn.anchor));
    return turn.anchor;
  }
  async function unload(client: TierConnection, id: string) {
    stage("unload");
    assert.ok(await client.closeSupersededSession(id));
    assert.ok(client.process.alive && !client.closing);
  }
  async function reader() {
    stage("initialize");
    // Runtime connections intentionally suppress session/load history.
    // Use a fresh official SDK connection without the business-output filter.
    const { client, methods, PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk/unstable");
    const { AntigravityProcess } = await import("../extension/runtime/process.ts");
    const { boundedNdjsonStream } = await import("../extension/runtime/acp/bounded-stream.ts");
    const transport = track(new AntigravityProcess(options));
    let handlers: AntigravityConnectionHandlers = {};
    const rpc = client()
      .onNotification(methods.client.session.update, ({ params }) => handlers.onUpdate?.(params))
      .onRequest(methods.client.session.requestPermission, async ({ params }) =>
        await handlers.onPermission?.(params) ?? { outcome: { outcome: "cancelled" } })
      .connect(boundedNdjsonStream(transport.output, transport.input, { closeOnProtocolError: true }));
    const deadline = () => ({ cancellationSignal: AbortSignal.timeout(15_000), stopWaitingOnCancel: true });
    const peer = await rpc.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, deadline());
    assert.ok(peer.protocolVersion === PROTOCOL_VERSION && peer.agentInfo?.name === agent.name &&
      peer.agentInfo.version === agent.version && peer.agentCapabilities?.loadSession);
    return async (id: string, mcpServers: McpServer[] = []) => {
      stage("replay");
      const turn = observe(id);
      handlers = turn.handlers;
      const meta = sessionRoutingRequest({ mcpServers, _meta: {} }, peer,
        "disabled", "", "main", !!mcpServers.length, [], { includeSystemPrompt: false })._meta;
      await rpc.agent.request(methods.agent.session.load, { sessionId: id, cwd, mcpServers, _meta: meta }, deadline());
      stage("transcript");
      assert.ok(!turn.result.unexpected);
      return turn.result;
    };
  }
  return { cwd, stage, scenario, register, track, agent, initialize, connection, reconnect, configure, prompt, anchor, unload, reader };
}
