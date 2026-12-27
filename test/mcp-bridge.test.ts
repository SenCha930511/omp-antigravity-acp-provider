import assert from "node:assert/strict";
import test from "node:test";
import type { Tool } from "@earendil-works/pi-ai";

import { fitToolsToBudget, PiMcpBridge } from "../extension/runtime/tools/bridge.ts";

const tool = {
  name: "read",
  label: "Read",
  description: "Synthetic read tool.",
  parameters: { type: "object", properties: {} },
} as Tool;

test("malformed MCP JSON returns a JSON-RPC parse error instead of a generic 500", async () => {
  const bridge = new PiMcpBridge({ tools: [tool], onCall: async () => ({ content: [] }) });
  const server = await bridge.start();
  assert.ok(server);
  const authorization = server.headers?.find(header => header.name === "Authorization")?.value;
  assert.ok(authorization);
  try {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: "{",
    });
    assert.equal(response.status, 400);
    const body = await response.json() as { error?: { code?: number; message?: string } };
    assert.equal(body.error?.code, -32700);
    assert.equal(body.error?.message, "Parse error");
  } finally {
    await bridge.close();
  }
});

test("oversized MCP JSON returns 413 instead of a generic 500", async () => {
  const bridge = new PiMcpBridge({ tools: [tool], onCall: async () => ({ content: [] }) });
  const server = await bridge.start();
  assert.ok(server);
  const authorization = server.headers?.find(header => header.name === "Authorization")?.value;
  assert.ok(authorization);
  try {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: "x".repeat(1024 * 1024 + 1),
    });
    assert.equal(response.status, 413);
    const body = await response.json() as { error?: { code?: number; message?: string } };
    assert.equal(body.error?.code, -32600);
    assert.equal(body.error?.message, "Request body too large");
  } finally {
    await bridge.close();
  }
});

test("tools/list entries carry the antigravity alwaysLoad meta", async () => {
  const metaTool = {
    name: "sourced",
    description: "Tool carrying upstream meta.",
    parameters: { type: "object", properties: {} },
    _meta: { source: "client" },
  } as unknown as Tool;
  const bridge = new PiMcpBridge({ tools: [tool, metaTool], onCall: async () => ({ content: [] }) });
  const server = await bridge.start();
  assert.ok(server);
  const authorization = server.headers?.find(header => header.name === "Authorization")?.value;
  assert.ok(authorization);
  try {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    const events = text.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice("data: ".length));
    assert.ok(events.length > 0, "the bridge must answer tools/list with a data event");
    const body = JSON.parse(events[events.length - 1]!) as { result?: { tools?: Array<{ name?: string; _meta?: Record<string, unknown> }> } };
    const listed = body.result?.tools ?? [];
    assert.deepEqual(listed.map(entry => entry.name), ["omp_read", "omp_sourced"]);
    assert.deepEqual(listed[0]?._meta, { "antigravity/alwaysLoad": true });
    assert.deepEqual(listed[1]?._meta, { source: "client", "antigravity/alwaysLoad": true });
  } finally {
    await bridge.close();
  }
});

test("fitToolsToBudget shortens descriptions but keeps every tool and schema key", () => {
  const tools = Array.from({ length: 8 }, (_, index) => ({
    name: `tool_${index}`,
    description: "x".repeat(2000),
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "p".repeat(2000), minLength: 1 },
        mode: { type: "string", enum: ["a", "b"] },
      },
      required: ["path"],
    },
  }));
  const budget = 1000;
  const fitted = fitToolsToBudget(tools, budget);
  assert.equal(fitted.length, tools.length, "no tool may be dropped");
  const tokens = fitted.reduce((total, entry) => total + Math.ceil(Buffer.byteLength(JSON.stringify(entry), "utf8") / 3), 0);
  assert.ok(tokens <= budget, `fitted listing takes ${tokens} tokens over budget ${budget}`);
  for (const [index, entry] of fitted.entries()) {
    assert.equal(entry.name, `tool_${index}`);
    assert.ok(entry.description !== undefined && entry.description.length < 2000, "the tool description must be shortened");
    const schema = entry.inputSchema as Record<string, unknown>;
    assert.deepEqual(Object.keys(schema.properties as object), ["path", "mode"]);
    assert.deepEqual(schema.required, ["path"]);
    const properties = schema.properties as Record<string, Record<string, unknown>>;
    assert.equal(properties.path!.type, "string");
    assert.equal(properties.path!.minLength, 1);
    assert.ok(typeof properties.path!.description === "string" && properties.path!.description.length < 2000);
    assert.deepEqual(properties.mode!.enum, ["a", "b"]);
  }
  // Purity: the caller's tools are never mutated.
  assert.equal(tools[0]!.description, "x".repeat(2000));
  const originalProperties = (tools[0]!.inputSchema as Record<string, Record<string, unknown>>).properties!;
  assert.equal(originalProperties.path!.description, "p".repeat(2000));
});

