// Offline ACP peer for real OMP sessions. The transport may be torn down and
// reopened; only explicitly loaded sessions can be prompted, forked or closed.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const state = process.argv[2];
const log = entry => appendFileSync(join(state, "trace.jsonl"), JSON.stringify({ ...entry, pid: process.pid }) + "\n");
const billing = process.env.OMP_ACP_SESSION_TEST_BILLING_USAGE === "1";
const write = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
const loaded = new Map();
const file = id => join(state, `${id}.json`);
const model = "gemini-3.8-flash";
const selectors = {
  modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
  models: { currentModelId: model, availableModels: [{ modelId: model, name: "Flash" }] },
};
function attach(id, turns, servers) {
  loaded.set(id, { turns, servers });
  writeFileSync(file(id), JSON.stringify(turns));
}

async function readWitness(session, index) {
  const bridge = session.servers.find(server => server.name === "pi-bridge");
  const client = new Client({ name: "offline-rewind", version: "1" }, { capabilities: {} });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), {
      requestInit: { headers: Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value])) },
    }));
    const result = await client.callTool({ name: "omp_read", arguments: { path: `witness-${index}.txt` } });
    if (result.isError || !JSON.stringify(result.content).includes(`PRIVATE_TOOL_RESULT_${index}`)) {
      throw new Error(`Unexpected read result: ${JSON.stringify(result.content).slice(0, 300)}`);
    }
  } finally { await client.close(); }
}

async function handle({ id, method, params = {} }) {
  const respond = result => write({ id, result });
  const reject = message => write({ id, error: { code: -32602, message } });
  const { sessionId, mcpServers } = params;
  const update = update => write({ method: "session/update", params: { sessionId, update } });
  if (method === "initialize") return respond({ protocolVersion: 1,
    agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" }, authMethods: [],
    agentCapabilities: { loadSession: true, mcpCapabilities: { http: true },
      sessionCapabilities: { resume: {}, fork: {}, close: {} }, promptCapabilities: { embeddedContext: true, image: true },
      _meta: { antigravity: { systemPrompt: { append: true } } } },
  });
  if (method === "session/new") {
    const created = randomUUID();
    attach(created, [], mcpServers);
    log({ kind: "new", id: created, requestId: process.argv[3] || undefined });
    return respond({ sessionId: created, ...selectors });
  }
  if (method === "session/resume" || method === "session/load") {
    const expired = join(state, "reject-resume");
    if (!existsSync(file(sessionId)) || (existsSync(expired) && readFileSync(expired, "utf8") === sessionId)) {
      log({ kind: "resume-rejected", id: sessionId });
      return reject("Session not found");
    }
    const turns = JSON.parse(readFileSync(file(sessionId), "utf8"));
    attach(sessionId, turns, mcpServers);
    log({ kind: "resume", id: sessionId, retained: turns.map(turn => turn.label) });
    return respond(selectors);
  }
  const session = loaded.get(sessionId);
  if (!session) return reject(`No session loaded for ${method}`);
  switch (method) {
    case "session/fork": {
      const messageId = params._meta?.jetbrains?.air?.fork?.messageId;
      const cut = session.turns.findIndex(turn => turn.messageId === messageId && turn.completed);
      if (cut < 0) return reject("Invalid fork boundary");
      const child = randomUUID();
      const turns = session.turns.slice(0, cut + 1);
      attach(child, turns, mcpServers);
      log({ kind: "fork", source: sessionId, id: child, messageId, retained: turns.map(turn => turn.label) });
      return respond({ sessionId: child, ...selectors });
    }
    case "session/close":
      loaded.delete(sessionId);
      log({ kind: "close", id: sessionId });
      return respond({});
    case "session/cancel":
      if (session.cancel) {
        log({ kind: "cancel", id: sessionId });
        session.cancel();
        delete session.cancel;
      }
      return;
    case "session/prompt": {
      const input = params.prompt.map(block => block.text ?? block.resource?.text ?? "").join("\n");
      const current = params.prompt.filter(block => block.type === "text").at(-1)?.text?.trim() ?? "";
      const hiddenSeed = current.endsWith("Reply only with: OK");
      const label = current.match(/^(?:RW|CONTINUITY)_[A-Z0-9_]+/)?.[0];
      const messageId = `step-${session.turns.length * 2 + 1}`;
      // Fixture tokenizer: one UTF-16 code unit per token of actual retained input.
      const turn = { label, messageId, tokens: input.length, completed: false };
      session.turns.push(turn);
      appendFileSync(join(state, "requests.jsonl"), JSON.stringify({ sessionId, prompt: params.prompt }) + "\n");
      log({ kind: "prompt", id: sessionId, label, messageId, hiddenSeed, labels: input.match(/RW_[A-Z0-9_]+|CONTINUITY_WARM_\d+/g) ?? [],
        history: params.prompt.some(block => block.resource?.uri?.endsWith(":history")), toolResult: input.includes("PRIVATE_TOOL_RESULT") });
      if (label === "RW_THINKING" || label === "RW_PARTIAL" || label === "RW_ZERO") {
        writeFileSync(file(sessionId), JSON.stringify(session.turns));
        session.cancel = () => respond({ stopReason: "cancelled" });
        if (label !== "RW_ZERO") update({ sessionUpdate: label === "RW_THINKING" ? "agent_thought_chunk" : "agent_message_chunk",
          messageId, content: { type: "text", text: "Interrupted output." } });
        log({ kind: "held", label, id: sessionId });
        return;
      }
      if (label === "RW_TOOL" || label === "RW_TOOLS") {
        const count = label === "RW_TOOLS" ? 6 : 1;
        for (let i = 0; i < count; i++) {
          const toolCallId = `${messageId}-read-${i}`;
          update({ sessionUpdate: "tool_call", toolCallId, title: "omp_read", status: "in_progress" });
          await readWitness(session, i);
          log({ kind: "tool-delivered", id: sessionId });
          update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
        }
      }
      if (label === "RW_TIMED") {
        update({ sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: "Offline thought." } });
      }
      turn.completed = true;
      writeFileSync(file(sessionId), JSON.stringify(session.turns));
      update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: hiddenSeed ? "OK" : "Offline answer." } });
      // Only the billing regression models cumulative cached tokens and a
      // server-side occupancy drop. Rewind tests use actual retained input.
      const used = billing ? (label === "CONTINUITY_WARM_0" ? 60_000 : 5_000) : session.turns.reduce((n, turn) => n + turn.tokens, 0);
      update({ sessionUpdate: "usage_update", used, size: 1_000_000 });
      return respond({ stopReason: "end_turn", ...(billing ? {
        usage: { inputTokens: 2_888_743, cachedReadTokens: 2_888_743, outputTokens: 14_778, totalTokens: 2_903_521 },
      } : {}) });
    }
    default: return reject(`Unexpected method ${method}`);
  }
}
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  void handle(request).catch(error => {
    log({ kind: "peer-error", message: error.message });
    write({ id: request.id, error: { code: -32603, message: error.message } });
  });
});
