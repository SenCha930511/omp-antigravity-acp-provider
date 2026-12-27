// A deterministic ACP peer: real stdio framing and loopback MCP, no model.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [log, script] = process.argv.slice(2);
const { resume = true, standard = false, load = false, onResume = [], fork = false,
  version = "1.5.27", onFork = [], onPrompt = [], newId, ignoreCancel = false } = JSON.parse(script);
const pending = new Map();
const sessions = new Map();
const availableModes = [{ id: "yolo", name: "Yolo" }, { id: "default", name: "Default" }];
const availableModels = [{ modelId: "gemini-3.8-flash", name: "Flash" }, { modelId: "fixture-other", name: "Other" }];
const write = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const respond = (id, result) => write({ id, result });
const reject = (id, code, message) => write({ id, error: { code, message } });
const update = (sessionId, update) => write({ method: "session/update", params: { sessionId, update } });
const text = (sessionId, text, messageId) => update(sessionId, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const state = session => ({
  modes: { currentModeId: session.mode, availableModes },
  models: { currentModelId: session.model, availableModels },
});

function attach(id, params) {
  let session = sessions.get(id);
  if (!session) sessions.set(id, session = { mode: "yolo", model: "gemini-3.8-flash" });
  session.mcpServers = params.mcpServers;
  return session;
}

async function readTool(session) {
  const bridge = session.mcpServers.find(server => server.name === "pi-bridge");
  if (!bridge) throw new Error("No MCP bridge on wire");
  const transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
    requestInit: { headers: Object.fromEntries(bridge.headers.map(({ name, value }) => [name, value])) },
  });
  const client = new Client({ name: "controlled-acp-peer", version: "1" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "omp_read", arguments: { path: "/fixture" } });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.content.map(block => block.text).join("\n");
  } finally {
    await client.close();
  }
}

