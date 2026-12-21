import assert from "node:assert/strict";
import test from "node:test";
import { PiMcpBridge, planToolProjection } from "../extension/runtime.mjs";

const condition = {
  if: { properties: { status: { const: "ready" } }, required: ["status"] },
  then: { properties: { evidence: { minItems: 1, contains: { const: "x" } } } },
  else: { properties: { evidence: { maxItems: 0 } } },
};
const report = {
  type: "object", required: ["status", "evidence"], additionalProperties: false,
  properties: { status: { enum: ["ready", "blocked"] }, evidence: { type: "array", items: { type: "string" } } },
  allOf: [condition],
};
const tool = {
  name: "yield", description: "Submit result", parameters: {
    type: "object", additionalProperties: false,
    properties: { data: { anyOf: [report, { type: "string" }] }, error: { type: "string" } },
  },
};

test("yield is listed and validates the original conditions before dispatch", async () => {
  const original = structuredClone(tool);
  const calls: unknown[] = [];
  const bridge = new PiMcpBridge({ tools: [tool], onCall: async call => {
    calls.push(call.arguments);
    return { content: [] };
  } });
  assert.deepEqual(bridge.omissions, []);
  const server = await bridge.start();
  assert.ok(server && "type" in server && server.type === "http");
  try {
    const rpc = async (method: string, params: object) => {
      const response = await fetch(server.url, {
        method: "POST", headers: { ...Object.fromEntries(server.headers.map(h => [h.name, h.value])),
          "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      const event = (await response.text()).split("\n").find(line => line.startsWith("data: "));
      assert.ok(event);
      const body = JSON.parse(event.slice(6));
      assert.ok(body.result, JSON.stringify(body.error));
      return body.result;
    };
    const { tools } = await rpc("tools/list", {});
    assert.deepEqual(tools.map((t: { name: string }) => t.name), ["omp_yield"]);
    const projected = tools[0].inputSchema.properties.data.anyOf[0];
    assert.deepEqual(projected.required, report.required);
    assert.deepEqual(projected.properties, report.properties);
    assert.equal(projected.additionalProperties, false);
    assert.ok(!Object.hasOwn(projected.allOf[0], "if"));
    assert.match(projected.allOf[0].description, /minItems/);
    const submit = (args: object) => rpc("tools/call", { name: "omp_yield", arguments: args });
    for (const data of [
      { status: "ready", evidence: [] }, { status: "ready", evidence: ["wrong"] },
      { status: "blocked", evidence: ["x"] }, { status: "ready" },
    ]) {
      assert.equal((await submit({ data })).isError, true);
    }
    const valid = [{ data: { status: "ready", evidence: ["x"] } }, { data: { status: "blocked", evidence: [] } }, { error: "missing input" }];
    for (const args of valid) assert.ok(!(await submit(args)).isError);
    assert.deepEqual(calls, valid);
    assert.deepEqual(tool, original);
  } finally {
    await bridge.close();
  }
});

test("yield compatibility does not hide unsupported tools or invalid branches", () => {
  const bad = (branch: unknown) => ({ ...tool, parameters: { type: "object", properties: { data: { if: branch } } } });
  for (const unsupported of [{ ...tool, name: "read" }, bad({ $ref: "missing" }), bad(7)]) {
    assert.equal(planToolProjection([unsupported]).length, 1);
  }
  const cycle: Record<string, unknown> = {};
  cycle.then = cycle;
  assert.match(planToolProjection([bad(cycle)])[0].reason, /cyclic_schema/);
});
