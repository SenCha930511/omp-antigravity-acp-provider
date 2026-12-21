import { test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "typebox";
import { stableTools } from "../extension/tool-order.ts";
import { piToolFingerprint } from "../extension/runtime/tools/bridge.ts";
import { PERMISSION_TOOL_NAME } from "../extension/runtime/constants.ts";

type Schema = ReturnType<typeof Type.Object>;

interface TestTool {
  name: string;
  description: string;
  parameters: Schema;
}

const VALID_SCHEMA = Type.Object({ value: Type.String() });
const INVALID_SCHEMA = {
  type: "object", properties: { value: { type: "string" } }, unsupportedKeyword: true,
} as unknown as Schema;
const TASK_TOOL_NAME = "task";

const tool = (name: string, parameters: Schema = VALID_SCHEMA): TestTool => ({ name, description: `Tool ${name}`, parameters });
const task = (parameters: Schema = VALID_SCHEMA): TestTool => tool(TASK_TOOL_NAME, parameters);

interface Projection {
  names: string[];
  omissions: Array<{ name: string; reason: string }>;
}

function projection(tools: readonly TestTool[]): Projection {
  const parsed = JSON.parse(piToolFingerprint(tools)) as [Array<[string, string, string, unknown]>, Array<{ name: string; reason: string }>];
  return { names: parsed[0].map(([mcpName]) => mcpName), omissions: parsed[1] };
}

test("tool fingerprints distinguish original names that project to the same MCP name", () => {
  const spaced = [tool("a b")];
  const punctuated = [tool("a?b")];
  assert.deepEqual(projection(spaced).names, projection(punctuated).names);
  assert.notEqual(piToolFingerprint(spaced), piToolFingerprint(punctuated));
});

test("stableTools preserves OMP input order instead of alphabetizing", () => {
  const tools = [tool("write"), tool("read"), tool("bash"), tool("edit")];
  assert.deepEqual(stableTools(tools).map(item => item.name), ["write", "read", "bash", "edit"]);
});

test("the MCP projection keeps OMP input order", () => {
  const projected = projection([tool("write"), tool("read"), tool("bash")]);
  assert.deepEqual(projected.names, ["omp_write", "omp_read", "omp_bash"]);
  assert.deepEqual(projected.omissions, []);
});

test("a 96-tool list is projected whole with no omissions", () => {
  const tools = Array.from({ length: 96 }, (_, index) => tool(`other_${String(index).padStart(2, "0")}`));
  const projected = projection(tools);
  assert.deepEqual(projected.names, tools.map(item => `omp_${item.name}`));
  assert.deepEqual(projected.omissions, []);
});

test("task keeps its input position among many tools", () => {
  const others = Array.from({ length: 95 }, (_, index) => tool(`other_${String(index).padStart(2, "0")}`));
  const tools = [...others.slice(0, 50), task(), ...others.slice(50)];
  const projected = projection(tools);
  assert.deepEqual(projected.names, tools.map(item => `omp_${item.name}`));
  assert.equal(projected.names[50], "omp_task");
  assert.deepEqual(projected.omissions, []);
});

test("an invalid task is omitted by schema without dropping other tools", () => {
  const others = Array.from({ length: 96 }, (_, index) => tool(`other_${String(index).padStart(2, "0")}`));
  const tools = [...others.slice(0, 5), task(INVALID_SCHEMA), ...others.slice(5)];
  const projected = projection(tools);
  assert.deepEqual(projected.names, others.map(item => `omp_${item.name}`));
  assert.equal(projected.omissions.length, 1);
  assert.match(projected.omissions.find(item => item.name === TASK_TOOL_NAME)?.reason ?? "", /schema omitted/);
});

test("permission and whole-tool omissions keep their existing records and order", () => {
  const duplicate = tool("read");
  const projected = projection([
    tool("write"),
    { name: PERMISSION_TOOL_NAME, description: "permission", parameters: VALID_SCHEMA },
    tool("broken", INVALID_SCHEMA),
    duplicate,
    duplicate,
    tool("bash"),
  ]);
  assert.deepEqual(projected.names, ["omp_write", "omp_read", "omp_bash"]);
  assert.deepEqual(projected.omissions, [
    { name: "broken", reason: "schema omitted (unsupported_keyword)" },
    { name: "read", reason: "duplicate or invalid projected name" },
  ]);
});