async function handle({ id, method, params = {} }) {
  if (!method) return;
  const sessionId = params.sessionId ?? (method === "session/new" ? newId ?? randomUUID() : undefined);
  const session = sessions.get(sessionId);
  const { mcpServers, ...payload } = params;
  const prompt = params.prompt?.filter(block => block.type === "text").map(block => block.text);
  const seed = prompt?.at(-1)?.endsWith("Reply only with: OK") === true;
  appendFileSync(log, `${JSON.stringify({ method, sessionId, ...payload, seed,
    serverNames: mcpServers?.map(server => server.name), modeAtPrompt: method === "session/prompt" ? session?.mode : undefined,
    modelAtPrompt: method === "session/prompt" ? session?.model : undefined })}\n`);
  switch (method) {
    case "initialize":
      respond(id, {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version },
        agentCapabilities: {
          loadSession: load,
          mcpCapabilities: { http: true },
          promptCapabilities: { embeddedContext: true, ...(fork && { image: true }) },
          sessionCapabilities: { ...(resume && { resume: {} }), ...(standard && { systemPrompt: {} }), ...(fork && { fork: {}, close: {} }) },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        authMethods: [],
      });
      return;
    case "session/new":
      respond(id, { sessionId, ...state(attach(sessionId, params)) });
      return;
    case "session/resume": {
      const action = onResume.shift();
      if (!resume || action === "method-not-found") return reject(id, -32601, "Method not found");
      if (action === "missing") return reject(id, -32002, "Session not found");
      if (action === "compact-then-fail") {
        update(sessionId, { sessionUpdate: "compaction_update", compactionId: "restore", status: "completed" });
        return reject(id, -32603, "Unknown resume outcome");
      }
      if (action === "uncertain") return reject(id, -32603, "Unknown resume outcome");
      if (action === "timeout") return;
      if (action === "process-exit") process.exit(17);
      if (action === "eof") {
        // On POSIX, process.stdout.end() half-closes the socketpair so the
        // parent observes EOF while this peer stays alive. Windows named pipes
        // do not support half-close via uv_shutdown(), so signal the harness
        // over stderr on Windows to close the readable stdout stream while the
        // peer process is still running.
        if (process.platform === "win32") process.stderr.write("WIRE_AGENT_EOF\n");
        else process.stdout.end();
        return;
      }
      if (action === "bad-frame") {
        process.stdout.write('{"jsonrpc":"2.0","id":}\n');
        return;
      }
      const resumed = attach(sessionId, params);
      if (action === "unsupported-mode") {
        resumed.mode = "default";
        return respond(id, { ...state(resumed), modes: { currentModeId: "default", availableModes: [availableModes[1]] } });
      }
      if (action === "current_mode_update" || action === "config_option_update") {
        resumed.mode = "default";
        update(sessionId, action === "current_mode_update" ? { sessionUpdate: action, currentModeId: "default" } : {
          sessionUpdate: action,
          configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
            options: availableModes.map(({ id, name }) => ({ value: id, name })) }],
        });
        return respond(id, {}); // Leave the notification as the confirmed state.
      }
      if (action === "model-drift") resumed.model = "fixture-other";
      respond(id, state(resumed));
      return;
    }
    case "session/fork": {
      const action = onFork.shift();
      if (!fork || !session || action === "unsupported") return reject(id, -32601, "Missing fork source");
      if (action === "reject") return reject(id, -32602, "Invalid step");
      if (action === "uncertain") return reject(id, -32603, "Unknown fork outcome");
      const child = randomUUID();
      const created = attach(child, params);
      const result = { sessionId: child, ...state(created) };
      if (action === "unsupported-mode") result.modes = { currentModeId: "default", availableModes: [availableModes[1]] };
      if (action === "missing-model") delete result.models;
      respond(id, result);
      if (action === "compact-child") update(child, { sessionUpdate: "compaction_update", compactionId: "child", status: "completed" });
      return;
    }
    case "session/close":
      sessions.delete(sessionId);
      return respond(id, {});
    case "session/load":
      if (!load) return reject(id, -32601, "Method not found");
      respond(id, state(attach(sessionId, params)));
      return;
    case "session/set_model":
      session.model = params.modelId;
      respond(id, {});
      return;
    case "session/set_mode":
      session.mode = params.modeId;
      respond(id, {});
      return;
    case "session/set_config_option":
      if (params.configId !== "mode") throw new Error(`Unexpected config ${params.configId}`);
      session.mode = params.value;
      respond(id, { configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: session.mode,
        options: availableModes.map(({ id, name }) => ({ value: id, name })) }] });
      return;
    case "session/prompt": {
      const current = prompt.at(-1);
      if (current.includes("ACP_USAGE_WIRE")) {
        text(sessionId, "WIRE_USAGE_ANSWER");
        update(sessionId, { sessionUpdate: "usage_update", used: 12_345, size: 524_288 });
        return respond(id, { stopReason: "end_turn", usage: { inputTokens: 31, outputTokens: 7, totalTokens: 38 } });
      }
      if (!seed && onPrompt.length) {
        const action = onPrompt.shift();
        if (action.tool) await readTool(session);
        if (action.thought) update(sessionId, {
          sessionUpdate: "agent_thought_chunk", content: { type: "text", text: action.thought }, messageId: action.messageId,
        });
        if (action.text) text(sessionId, action.text.repeat(action.repeat ?? 1), action.messageId);
        if (action.hold) {
          pending.set(sessionId, id);
          update(sessionId, { sessionUpdate: "usage_update", used: 123, size: 524288 });
          return;
        }
        return respond(id, { stopReason: action.stopReason ?? "end_turn" });
      }
      if (seed) text(sessionId, "OK");
      else if (current.includes("PARK_ON_READ")) text(sessionId, `TOOL_REPLY:${await readTool(session)}`);
      else if (!current.includes("EMPTY_OUTPUT_TURN")) text(sessionId, "WIRE_ANSWER");
      respond(id, { stopReason: "end_turn" });
      return;
    }
    case "session/cancel":
      if (!ignoreCancel && pending.has(sessionId)) {
        respond(pending.get(sessionId), { stopReason: "cancelled" });
        pending.delete(sessionId);
      }
      return;
    default:
      reject(id, -32601, `Unexpected method ${method}`);
  }
}

createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  void handle(request).catch(error => reject(request.id, -32603, error.message));
});
