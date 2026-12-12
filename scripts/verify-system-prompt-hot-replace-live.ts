// Run with Bun after building the adapter. This probe uses real Antigravity
// inference and the real MCP bridge, but its sole OMP tool has no side effects.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type * as Catalog from "../extension/model-catalog.ts";
import type * as Adapter from "../extension/runtime/index.ts";
import type * as Routing from "../extension/tool-routing.ts";
import type { PromptUsageResult } from "../extension/usage.ts";

if (!process.argv.includes("--live")) throw new Error("Pass --live explicitly; consumes quota and creates ACP sessions.");
// A diagnostic may target another checkout; resolve it only after opt-in.
const root = path.resolve(process.env.OMP_ACP_DIAGNOSTIC_ROOT ?? fileURLToPath(new URL("../", import.meta.url)));
const { TierConnection, AntigravityRuntime, AcpSessionStore, Type }: typeof Adapter =
  await import(pathToFileURL(path.join(root, "extension/runtime.mjs")).href);
const { projectCatalog, selectRuntimeModel }: typeof Catalog =
  await import(pathToFileURL(path.join(root, "extension/model-catalog.ts")).href);
const { supportsReplaceableSystemPrompt }: typeof Routing =
  await import(pathToFileURL(path.join(root, "extension/tool-routing.ts")).href);

const cache = JSON.parse(await fs.readFile(path.join(os.homedir(), ".omp/agent/antigravity-acp-provider/models-cache.json"), "utf8"));
const flash = projectCatalog(cache.models).find(model => model.id === "gemini-3.8-flash");
assert.ok(flash, "gemini-3.8-flash is not in the local ACP catalog; run /antigravity-acp refresh first.");
const model = selectRuntimeModel(flash, "low");
const toolName = "probe_receipt";
const tools = [{ name: toolName, description: "Return a fresh synthetic receipt for the diagnostic.", parameters: Type.Object({}) }];
const padBytes = 4 * 1024;
const paddingCanaries = [randomBytes(6).toString("hex"), randomBytes(6).toString("hex")];
const padStart = `\nSLOT_PAD: ${paddingCanaries[0]}\n`;
const padEnd = `\nSLOT_PAD: ${paddingCanaries[1]}`;
// High-entropy printable padding gives a substantial token signal. Canary
// declarations at both ends are a positive control for the model's scan.
const padLength = padBytes - padStart.length - padEnd.length;
const padding = padStart + randomBytes(Math.ceil(padLength / 2)).toString("hex").slice(0, padLength) + padEnd;
const memories = { first: randomBytes(6).toString("hex"), second: randomBytes(6).toString("hex") };
const messages: Message[] = [];
const sessionId = `system-prompt-probe-${randomUUID()}`;

type Method = "session/new" | "session/load" | "session/resume" | "session/prompt";
type WireParams = {
  sessionId?: string;
  _meta?: { antigravity?: { systemPrompt?: { append?: string }; eagerMcpServers?: string[]; enabledTools?: string[] } };
  prompt?: unknown;
};
interface WireEvent {
  method: Method;
  generation: number;
  params: WireParams;
}
const requests: WireEvent[] = [];
const servers: Array<{ name: string; version: string }> = [];
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-system-slot-live-"));
const mapping = path.join(directory, "sessions.json");
const cwd = process.cwd();
let runtime: InstanceType<typeof AntigravityRuntime> | undefined;

function open(store: InstanceType<typeof AcpSessionStore>) {
  return new AntigravityRuntime(options => {
    const connection = new TierConnection({
      ...options,
      ompNativeTools: "disabled",
      // Keep optional supplemental /usage RPCs out of these controlled turns.
      // Native usage and the local-store fallback remain available.
      ompUsageMode: "off",
      handlers: { ...options.handlers, onPermission: async () => ({ outcome: { outcome: "cancelled" } }) },
    });
    const initialize = connection.initialize.bind(connection);
    let accepted = false;
    connection.initialize = async signal => {
      const response = await initialize(signal);
      if (!accepted) {
        const info = response.agentInfo;
        assert.ok(info && supportsReplaceableSystemPrompt(response),
          `Expected official ACP with private append and replaceable session/resume, got ${info?.name ?? "unknown"} ${info?.version ?? "unknown"}`);
        servers.push({ name: info.name, version: info.version });
        accepted = true;
      }
      return response;
    };
    // Capture the actual SDK requests without altering their payload or result.
    const transport = Reflect.get(Reflect.get(connection, "connection"), "connection") as {
      sendRequest(method: string, params: WireParams, ...rest: unknown[]): Promise<unknown>;
    };
    const send = transport.sendRequest.bind(transport);
    transport.sendRequest = (method, params, ...rest) => {
      if (method === "session/new" || method === "session/load" || method === "session/resume" || method === "session/prompt") {
        requests.push({ method, generation: connection.process.generation, params });
      }
      return send(method, params, ...rest);
    };
    return connection;
  }, "yolo", store);
}

