import fs from "node:fs";
import readline from "node:readline";

const [log, mode] = process.argv.slice(2);
const sessionId = "1b7e5ca3-8b95-489a-b685-d9cacfbc1514";
const url = "https://docs.example.org/release.pdf";
const otherUrl = "https://blocked.example.org/extra.pdf";
let pending;
const send = data => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
const reply = (id, result) => send({ id, result });
const update = change => send({ method: "session/update", params: { sessionId, update: change } });
const text = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  fs.appendFileSync(log, `${line}\n`);
  const { id, method } = message;
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: "antigravity-acp", version: mode === "unsupported" ? "1.3.0" : "1.5.3" },
        agentCapabilities: {
          sessionCapabilities: { close: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        authMethods: [{ id: "api-key", name: "Gemini API key", _meta: { "api-key": {} } }],
      });
      break;
    case "authenticate":
    case "session/set_mode":
      reply(id, {});
      break;
    case "session/close":
      if (mode === "close-stall") break;
      reply(id, {});
      break;
    case "session/new":
      reply(id, {
        sessionId,
        modes: mode === "no-mode" ? undefined : { currentModeId: "yolo", availableModes: mode === "yolo-only" ? [{ id: "yolo", name: "Yolo" }] : [{ id: "default", name: "Default" }, { id: "yolo", name: "Yolo" }] },
        models: { currentModelId: "gemini-3.8-flash", availableModels: [{ modelId: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }] },
      });
      break;
    case "session/prompt": {
      if (mode === "quota" || mode === "auth") {
        text(mode === "quota" ? "⚠ Individual quota reached. Resets in 2 hours.\n" : "⚠ Authentication required.\n");
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (mode === "pending" || mode === "permission") {
        pending = id;
        if (mode === "permission") {
          send({ id: 888, method: "session/request_permission", params: {
            sessionId,
            toolCall: { toolCallId: "unrelated", name: "run_command", kind: "execute", title: "Run a command" },
            options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
          } });
        }
        break;
      }
      if (mode === "superseded") {
        update({ sessionUpdate: "tool_call", toolCallId: "search", name: "search_web", title: "Searching the web", status: "in_progress",
          rawOutput: { results: [{ url }] },
          content: [{ type: "content", content: { type: "text", text: `Provisional source: ${otherUrl}` } }] });
        update({ sessionUpdate: "tool_call_update", toolCallId: "search", status: "completed", rawOutput: {}, content: [] });
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (mode === "punctuated") {
        const wiki = "https://en.wikipedia.org/wiki/Go_(programming_language)";
        const resource = "https://docs.example.org/resource_(one)";
        const markdown = "https://docs.example.org/reference_(two)";
        update({ sessionUpdate: "tool_call", toolCallId: "search", name: "search_web", title: "Searching the web",
          status: "in_progress", rawOutput: { results: [{ url: wiki }] },
          content: [{ type: "content", content: { type: "resource_link", uri: resource, name: "Resource" } }] });
        update({ sessionUpdate: "tool_call_update", toolCallId: "search", status: "completed" });
        // This source is a second call, not a new snapshot replacing the resource link.
        update({ sessionUpdate: "tool_call", toolCallId: "markdown", name: "search_web", title: "Searching the web", status: "completed",
          content: [{ type: "content", content: { type: "text", text: `[Markdown](${markdown})` } }] });
        text(JSON.stringify({ sources: [{ title: "Go", url: wiki }], citations: [{ title: "Go", url: wiki }], answer: "About Go." }));
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (mode === "scope") {
        const inScope = "https://github.com/AcmeLabs/Project";
        const excluded = "https://github.com/ACME/SecretProject";
        const unrelated = "https://github.com/Other/Project";
        update({ sessionUpdate: "tool_call", toolCallId: "search", name: "search_web", title: "Searching the web", status: "completed",
          rawOutput: { results: [{ url: inScope }, { url: excluded }, { url: unrelated }] } });
        text(JSON.stringify({ sources: [{ title: "Acme", url: inScope }], citations: [{ title: "Acme", url: inScope }],
          answer: "Information potentially based on mixed-scope results." }));
        reply(id, { stopReason: "end_turn" });
        break;
      }
      if (mode !== "ungrounded") {
        update({ sessionUpdate: "tool_call", toolCallId: "search",
          ...(mode === "legacy" ? {} : { name: mode === "wrong-tool" ? "grep" : "search_web" }),
          title: "Searching the web", kind: "search", status: "in_progress",
          rawInput: { Query: "adapter fixture site:example.org" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "search", status: mode === "failed" ? "failed" : "completed",
          rawInput: { Queries: ["adapter fixture site:example.org", "adapter fixture filetype:pdf"] },
          rawOutput: mode === "no-sources" ? {} : { results: mode === "legacy" ? [{ url }, { url: otherUrl }] : [{ url }] } });
      }
      if (mode === "legacy") {
        update({ sessionUpdate: "tool_call", toolCallId: "legacy-search", kind: "search", title: "search_web",
          status: "completed", rawInput: { query: "one more query" },
          content: [{ type: "content", content: { type: "text", text: "[Reference](https://docs.example.org/reference)" } }] });
        text("Not valid JSON; the native result links still exist.");
        reply(id, { stopReason: "end_turn" });
        break;
      }
      const response = JSON.stringify({
        answer: "Release notes for the fixture.",
        sources: [
          { title: "Fixture release notes", url, snippet: "One release.", publishedDate: "2026-12-10" },
          { title: "A duplicate", url: `${url}#section` },
          { title: "Blocked", url: otherUrl },
          { title: "Unverified", url: "https://example.org/invented.pdf" },
          { title: "Unsafe", url: "file:///private/example" },
        ],
        citations: [{ title: "Fixture release notes", url, citedText: "One release." }],
        searchQueries: ["never actually queried"],
      });
      text("```json\n" + response.slice(0, 43));
      text(response.slice(43) + "\n```");
      reply(id, { stopReason: mode === "truncated" ? "max_tokens" : "end_turn", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } });
      break;
    }
    case "session/cancel":
      if (pending !== undefined) reply(pending, { stopReason: "cancelled" });
      break;
    default:
      if (id === 888) reply(pending, { stopReason: "end_turn" });
      else if (id !== undefined) send({ id, error: { code: -32601, message: `Unexpected ${method}` } });
  }
}
