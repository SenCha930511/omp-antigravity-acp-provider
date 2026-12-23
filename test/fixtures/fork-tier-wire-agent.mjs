import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sessions = new Map();
const awaitingPermission = new Map();
const usageCommands = process.env.FORK_TIER_USAGE ? [{ name: "usage", description: "Show usage" }] : undefined;
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const respond = (id, result) => send({ id, result });
const error = (id, code, message) => send({ id, error: { code, message } });
const notify = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const text = (sessionId, value, messageId, kind = "agent_message_chunk") =>
  notify(sessionId, { sessionUpdate: kind, content: { type: "text", text: value }, ...(messageId === undefined ? {} : { messageId }) });
const done = (id, stopReason = "end_turn") => respond(id, { stopReason });
const log = (method, params) => {
  if (process.env.FORK_TIER_LOG) appendFileSync(process.env.FORK_TIER_LOG, `${JSON.stringify({ method, params })}\n`);
};
function requestPermission(sessionId, promptId, stopReason) {
  const id = `permission-${promptId}`;
  awaitingPermission.set(id, { promptId, stopReason });
  send({ id, method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId: "native-read" }, options: [{ kind: "allow_once", optionId: "once", name: "Allow once" }],
  } });
}

createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === undefined && awaitingPermission.has(id)) {
    const { promptId, stopReason } = awaitingPermission.get(id);
    awaitingPermission.delete(id);
    done(promptId, stopReason);
    return;
  }
  log(method, params);
  const sessionId = params?.sessionId;
  const session = sessions.get(sessionId);
  switch (method) {
    case "initialize":
      respond(id, {
        protocolVersion: params.protocolVersion,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {}, close: {}, resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      });
      break;
    case "session/new": {
      const child = randomUUID();
      sessions.set(child, { total: 0 });
      respond(id, { sessionId: child, availableCommands: usageCommands });
      break;
    }
    case "session/load":
      text(sessionId, "Your previous", "step-80");
      notify(sessionId, { sessionUpdate: "usage_update", used: 89, size: 1024 });
      notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "replay", title: "Read", status: "completed" });
      // fall through
    case "session/resume":
      if (process.env.FORK_TIER_REJECT_RESTORE) {
        notify(sessionId, { sessionUpdate: "config_option_update", configOptions: [] });
        notify(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "usage", description: "Show usage" }] });
        error(id, -32002, "Session not found");
        break;
      }
      sessions.set(sessionId, { total: 0 });
      respond(id, { availableCommands: usageCommands });
      break;
    case "session/fork": {
      const next = process.env.FORK_TIER_REUSE_CHILD === "1" ? (session.childId ??= randomUUID()) : randomUUID();
      sessions.set(next, { total: session.total });
      const badState = process.env.FORK_TIER_BAD_STATE === "1";
      respond(id, { sessionId: next, availableCommands: usageCommands, ...(badState ? { configOptions: "bad" } : {}) });
      break;
    }
    case "session/close":
      if (process.env.FORK_TIER_HOLD_CLOSE === "1") break;
      sessions.delete(sessionId);
      respond(id, {});
      break;
    case "session/cancel":
      if (session.cancelPrompt === undefined) break;
      if (session.cancelActivity === "muted-text") text(sessionId, "Your previous", "step-56");
      if (session.cancelActivity === "muted-thought") text(sessionId, "late thought", "step-57", "agent_thought_chunk");
      if (session.cancelActivity === "muted-tool") notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "late", status: "completed" });
      if (session.cancelActivity === "muted-permission") requestPermission(sessionId, session.cancelPrompt, "cancelled");
      else done(session.cancelPrompt, "cancelled");
      break;
    case "session/prompt": {
      if (!session) { error(id, -32602, "Unknown session"); break; }
      const value = params.prompt[0]?.text;
      if (value === "/usage") {
        const { total } = session;
        text(sessionId, `**Session total:** ${total} tokens (prompt: ${total}, completion: 0, thinking: 0, cached: 0)`, "step-99");
        done(id);
        break;
      }
      session.total += value === "bill-parent" ? 100 : 25;
      if (value === "held" || value === "held-then-thought" || value?.startsWith("continue-first")) {
        text(sessionId, "⚠ API error (attempt 1): 503\n", "step-9");
        text(sessionId, "Your previous", "step-10");
        if (value === "held-then-thought") text(sessionId, "thought", "step-12", "agent_thought_chunk");
        if (value?.startsWith("continue-first")) {
          session.continuation = value;
          done(id, "max_tokens");
        } else {
          done(id);
        }
      } else if (value?.startsWith("Continue exactly") && session.continuation) {
        text(sessionId, " continued", session.continuation === "continue-first-valid" ? "step-12" : "step-012");
        done(id);
      } else if (value === "limit-notice") {
        text(sessionId, "your previous response was cut off because it exceeded the output token limit", "step-40");
        done(id, "max_tokens");
      } else if (value === "formatting-notice") {
        text(sessionId, "real output", "step-20");
        text(sessionId, "\n⚠ API error (attempt 2): 503\n", "step-91");
        done(id);
      } else if (value === "missing-final" || value === "invalid-thought" || value === "held-invalid") {
        text(sessionId, "real output\n", "step-20");
        if (value === "missing-final") text(sessionId, "last");
        if (value === "invalid-thought") text(sessionId, "last", "step-051", "agent_thought_chunk");
        if (value === "held-invalid") text(sessionId, "Your previous", "invalid");
        done(id);
      } else if (value === "before-tool" || value === "after-tool" || value === "before-permission") {
        text(sessionId, "Your previous", "step-10");
        if (value === "before-permission") requestPermission(sessionId, id, "end_turn");
        else {
          notify(sessionId, { sessionUpdate: "tool_call", toolCallId: `read-${id}`, title: "Read", status: "completed" });
          if (value === "after-tool") text(sessionId, "final answer", "step-30");
          done(id);
        }
      } else if (value === "pending-with-answer" || value === "orphan-with-answer") {
        if (value === "pending-with-answer") {
          notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "pending", title: "Read", status: "pending" });
          notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "other", title: "Read", status: "completed" });
        } else {
          notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "unknown", status: "completed" });
        }
        text(sessionId, "final answer", "step-30");
        done(id);
      } else if (value === "hidden-tool") {
        notify(sessionId, { sessionUpdate: "tool_call", toolCallId: "hidden", title: "Read", status: "pending" });
        done(id);
      } else if (value === "hidden-tool-update") {
        notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "hidden", status: "completed" });
        done(id);
      } else if (value === "permission") {
        requestPermission(sessionId, id, "end_turn");
      } else if (value?.startsWith("muted-")) {
        session.cancelPrompt = id;
        session.cancelActivity = value;
        notify(sessionId, { sessionUpdate: "plan", entries: [] });
      } else if (value === "seed") {
        text(sessionId, "Your previous", "step-81");
        done(id);
      } else {
        done(id);
      }
      break;
    }
    default:
      if (id !== undefined) error(id, -32601, "Unsupported fixture method");
  }
});