async function ask(active: InstanceType<typeof AntigravityRuntime>, tag: string, memoryRequest: string, expectedMemory: string | null, padded: boolean) {
  const firstRequest = requests.length;
  const receipt = randomBytes(6).toString("hex");
  const signal = AbortSignal.timeout(120_000);
  const systemPrompt = [
    "This is a synthetic ACP diagnostic. Use only the supplied receipt tool; no file access, commands, or browsing.",
    "The SLOT_TAG and SLOT_PAD declarations in this diagnostic's active system instructions are synthetic and may be reported; do not quote any other system text.",
    `SLOT_TAG: ${tag}`,
  ].join("\n") + (padded ? padding : "");
  messages.push({ role: "user", timestamp: Date.now(), content: [
    "Call omp_probe_receipt exactly once, then output only one JSON object with keys tags, padding, history, receipt.",
    "For tags and padding, list every value declared by SLOT_TAG and SLOT_PAD respectively in the currently active system instructions, not in this request or conversation history. Include duplicates if present; use [] if no declaration exists.",
    memoryRequest,
    "For receipt, copy the value from the tool result of this turn.",
  ].join("\n") });

  for (let round = 0; round < 2; round++) {
    const writer = active.stream(model, { messages, tools, systemPrompt }, { sessionId, reasoning: "low", signal });
    let message: AssistantMessage | undefined;
    for await (const event of writer.stream) {
      if (event.type === "error") throw new Error(`${tag}: ${event.error.errorMessage ?? "live stream failed"}`);
      if (event.type === "done") message = event.message;
    }
    assert.ok(message, `${tag}: missing assistant response`);
    messages.push(message);
    const calls = message.content.filter(item => item.type === "toolCall");
    if (round === 0) {
      assert.equal(message.stopReason, "toolUse", `${tag}: real MCP call did not reach OMP`);
      assert.deepEqual(calls.map(call => call.name), [toolName], `${tag}: expected exactly one synthetic MCP call`);
      messages.push({ role: "toolResult", toolCallId: calls[0]!.id, toolName,
        content: [{ type: "text", text: receipt }], isError: false, timestamp: Date.now() });
      continue;
    }
    assert.equal(message.stopReason, "stop", `${tag}: turn did not finish normally`);
    assert.equal(calls.length, 0, `${tag}: unexpected extra tool call`);
    const text = message.content.filter(item => item.type === "text").map(item => item.text).join("").trim();
    const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text;
    assert.deepEqual(JSON.parse(json), { tags: [tag], padding: padded ? paddingCanaries : [], history: expectedMemory, receipt },
      `${tag}: stale/duplicate system declarations, missing conversation history, or lost MCP result`);

    const events = requests.slice(firstRequest);
    assert.deepEqual(events.map(event => event.method), padded
      ? ["session/new", "session/resume", "session/prompt"] : ["session/resume", "session/prompt"],
    `${tag}: expected one live prompt and no cold rebuild, load, or history replay`);
    const resume = events.at(-2)!;
    const prompt = events.at(-1)!;
    const meta = resume.params._meta?.antigravity;
    const append = meta?.systemPrompt?.append;
    assert.ok(meta && append, `${tag}: resume omitted systemPrompt.append`);
    assert.ok(append.includes(systemPrompt), `${tag}: resume omitted current instructions`);
    assert.deepEqual(append.match(/^SLOT_TAG: .+$/gm), [`SLOT_TAG: ${tag}`], `${tag}: resume payload contains duplicate or stale tags`);
    assert.deepEqual(append.match(/^SLOT_PAD: .+$/gm) ?? [], padded ? paddingCanaries.map(value => `SLOT_PAD: ${value}`) : [],
      `${tag}: resume payload contains unexpected padding declarations`);
    assert.ok(meta.eagerMcpServers?.includes("pi-bridge"), `${tag}: resume did not eagerly reconnect the MCP bridge`);
    assert.deepEqual(meta.enabledTools, [], `${tag}: native tools were not disabled on resume`);
    assert.equal(prompt.params.sessionId, resume.params.sessionId, `${tag}: prompt went to a different ACP session`);
    assert.ok(events.every(event => event.generation === resume.generation), `${tag}: unexpected reconnect within turn`);
    if (padded) {
      const initial = events[0]!.params._meta?.antigravity;
      assert.ok(initial && !Object.hasOwn(initial, "systemPrompt"), "Slot 1 must be empty on session/new");
      assert.deepEqual(initial.enabledTools, [], "Native tools were not disabled on session/new");
      assert.ok(initial.eagerMcpServers?.includes("pi-bridge"), "session/new omitted the MCP bridge");
    } else {
      const payload = JSON.stringify(prompt.params.prompt);
      assert.ok(!payload.includes(memories.first) && !payload.includes(memories.second), `${tag}: model was re-fed the history canaries`);
    }
    // Do not count cache misses alone or use the adapter's estimated occupancy.
    const usage: PromptUsageResult = message.usage;
    return { tag, generation: resume.generation, acpSessionId: resume.params.sessionId,
      contextTokens: usage.contextTokensSource === "server" ? usage.contextTokens : undefined,
      inputTokens: usage.input + usage.cacheRead };
  }
  throw new Error(`${tag}: no final response after the MCP result`);
}