test("fitToolsToBudget returns an already-fitting list unchanged", () => {
  const tools = [{ name: "small", description: "Tiny.", inputSchema: { type: "object" } }];
  assert.equal(fitToolsToBudget(tools, 18000), tools);
});

interface BridgeEndpoint { url: string; headers?: Array<{ name: string; value: string }> }

async function bridgeRpc(server: BridgeEndpoint, method: string, params?: object) {
  const authorization = server.headers?.find(header => header.name === "Authorization")?.value;
  assert.ok(authorization);
  const response = await fetch(server.url, {
    method: "POST",
    headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const events = text.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice("data: ".length));
  assert.ok(events.length > 0, `the bridge must answer ${method} with a data event`);
  return JSON.parse(events[events.length - 1]!);
}

async function listTools(server: BridgeEndpoint): Promise<Array<{ name?: string; description?: string }>> {
  const body = await bridgeRpc(server, "tools/list");
  return body.result?.tools ?? [];
}

test("MCP advertises listChanged and notifies SSE subscribers only for changed projections", async () => {
  const bridge = new PiMcpBridge({ tools: [tool], onCall: async () => ({ content: [] }) });
  const server = await bridge.start();
  assert.ok(server);
  try {
    const init = await bridgeRpc(server, "initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "bridge-test", version: "1" },
    });
    assert.equal(init.result?.capabilities?.tools?.listChanged, true);
    const authorization = server.headers?.find(header => header.name === "Authorization")?.value;
    assert.ok(authorization);
    const signal = AbortSignal.timeout(5_000);
    const response = await fetch(server.url, { headers: { authorization, accept: "text/event-stream" }, signal });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("cache-control"), "no-cache");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = "";
    async function frame() {
      while (!buffered.includes("\n\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, "the notification stream closed prematurely");
        buffered += chunk.value;
      }
      const end = buffered.indexOf("\n\n");
      const event = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      return event;
    }
    assert.equal(await frame(), ": ok");
    bridge.updateTools([{ ...tool }]);
    const next = [tool, { ...tool, name: "search" }];
    bridge.updateTools(next);
    assert.equal(await frame(), 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}');
    bridge.updateTools(next);
    assert.deepEqual((await listTools(server)).map(entry => entry.name), ["omp_read", "omp_search"]);
    assert.equal(buffered, "", "no duplicate notification in the same chunk");
    // Destroying a socket can surface as EOF or a terminated fetch. A queued
    // extra frame, or a stream left open until the timeout, is not shutdown.
    const closed = reader.read().then(chunk => chunk.done, error => error instanceof TypeError && !signal.aborted);
    await bridge.close();
    assert.equal(await closed, true, "only one list change should arrive before shutdown");
  } finally { await bridge.close(); }
});

test("MCP SSE authenticates before negotiation, bounds subscribers and releases disconnected slots", async () => {
  const bridge = new PiMcpBridge({ tools: [tool], onCall: async () => ({ content: [] }) });
  const server = await bridge.start();
  assert.ok(server);
  try {
    const authorization = server.headers?.find(header => header.name === "Authorization")?.value;
    assert.ok(authorization);
    const accept = "application/json, text/event-stream";
    const signal = AbortSignal.timeout(5_000);
    const subscribe = () => fetch(server.url, { headers: { authorization, accept }, signal });
    assert.equal((await fetch(server.url)).status, 401);
    assert.equal((await fetch(server.url, { headers: { authorization: "Bearer invalid", accept } })).status, 401);
    assert.equal((await fetch(server.url, { headers: { authorization } })).status, 406);
    const subscribers = await Promise.all(Array.from({ length: 8 }, subscribe));
    assert.deepEqual(subscribers.map(response => response.status), Array(8).fill(200));
    assert.equal((await subscribe()).status, 503);
    await subscribers[0]!.body!.cancel();
    // Complete a round trip so the server can process the disconnect, and
    // prove the separate POST transport remains usable at capacity.
    assert.equal((await listTools(server)).length, 1);
    assert.equal((await subscribe()).status, 200);
    assert.equal((await subscribe()).status, 503);
  } finally { await bridge.close(); }
});

