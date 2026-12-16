import assert from "node:assert/strict";
import test from "node:test";
import type { Tool } from "@earendil-works/pi-ai";

import { fitToolsToBudget } from "../extension/runtime/tools/bridge.ts";
import { restoreOmpToolDescriptions } from "../extension/tool-catalog.ts";

type TestTool = Tool & { customWireName?: string };

const CATALOG = [
  "Session instructions",
  "## functions",
  "namespace functions {",
  "// Read a file.",
  "//",
  "// Examples:",
  "// read(path=\"x\")",
  "type read = (_: {",
  "// File path.",
  "path: string,",
  "// Read options.",
  "options?: {",
  "// Line offset.",
  "offset?: number,",
  "},",
  "});",
  "",
  "// Task runner.",
  "type task = (_: {",
  "tasks: Array<{",
  "// Task prompt.",
  "task: string,",
  "}>,",
  "});",
  "",
  "// Patch editor.",
  "type apply_patch = (_: {",
  "// Patch text.",
  "input: string,",
  "});",
  "} // namespace functions",
].join("\n");

function readTool(): Tool {
  return {
    name: "read",
    description: "",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        options: { type: "object", properties: { offset: { type: "number" } } },
      },
      required: ["path"],
    },
  };
}

function taskTool(): Tool {
  return {
    name: "task",
    description: "",
    parameters: {
      type: "object",
      properties: {
        tasks: { type: "array", items: { type: "object", properties: { task: { type: "string" } } } },
      },
    },
  };
}

function editTool(): TestTool {
  return {
    name: "edit",
    description: "",
    customWireName: "apply_patch",
    parameters: { type: "object", properties: { input: { type: "string" } } },
  };
}

test("restores top-level, parameter, nested and array descriptions from the OMP catalog", () => {
  const tools = [readTool(), taskTool(), editTool()];
  const restored = restoreOmpToolDescriptions(tools, CATALOG);
  assert.notEqual(restored, tools);
  assert.equal(restored.length, 3);

  const read = restored.find(tool => tool.name === "read");
  assert.ok(read);
  assert.equal(read.description, "Read a file.\n\nExamples:\nread(path=\"x\")");
  assert.deepEqual(read.parameters, {
    type: "object",
    properties: {
      path: { type: "string", description: "File path." },
      options: {
        type: "object",
        properties: { offset: { type: "number", description: "Line offset." } },
        description: "Read options.",
      },
    },
    required: ["path"],
  });

  const task = restored.find(tool => tool.name === "task");
  assert.ok(task);
  assert.equal(task.description, "Task runner.");
  assert.deepEqual(task.parameters, {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: { task: { type: "string", description: "Task prompt." } },
        },
      },
    },
  });

  const edit = restored.find(tool => tool.name === "edit");
  assert.ok(edit);
  assert.equal(edit.description, "Patch editor.");
  assert.deepEqual(edit.parameters, {
    type: "object",
    properties: { input: { type: "string", description: "Patch text." } },
  });

  // The request's own tools are never mutated.
  assert.equal(tools[0]!.description, "");
  assert.doesNotMatch(JSON.stringify(tools[0]!.parameters), /File path\./);
  assert.equal(tools[2]!.description, "");
});

test("keeps existing descriptions and only fills missing fields", () => {
  const existing: Tool = {
    name: "read",
    description: "Existing description.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Existing path." },
        options: { type: "object", properties: { offset: { type: "number" } } },
      },
      required: ["path"],
    },
  };
  const [restored] = restoreOmpToolDescriptions([existing], CATALOG);
  assert.ok(restored);
  assert.equal(restored.description, "Existing description.");
  assert.deepEqual(restored.parameters, {
    type: "object",
    properties: {
      path: { type: "string", description: "Existing path." },
      options: {
        type: "object",
        properties: { offset: { type: "number", description: "Line offset." } },
        description: "Read options.",
      },
    },
    required: ["path"],
  });
});

test("returns the original list when the catalog is absent, fenced, or malformed", () => {
  const tools = [readTool()];
  assert.equal(restoreOmpToolDescriptions(tools, undefined), tools);
  assert.equal(restoreOmpToolDescriptions(tools, "no catalog here"), tools);
  const fenced = "```ts\nnamespace functions {\n// Fenced.\ntype read = (_: {});\n}\n```";
  assert.equal(restoreOmpToolDescriptions(tools, fenced), tools);
  const malformed = "namespace functions {\n// Broken.\ntype read = (_: {\n// path\npath: string,";
  assert.equal(restoreOmpToolDescriptions(tools, malformed), tools);
  assert.equal(restoreOmpToolDescriptions(tools, CATALOG.replace("type read", "type missing")), tools);
});

test("preserves Examples so fitToolsToBudget still trims the trailing block first", () => {
  const [read] = restoreOmpToolDescriptions([readTool()], CATALOG);
  assert.ok(read);
  assert.match(read.description, /^Read a file\.\n\nExamples:\n/);
  const bare = "Read a file.";
  const listing = { name: "omp_read", description: read.description, inputSchema: { type: "object" } };
  const bareTokens = Math.ceil(Buffer.byteLength(JSON.stringify({ ...listing, description: bare }), "utf8") / 3);
  const fitted = fitToolsToBudget([listing], bareTokens);
  assert.equal(fitted[0]?.description, bare);
});