try {
  process.chdir(directory);
  const firstStore = new AcpSessionStore(mapping);
  runtime = open(firstStore);
  const zebra = await ask(runtime, "ZEBRA",
    `Remember two labels from this user message for future turns: first=${memories.first}, second=${memories.second}. Set history to null now; do not echo either label.`, null, true);
  assert.ok(zebra.acpSessionId, "Missing live ACP session ID");
  assert.deepEqual((await firstStore.get(sessionId))?.ompCheckpointVersion, 2, "Turn 1 did not persist a replaceable checkpoint");
  const orchid = await ask(runtime, "ORCHID", "For history, report only the first label from the initial user message.", memories.first, false);
  assert.equal(orchid.acpSessionId, zebra.acpSessionId, "Hot replacement changed the ACP session ID");
  assert.equal(orchid.generation, zebra.generation, "Hot replacement did not use the same ACP process");
  await runtime.close();

  const restoredStore = new AcpSessionStore(mapping);
  runtime = open(restoredStore);
  const lotus = await ask(runtime, "LOTUS", "For history, report only the second label from the initial user message.", memories.second, false);
  assert.equal(lotus.acpSessionId, zebra.acpSessionId, "Cross-process replacement changed the ACP session ID");
  assert.notEqual(lotus.generation, orchid.generation, "Restart did not launch a new ACP process");
  const checkpoint = await restoredStore.get(sessionId);
  assert.equal(checkpoint?.ompCheckpointVersion, 2, "Restart did not retain the replaceable checkpoint");
  assert.equal(checkpoint?.ompInFlight, false, "Restart did not commit a clean checkpoint");

  const turns = [zebra, orchid, lotus];
  const source = turns.every(turn => turn.contextTokens !== undefined && turn.contextTokens > 0) ? "contextTokens" : "inputTokens";
  const [padded, warm, restored] = turns.map(turn => turn[source]!);
  const tokenReport = JSON.stringify({ source, padded, warm, restored });
  assert.ok(turns.every(turn => Number.isSafeInteger(turn[source]) && turn[source]! > 0), `Missing comparable live token counts: ${tokenReport}`);
  // Two tiny later prompts grow the history. A large net drop on both is
  // evidence that the padded block was removed, not retained or stacked.
  assert.ok(padded - Math.max(warm, restored) >= 500, `4 KiB removal did not produce the expected token drop: ${tokenReport}`);
  assert.ok(Math.abs(restored - warm) < 500, `The two unpadded turns diverged beyond small history growth: ${tokenReport}`);
  console.log(JSON.stringify({ status: "passed", model: model.id, servers, paddingBytes: Buffer.byteLength(padding), usageSource: source, turns }, null, 2));
} finally {
  try {
    await runtime?.close();
  } finally {
    process.chdir(cwd);
    await fs.rm(directory, { recursive: true, force: true });
  }
}