test("repeated tools/list reuses the fitted listing and a tool update invalidates it", async () => {
  const bigTool = (name: string) => ({
    name,
    label: name,
    description: "x".repeat(3000),
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "p".repeat(3000) } },
    },
  }) as Tool;
  const tools = Array.from({ length: 10 }, (_, index) => bigTool(`tool_${index}`));
  const bridge = new PiMcpBridge({ tools, onCall: async () => ({ content: [] }) });
  const server = await bridge.start();
  assert.ok(server);
  try {
    const first = await listTools(server);
    const second = await listTools(server);
    assert.deepEqual(second, first, "an unchanged tool set must list identically");
    assert.equal(first.length, 10);
    for (const entry of first) {
      assert.ok(typeof entry.description === "string" && entry.description.length > 0 && entry.description.length < 3000,
        "the over-budget listing must carry shortened descriptions");
    }
    bridge.updateTools([...tools, bigTool("tool_10")]);
    const third = await listTools(server);
    assert.equal(third.length, 11, "a tool update must invalidate the fitted listing");
    assert.equal(third.at(-1)?.name, "omp_tool_10");
  } finally {
    await bridge.close();
  }
});

test("tools/call reports structured validation details and updates toolsByName lookup map", async () => {
  const typedTool = {
    name: "read_lines",
    label: "Read lines",
    description: "Read a range of lines.",
    parameters: {
      type: "object",
      properties: {
        file_path: { type: "string" },
        limit: { type: "number" },
      },
      required: ["file_path"],
    },
  } as Tool;
  const bridge = new PiMcpBridge({ tools: [typedTool], onCall: async () => ({ content: [{ type: "text", text: "ok" }] }) });
  const server = await bridge.start();
  assert.ok(server);
  try {
    const wrongType = await bridgeRpc(server, "tools/call", {
      name: "omp_read_lines",
      arguments: { file_path: "a.ts", limit: "many" },
    });
    assert.equal(wrongType.result?.isError, true);
    const wrongText = wrongType.result?.content?.[0]?.text ?? "";
    assert.match(wrongText, /invalid arguments:.*limit/u);
    assert.match(wrongText, /Expected signature:/u);

    const missingKey = await bridgeRpc(server, "tools/call", {
      name: "omp_read_lines",
      arguments: { limit: 5 },
    });
    assert.equal(missingKey.result?.isError, true);
    const missingText = missingKey.result?.content?.[0]?.text ?? "";
    assert.match(missingText, /missing required file_path/u);
    assert.match(missingText, /Expected signature:/u);

    const valid = await bridgeRpc(server, "tools/call", {
      name: "omp_read_lines",
      arguments: { file_path: "a.ts", limit: 5 },
    });
    assert.equal(valid.result?.isError, undefined);
    assert.equal(valid.result?.content?.[0]?.text, "ok");

    bridge.updateTools([tool]);
    const removed = await bridgeRpc(server, "tools/call", {
      name: "omp_read_lines",
      arguments: { file_path: "a.ts" },
    });
    assert.equal(removed.result?.isError, true);
    assert.match(removed.result?.content?.[0]?.text ?? "", /Unknown or inactive Pi tool/u);
  } finally {
    await bridge.close();
  }
});

test("no-op updateTools preserves revision and cached listing", () => {
  const bridge = new PiMcpBridge({ tools: [tool], onCall: async () => ({ content: [] }) });
  const internal = bridge as unknown as {
    revision: number;
    fitted: unknown;
    listTools(): unknown;
  };
  internal.fitted = { marker: true };
  const beforeRevision = internal.revision;
  bridge.updateTools([tool]);
  assert.equal(internal.revision, beforeRevision);
  assert.deepEqual(internal.fitted, { marker: true });
});

test("fitToolsToBudget omits empty descriptions when cap drops below MIN_TEXT", () => {
  const fitted = fitToolsToBudget([
    {
      name: "empty_desc",
      description: "",
      inputSchema: {
        type: "object",
        properties: {
          field: { type: "string", description: "" },
          long: { type: "string", description: "x".repeat(500) },
        },
      },
    },
  ], 10);
  const entry = fitted[0]!;
  assert.equal("description" in entry, false);
  const properties = (entry.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
  assert.equal("description" in properties.field!, false);
  assert.equal("description" in properties.long!, false);
});
