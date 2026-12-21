// Offline stdio peer for the manual gate itself, never an alternate agy mode.
// Process restarts share only synthetic transcripts in the CLI's temporary cwd.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sessions = new Map();
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const respond = (id, result) => send({ id, result });
const emit = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const chunk = (sessionUpdate, text, messageId) => ({ sessionUpdate, content: { type: "text", text }, messageId });
const select = (id, currentValue, values = [currentValue]) => ({ id, name: id, type: "select", currentValue,
  options: values.map(value => ({ name: value, value })) });
const model = process.env.OFFLINE_FAULT === "neon-only" ? "gemini-4-neon" : "gemini-3.8-flash";
const state = session => ({ configOptions: [select("model", model), select("mode", "default"),
  select("thought_level", session.effort, ["low", "high"])] });

async function callTool(server, marker) {
  const response = await fetch(server.url, {
    method: "POST", headers: { authorization: server.headers[0].value, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "omp_rewind_receipt", arguments: { marker } } }),
  });
  const data = (await response.text()).split("\n").find(line => line.startsWith("data: "));
  return JSON.parse(data.slice(6)).result.content[0].text;
}

const frames = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
for await (const line of frames) {
  const { id, method, params } = JSON.parse(line);
  const { sessionId, mcpServers } = params;
  const session = sessions.get(sessionId);
  const slot = /WR_SLOT: (\w+)/.exec(params._meta?.antigravity?.systemPrompt?.append)?.[1];
  switch (method) {
    case "initialize":
      respond(id, { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, fork: {}, resume: {} },
          mcpCapabilities: { http: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
      break;
    case "session/new":
    case "session/fork": {
      const child = randomUUID();
      let turns = [];
      if (session) {
        const cut = session.turns.findIndex(turn => turn.messageId === params._meta.jetbrains.air.fork.messageId);
        const wrong = process.env.OFFLINE_FAULT === "wrong-ancestor" && session.forked && cut === 0;
        turns = session.turns.slice(0, cut + (wrong ? 2 : 1));
      }
      const branch = { turns, slot: slot ?? session?.slot, effort: "low", forked: !!session, mcpServers };
      sessions.set(child, branch);
      respond(id, { sessionId: child, ...state(branch) });
      break;
    }
    case "session/set_config_option":
      session.effort = params.value;
      respond(id, state(session));
      break;
    case "session/close":
      sessions.delete(sessionId);
      respond(id, {});
      break;
    case "session/resume":
    case "session/load": {
      const restored = session ?? JSON.parse(readFileSync(sessionId, "utf8"));
      if (slot) restored.slot = slot;
      restored.mcpServers = mcpServers;
      sessions.set(sessionId, restored);
      if (method === "session/load") for (const turn of restored.turns) {
        emit(sessionId, chunk("user_message_chunk", turn.text));
        for (const update of turn.updates) emit(sessionId, update);
      }
      respond(id, state(restored));
      break;
    }
    case "session/prompt": {
      const text = params.prompt[0].text;
      const marker = /WR_RECORD: (\w+)/.exec(text)[1];
      const messageId = `step-${session.turns.length + 1}`;
      const updates = [];
      const hold = !text.includes("JSON");
      if (hold) {
        if (session.effort === "high") updates.push(chunk("agent_thought_chunk", "Considering arrangements", messageId));
        if (text.includes("lighthouse")) updates.push(chunk("agent_message_chunk", `${marker} A light`, messageId));
      } else {
        let receipt = null;
        if (text.includes("Call omp_rewind_receipt")) {
          const toolCallId = randomUUID();
          const permission = async (value) => {
            const request = randomUUID();
            send({ id: request, method: "session/request_permission", params: {
              sessionId, toolCall: { toolCallId, title: "pi-bridge: omp_rewind_receipt", rawInput: { marker: value } },
              options: [{ kind: "allow_always", optionId: "always", name: "Always" },
                { kind: "allow_once", optionId: "once", name: "Once" }],
            } });
            const reply = JSON.parse((await frames.next()).value);
            return reply.id === request && reply.result?.outcome?.optionId === "once";
          };
          if (process.env.OFFLINE_FAULT !== "none") {
            if (!await permission(process.env.OFFLINE_FAULT === "wrong-marker" ? "wrong" : marker) ||
                (process.env.OFFLINE_FAULT === "repeated" && !await permission(marker))) {
              respond(id, { stopReason: "cancelled" });
              break;
            }
          }
          receipt = await callTool(session.mcpServers[0], marker);
          updates.push({ sessionUpdate: "tool_call", toolCallId, title: "omp_rewind_receipt",
            status: "completed", rawInput: { marker }, rawOutput: receipt });
        }
        const answer = { ack: marker, base: session.turns[0]?.marker ?? marker, slots: [session.slot], receipt };
        updates.push(chunk("agent_message_chunk", JSON.stringify(answer), messageId));
      }
      session.turns.push({ marker, messageId, text, updates });
      writeFileSync(sessionId, JSON.stringify({ ...session, mcpServers: undefined }));
      for (const update of updates) emit(sessionId, update);
      if (hold) session.pending = id;
      else {
        emit(sessionId, { sessionUpdate: "usage_update", used: 500, size: 100_000 });
        respond(id, { stopReason: "end_turn" });
      }
      break;
    }
    case "session/cancel":
      respond(session.pending, { stopReason: "cancelled" });
      break;
    default:
      send({ id, error: { code: -32601, message: "Unexpected operation" } });
  }
}
