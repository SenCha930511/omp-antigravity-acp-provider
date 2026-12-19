import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type { NavigationEvidence } from "../../extension/omp-session-lifecycle.ts";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { Context, Message } from "@earendil-works/pi-ai";
import { Diagnostics, instrumentRuntime } from "../../extension/diagnostics.ts";
import { AntigravityRuntime } from "../../extension/runtime/runtime.ts";
import type { AntigravityModel } from "../../extension/runtime/models.ts";
import { AcpSessionStore } from "../../extension/session-store.ts";
import { SessionCleanup } from "../../extension/session-cleanup.ts";
import { TierConnection } from "../../extension/tier-connection.ts";

export const chat = "fork-chat";
export const model: AntigravityModel = {
  id: "gemini-3.8-flash", name: "Flash", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
  contextWindow: 524288, maxTokens: 32000, reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
export const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
export const answer = { text: "真实回答", messageId: "step-12" };
export const longAnswer = { ...answer, repeat: 120_000 };
export const cancel = { stopReason: "cancelled" };
interface Action { text?: string; thought?: string; repeat?: number; messageId?: string; stopReason?: string; tool?: boolean; hold?: boolean }
interface Script { newId?: string; verified?: boolean; onPrompt?: Action[]; onFork?: string[]; version?: string; resume?: boolean; onResume?: string[] }
interface Turn { navigation?: NavigationEvidence; policy?: string; tools?: Context["tools"]; signal?: AbortSignal; selection?: AntigravityModel }
interface Frame {
  method: string;
  sessionId: string;
  modelAtPrompt?: string;
  prompt?: unknown[];
  _meta: { jetbrains: { air: { fork: { messageId: string } } }; antigravity: { enabledTools: string[]; systemPrompt: { append: string } } };
}

export async function fixture(t: TestContext, withCleanup = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fork-"));
  const store = new AcpSessionStore(path.join(dir, "sessions.json"));
  const cleanup = withCleanup ? new SessionCleanup(dir, path.join(dir, "acp")) : undefined;
  cleanup?.configure("off");
  const compacted = Promise.withResolvers<string>();
  const diagnostics = new Diagnostics(path.join(dir, "diagnostics.json"), true);
  const runtimes: AntigravityRuntime[] = [];
  const peers: TierConnection[] = [];
  const wires: (() => Frame[])[] = [];
  let compact!: (id: string) => void;
  const held = Promise.withResolvers<void>();
  t.after(async () => {
    await Promise.all(runtimes.map(r => r.close()));
    await cleanup?.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  function start(script: Script = {}, configure?: (connection: TierConnection) => void) {
    const receipt = path.join(dir, "warm-rewind-verified.json");
    if (script.verified === false) rmSync(receipt, { force: true });
    else writeFileSync(receipt, JSON.stringify({
      version: 1, agentName: "Antigravity ACP Server", agentVersion: script.version ?? "1.5.32",
    }));
    const runtime = new AntigravityRuntime(options => {
      const log = path.join(dir, `peer-${peers.length}.log`);
      const peer = new TierConnection({ ...options, command: process.execPath,
        ompCleanup: cleanup,
        handlers: { ...options.handlers, onUpdate: notification => {
          if (notification.update.sessionUpdate === "usage_update") held.resolve();
          if (notification.update.sessionUpdate === "compaction_update" && notification.update.status === "completed") {
            compacted.resolve(notification.sessionId);
          }
          return options.handlers?.onUpdate?.(notification);
        } },
        args: [path.resolve("test/fixtures/system-prompt-wire-agent.mjs"), log, JSON.stringify({ version: "1.5.32", fork: true, ...script })],
        ompNativeTools: "disabled", ompUsageMode: "off", operationTimeoutMs: 5000, promptIdleTimeoutMs: 5000 });
      compact = sessionId => { options.handlers!.onUpdate!({ sessionId, update: {
        sessionUpdate: "compaction_update", compactionId: "test", status: "completed" } }); };
      peers.push(peer);
      wires.push(() => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)));
      configure?.(peer);
      return peer;
    }, "yolo", store);
    instrumentRuntime(runtime, diagnostics);
    runtimes.push(runtime);
    return runtime;
  }
  async function turn(messages: Message[], { policy = "base policy", tools = [], selection = model, signal, navigation }: Turn = {}) {
    const runtime = runtimes.at(-1)!;
    const result = await runtime.stream(selection, { messages, tools, systemPrompt: policy }, {
      sessionId: chat, signal, ompNavigation: navigation,
    }).stream.result();
    // The aborted writer can finish before its owner saves the terminal checkpoint.
    if (result.stopReason !== "toolUse") await Reflect.get(runtime, "queues").get(`sid:${chat}`);
    return result;
  }
  async function begin(options?: Turn, messages = [user("ORIGINAL_PRIVATE")]) {
    const reply = await turn(messages, options);
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    return [...messages, reply];
  }
  async function cancelled(prefix: Message[], options?: Turn) {
    const response = await turn([...prefix, user("CANCELLED_PRIVATE")], options);
    assert.equal(response.stopReason, "aborted", response.errorMessage);
  }
  async function checkpoint() {
    const saved = await store.get(chat);
    assert.ok(saved, "missing persisted fork checkpoint");
    return saved;
  }
  return { start, turn, begin, cancelled, checkpoint, store, peers, diagnostics, compact: (id: string) => compact(id),
    held: held.promise, cleanup, compacted: compacted.promise,
    methods: (method: string) => wires.flatMap(read => read()).filter(frame => frame.method === `session/${method}`),
  };
}
