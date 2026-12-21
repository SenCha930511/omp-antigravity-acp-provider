import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanOmpSystemInstructions,
  mcpHttpAvailable,
  normalizeInitializeResponse,
  sessionRoutingRequest,
  supportsReplaceableSystemPrompt,
  supportsSessionRouting,
  type InitializeMetadata,
  type SessionRpcRequest,
} from "../extension/tool-routing.ts";
import { cloakText, turnsAway } from "../extension/prompt-cloak.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import { loadNativeToolMode, saveNativeToolMode } from "../extension/tool-policy.ts";
import { AntigravityRuntime } from "../extension/runtime.mjs";
import type { AntigravityAcpConnection } from "../extension/runtime/acp/connection.ts";
import { bridgeExecutionSchema, PiMcpBridge } from "../extension/runtime/tools/bridge.ts";
import type { Model, Tool } from "@earendil-works/pi-ai";

const wireTool = (name: string, parameters: Record<string, unknown>): Tool =>
  ({ name, label: name, description: "", parameters }) as Tool;
const contextControlTools = () => [
  wireTool("context_notes", {
    type: "object",
    properties: { i: { type: "string" }, text: { type: "string" } },
    additionalProperties: false,
    required: ["i"],
  }),
  wireTool("new_context", {
    type: "object",
    properties: { i: { type: "string" } },
    additionalProperties: false,
    required: ["i"],
  }),
];
const bridgeWith = (tools: Tool[]) => new PiMcpBridge({
  tools,
  onCall: async () => { throw new Error("Projection-only test must not execute a tool"); },
});

const instructions = "# OMP session instructions\n\nCORE_POLICY\n\nDelegate separable work when requested.";
const initialize: InitializeMetadata = {
  agentInfo: { name: "antigravity-acp", version: "1.5.8" },
  agentCapabilities: {
    mcpCapabilities: { http: true },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  },
};
const request: SessionRpcRequest = {
  cwd: "/fixture",
  mcpServers: [{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:1" }],
};

function appendOf(routed: SessionRpcRequest): string {
  const append = routed._meta?.antigravity?.systemPrompt?.append;
  assert.ok(typeof append === "string", "the routed request must carry a string system append");
  return append;
}

test("session routing carries the complete OMP instruction and task mapping once", () => {
  const result = sessionRoutingRequest(request, initialize, "prefer", instructions);
  const append = appendOf(result);
  assert.ok(append.startsWith(instructions), "the complete native instruction must lead the append text");
  assert.match(append, /OMP tools exposed by the authenticated pi-bridge MCP server use omp_ names/);
  assert.match(append, /guidance about task maps to omp_task/);
  assert.match(append, /follow the supplied tool schema for agent selection/);
  assert.match(append, /supplied wait mechanism for completion notifications/);
  assert.match(append, /results are not OMP tool results/);
  assert.doesNotMatch(append, /Supplied OMP tools/, "the legacy routing paragraph must not be duplicated");
  assert.doesNotMatch(append, /explicit approval/, "native tools are not all gated on explicit approval");
  assert.doesNotMatch(append, /omp_read|omp_write/, "the append channel must not enumerate projected tools");
  assert.doesNotMatch(append, /no tools may be called/, "a main session may call tools");
  assert.deepEqual(result._meta?.antigravity?.eagerMcpServers, ["pi-bridge"]);
  assert.deepEqual(result._meta?.antigravity?.disabledTools, []);
  assert.equal(result._meta?.antigravity?.enabledTools, undefined);
  assert.equal(request._meta, undefined, "the caller's request must not be mutated");
});

test("main guidance maps only actually projected context tools without changing delegation", () => {
  const bridge = bridgeWith(contextControlTools());
  const append = appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions, "main", true, bridge.projectedToolNames));
  assert.match(append, /guidance about context_notes maps to omp_context_notes/);
  assert.match(append, /guidance about new_context maps to omp_new_context/);
  assert.equal(append.match(/omp_task/gu)?.length, 2,
    "the existing task/delegation guidance must remain unchanged");
  assert.equal(append.match(/Delegate separable work when requested\./gu)?.length, 1,
    "context-note routing must not add general delegation instructions");

  const onlyNotes = bridgeWith(contextControlTools().slice(0, 1));
  const notesAppend = appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions, "main", true, onlyNotes.projectedToolNames));
  assert.match(notesAppend, /omp_context_notes/);
  assert.doesNotMatch(notesAppend, /omp_new_context/);
  const onlyNew = bridgeWith(contextControlTools().slice(1));
  const newAppend = appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions, "main", true, onlyNew.projectedToolNames));
  assert.doesNotMatch(newAppend, /omp_context_notes/);
  assert.match(newAppend, /omp_new_context/);

  const noHttp: InitializeMetadata = {
    ...initialize,
    agentCapabilities: { ...initialize.agentCapabilities, mcpCapabilities: { http: false } },
  };
  const unavailable = [
    appendOf(sessionRoutingRequest(request, noHttp, "prefer", instructions, "main", true, bridge.projectedToolNames)),
    appendOf(sessionRoutingRequest({ cwd: "/fixture" }, initialize, "prefer", instructions, "main", true, bridge.projectedToolNames)),
    appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions)),
    appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions, "main", true, bridgeWith([]).projectedToolNames)),
  ];
  for (const text of unavailable) {
    assert.doesNotMatch(text, /omp_context_notes|omp_new_context/);
  }
});

test("intent compatibility requires the exact control-tool host shapes", () => {
  const [notes, fresh] = contextControlTools();
  const notesExecution = bridgeExecutionSchema(notes) as unknown as Record<string, unknown>;
  const freshExecution = bridgeExecutionSchema(fresh) as unknown as Record<string, unknown>;
  assert.deepEqual(notesExecution.required, []);
  assert.deepEqual(freshExecution.required, []);
  assert.deepEqual(notesExecution.properties, { i: { type: "string" }, text: { type: "string" } });
  assert.deepEqual(freshExecution.properties, { i: { type: "string" } });

  const preservedRequired = wireTool("context_notes", {
    type: "object",
    properties: { i: { type: "string" }, text: { type: "string" } },
    additionalProperties: false,
    required: ["i", "text"],
  });
  assert.deepEqual((bridgeExecutionSchema(preservedRequired) as unknown as Record<string, unknown>).required, ["text"]);

  const customNotes = wireTool("context_notes", {
    type: "object",
    properties: { i: { type: "string" }, text: { type: "string" }, custom: { type: "string" } },
    additionalProperties: false,
    required: ["i", "custom"],
  });
  assert.equal(bridgeExecutionSchema(customNotes), customNotes.parameters);
  const customFresh = wireTool("new_context", {
    type: "object",
    properties: { i: { type: "string" } },
    additionalProperties: true,
    required: ["i"],
  });
  assert.equal(bridgeExecutionSchema(customFresh), customFresh.parameters);
  const unrelated = wireTool("unrelated", {
    type: "object",
    properties: { i: { type: "string" } },
    additionalProperties: false,
    required: ["i"],
  });
  assert.equal(bridgeExecutionSchema(unrelated), unrelated.parameters);
  assert.deepEqual((unrelated.parameters as unknown as Record<string, unknown>).required, ["i"]);
});

test("an ephemeral side session keeps the full instruction but never advertises tool calls", () => {
  const append = appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions, "ephemeral"));
  assert.ok(append.startsWith(instructions), "the complete native instruction still leads the append text");
  assert.match(append, /no tools may be called in this side turn/);
  assert.match(append, /tool calls are discarded without execution/);
  assert.doesNotMatch(append, /maps to omp_task/);
  assert.doesNotMatch(append, /use omp_ names|omp_read|omp_write|supplied tool schema/);
  assert.doesNotMatch(append, /supplied wait mechanism/);
});

test("search guidance never overrides an ephemeral no-tools turn", () => {
  const append = appendOf(sessionRoutingRequest(request, initialize, "search", instructions, "ephemeral"));
  assert.match(append, /no tools may be called in this side turn/);
  assert.doesNotMatch(append, /Prefer the native search_web tool/);
  assert.doesNotMatch(append, /Use OMP omp_\* tools/);
});

test("capability absence cannot advertise omp_ tools in the append channel", () => {
  const noHttp: InitializeMetadata = {
    ...initialize,
    agentCapabilities: { ...initialize.agentCapabilities, mcpCapabilities: { http: false } },
  };
  const append = appendOf(sessionRoutingRequest(request, noHttp, "prefer", instructions));
  assert.match(append, /pi-bridge MCP server is not available/);
  assert.match(append, /Do not claim an OMP tool is available/);
  assert.doesNotMatch(append, /maps to omp_task/);
  assert.doesNotMatch(append, /omp_[a-z]/u);
  assert.equal(mcpHttpAvailable(noHttp), false);
  assert.equal(mcpHttpAvailable(initialize), true);
  const noBridge = sessionRoutingRequest({ cwd: "/fixture" }, initialize, "prefer", instructions);
  assert.match(appendOf(noBridge), /pi-bridge MCP server is not available/);
  assert.doesNotMatch(appendOf(noBridge), /maps to omp_task/);
  const disabled = appendOf(sessionRoutingRequest(request, noHttp, "disabled", instructions));
  assert.doesNotMatch(disabled, /use only OMP omp_\* tools/u);
  assert.match(disabled, /pi-bridge MCP server is not available/u);
});

test("official 1.5.3 omission of MCP HTTP is normalized before advertising", () => {
  const official153: InitializeMetadata = {
    agentInfo: { name: "Antigravity ACP Server", version: "1.5.3" },
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
  };
  assert.equal(normalizeInitializeResponse(official153).agentCapabilities?.mcpCapabilities?.http, true);
  assert.equal(mcpHttpAvailable(official153), true);
  const append = appendOf(sessionRoutingRequest(request, official153, "prefer", instructions));
  assert.match(append, /maps to omp_task/);
});

test("disabled mode filters built-ins but retains MCP configuration and existing metadata", () => {
  const original: SessionRpcRequest = {
    ...request,
    _meta: { other: 1, antigravity: { extra: 2, systemPrompt: { append: "Existing instructions" }, eagerMcpServers: ["other-server"] } },
  };
  const result = sessionRoutingRequest(original, initialize, "disabled", instructions);
  assert.deepEqual(result._meta?.antigravity?.enabledTools, []);
  assert.equal(result._meta?.other, 1);
  assert.equal(result._meta?.antigravity?.extra, 2);
  const append = appendOf(result);
  assert.doesNotMatch(append, /^Existing instructions/);
  assert.ok(append.includes(instructions));
  assert.match(append, /native tools are disabled/);
  assert.deepEqual(result._meta?.antigravity?.eagerMcpServers, ["other-server", "pi-bridge"]);
  assert.deepEqual(result.mcpServers, request.mcpServers);
  assert.equal(original._meta?.antigravity?.systemPrompt?.append, "Existing instructions");
});

test("official ACP 1.5.3 display name applies disabled routing", () => {
  const official153: InitializeMetadata = {
    agentInfo: { name: "Antigravity ACP Server", version: "1.5.3" },
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
  };
  assert.equal(supportsSessionRouting(official153), true);
  const result = sessionRoutingRequest(request, official153, "disabled", instructions);
  assert.deepEqual(result._meta?.antigravity?.enabledTools, []);
  assert.match(appendOf(result), /native tools are disabled/);
});

test("prefer mode explicitly clears an inherited strict allowlist", () => {
  const result = sessionRoutingRequest({ ...request, _meta: { antigravity: { enabledTools: [] } } }, initialize, "prefer", instructions);
  const json = JSON.parse(JSON.stringify(result)) as SessionRpcRequest;
  assert.equal(json._meta?.antigravity?.enabledTools, undefined);
  assert.deepEqual(json._meta?.antigravity?.disabledTools, []);
});

test("search mode exposes only native web search and keeps OMP tools and instructions", () => {
  const original: SessionRpcRequest = {
    ...request,
    _meta: { antigravity: { enabledTools: [], disabledTools: ["search_web"], systemPrompt: { append: "Existing instructions" } } },
  };
  const result = sessionRoutingRequest(original, initialize, "search", instructions);
  const json = JSON.parse(JSON.stringify(result)) as SessionRpcRequest;
  assert.deepEqual(json._meta?.antigravity?.enabledTools, ["search_web"]);
  assert.deepEqual(json._meta?.antigravity?.disabledTools, []);
  assert.deepEqual(json._meta?.antigravity?.eagerMcpServers, ["pi-bridge"]);
  const append = appendOf(result);
  assert.ok(append.startsWith(instructions), "search keeps the complete OMP instruction first");
  assert.match(append, /Antigravity-native tools are limited to web search/);
  assert.match(append, /Prefer the native search_web tool for web searches/);
  assert.match(append, /Use OMP omp_\* tools for reads, writes, commands, and subagent delegation/);
  assert.match(append, /maps to omp_task/, "the pi-bridge delegation mapping stays");
  assert.doesNotMatch(append, /native tools are disabled/);
  assert.doesNotMatch(append, /operating as the coding assistant for Oh My Pi/);
  assert.equal(original._meta?.antigravity?.enabledTools?.length, 0, "the caller's request must not be mutated");
});

test("search does not cloak or replace the OMP instructions", () => {
  const cloakable = "# OMP session instructions\n\nYou are OpenCode.\n\nCORE_POLICY";
  const append = appendOf(sessionRoutingRequest(request, initialize, "search", cloakable));
  assert.ok(append.includes(cloakable), "search keeps the OMP text byte-identical");
  assert.ok(!append.includes(cloakText(cloakable).text), "search must not apply the disabled-mode cloak");
  assert.ok(append.indexOf(cloakable) < append.indexOf("OMP tools exposed by the authenticated pi-bridge"),
    "the OMP instruction stays ahead of the tool guidance");
});

test("unknown runtimes keep the legacy prompt in prefer mode and fail closed in disabled and search modes", () => {
  const unknownRuntimes: InitializeMetadata[] = [
    {},
    { ...initialize, agentInfo: { name: "other", version: "1.4.1" } },
    { ...initialize, agentInfo: { name: "antigravity-acp", version: "1.3.9" } },
    { ...initialize, agentInfo: { name: "Antigravity ACP Server", version: "1.3.9" } },
    { ...initialize, agentCapabilities: {} },
    { ...initialize, agentInfo: { name: "antigravity-acp", version: "2.0.0" } },
  ];
  for (const info of unknownRuntimes) {
    assert.equal(supportsSessionRouting(info), false);
    assert.equal(sessionRoutingRequest(request, info, "prefer", instructions), request,
      "an unsupported runtime must keep the instructions-resource fallback");
    assert.throws(() => sessionRoutingRequest(request, info, "disabled", instructions), /refusing to weaken/);
    assert.throws(() => sessionRoutingRequest(request, info, "search", instructions), /refusing to expose every native tool/);
  }
});

interface RoutedMeta {
  antigravity?: {
    systemPrompt?: { append?: string };
    eagerMcpServers?: string[];
    enabledTools?: string[];
    disabledTools?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function metaOf(args: unknown[]): RoutedMeta {
  const value = args[args.length - 1];
  assert.ok(typeof value === "object" && value !== null, "the base session method must receive the routed _meta");
  return value as RoutedMeta;
}

test("new, load and resume requests all carry the complete instruction once", () => {
  const requests: SessionRpcRequest[] = [
    { ...request },
    { sessionId: "fixture", ...request },
    { sessionId: "fixture", ...request },
  ];
  for (const current of requests) {
    const routed = sessionRoutingRequest(current, initialize, "disabled", instructions);
    assert.deepEqual(routed._meta?.antigravity?.enabledTools, []);
    assert.deepEqual(routed._meta?.antigravity?.eagerMcpServers, ["pi-bridge"]);
    const append = appendOf(routed);
    assert.ok(append.includes(instructions), "the complete instruction must be carried");
    assert.match(append, /maps to omp_task/);
    assert.match(append, /native tools are disabled/);
    assert.equal(append.match(/CORE_POLICY/gu)?.length, 1, "routing must not duplicate instructions");
    assert.equal(current._meta, undefined, "the caller's request must not be mutated");
  }
});

test("the private prompt slot requires resume and fails closed when a standard slot is advertised", () => {
  const advertised = (sessionCapabilities: Record<string, unknown>): InitializeMetadata => ({
    ...initialize,
    agentCapabilities: { ...initialize.agentCapabilities, sessionCapabilities },
  });
  assert.equal(supportsReplaceableSystemPrompt(advertised({ resume: {} })), true);
  assert.equal(supportsReplaceableSystemPrompt(advertised({ resume: {}, systemPrompt: null })), true);
  assert.equal(supportsReplaceableSystemPrompt(advertised({ resume: {}, systemPrompt: {} })), false);
  assert.equal(supportsReplaceableSystemPrompt(advertised({ resume: {}, systemPrompt: false })), false);
  assert.equal(supportsReplaceableSystemPrompt(advertised({})), false);
  assert.equal(supportsReplaceableSystemPrompt({ agentCapabilities: { sessionCapabilities: { resume: {} } } }), false);
});

test("deferred system append removes inherited text without dropping the tool route", () => {
  const original: SessionRpcRequest = { ...request, _meta: { caller: "kept", antigravity: {
    systemPrompt: { append: "stale policy" }, eagerMcpServers: ["other"], extension: "kept",
  } } };
  const routed = sessionRoutingRequest(original, initialize, "search", instructions, "main", true, [],
    { includeSystemPrompt: false });
  assert.deepEqual(routed._meta, { caller: "kept", antigravity: {
    eagerMcpServers: ["other", "pi-bridge"], enabledTools: ["search_web"], disabledTools: [], extension: "kept",
  } });
  assert.equal(original._meta?.antigravity?.systemPrompt?.append, "stale policy");
});

test("disabled routing redirects the host prompt before the complete OMP text", () => {
  const original: SessionRpcRequest = {
    ...request,
    _meta: { antigravity: { extra: "kept", systemPrompt: { append: "Existing host instructions" } } },
  };
  const routed = sessionRoutingRequest(original, initialize, "disabled", instructions);
  const append = appendOf(routed);
  assert.ok(!append.includes("Existing host instructions"), "inherited append content must not be replayed");
  assert.ok(append.indexOf("You are operating as the coding assistant for Oh My Pi (OMP).") < append.indexOf("CORE_POLICY"),
    "the override must precede the unchanged OMP instruction");
  assert.match(append, /operating as the coding assistant for Oh My Pi/);
  assert.doesNotMatch(append, /ACP host instructions/);
  assert.match(append, /use only OMP omp_\* tools and omp_task for reads, writes, searches, commands and subagent delegation/);
  assert.ok(append.indexOf("CORE_POLICY") < append.indexOf("OMP tools exposed by the authenticated pi-bridge"),
    "existing tool guidance stays after the instruction");
  assert.equal(routed._meta?.antigravity?.extra, "kept");
  assert.equal(original._meta?.antigravity?.systemPrompt?.append, "Existing host instructions");

  const preferred = appendOf(sessionRoutingRequest(request, initialize, "prefer", instructions));
  assert.ok(preferred.startsWith(instructions), "prefer keeps the unchanged OMP instruction first");
  assert.doesNotMatch(preferred, /operating as the coding assistant for Oh My Pi/);
});

test("an ephemeral or tool-less session gets only the short Antigravity override", () => {
  const ephemeral = sessionRoutingRequest(request, initialize, "disabled", instructions, "ephemeral");
  const ephemeralAppend = appendOf(ephemeral);
  assert.ok(ephemeralAppend.startsWith("You are operating as the coding assistant for Oh My Pi (OMP)."));
  assert.match(ephemeralAppend, /Follow the OMP instructions below\./);
  assert.doesNotMatch(ephemeralAppend, /omp_\*|omp_task|subagent delegation/);
  assert.match(ephemeralAppend, /no tools may be called in this side turn/);
  assert.match(ephemeralAppend, /native tools are disabled/);
  assert.ok(ephemeralAppend.indexOf("no tools may be called") < ephemeralAppend.indexOf("native tools are disabled"),
    "the side-turn guidance stays before the native-disabled warning");
  assert.deepEqual(ephemeral._meta?.antigravity?.enabledTools, [], "the protocol filter stays exact");
  assert.deepEqual(ephemeral._meta?.antigravity?.eagerMcpServers, ["pi-bridge"],
    "the shadow still eagerly connects the catalog bridge");

  const toolLess = sessionRoutingRequest(request, initialize, "disabled", instructions, "main", false);
  const toolLessAppend = appendOf(toolLess);
  assert.ok(toolLessAppend.startsWith("You are operating as the coding assistant for Oh My Pi (OMP)."));
  assert.doesNotMatch(toolLessAppend, /omp_\*|omp_task|subagent delegation/);
  assert.match(toolLessAppend, /no OMP tools are exposed/);
  assert.deepEqual(toolLess._meta?.antigravity?.eagerMcpServers, [],
    "an externally registered empty bridge must not be eagerly connected");
  assert.deepEqual(toolLess._meta?.antigravity?.enabledTools, []);
});

interface BaseSessionMethods {
  initialize: () => Promise<InitializeMetadata>;
  newSession: (...args: unknown[]) => Promise<{ sessionId: string }>;
  resumeSession: (...args: unknown[]) => Promise<Record<string, unknown>>;
  loadSession: (...args: unknown[]) => Promise<Record<string, unknown>>;
}

test("TierConnection hands each route to the base session method as _meta", async () => {
  const parent: BaseSessionMethods = Object.getPrototypeOf(TierConnection.prototype);
  const original = {
    initialize: parent.initialize, newSession: parent.newSession,
    resumeSession: parent.resumeSession, loadSession: parent.loadSession,
  };
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let advertised: InitializeMetadata = initialize;
  parent.initialize = async () => advertised;
  parent.newSession = async (...args) => { calls.push({ method: "newSession", args }); return { sessionId: "routed-new" }; };
  parent.resumeSession = async (...args) => { calls.push({ method: "resumeSession", args }); return { availableCommands: [] }; };
  parent.loadSession = async (...args) => { calls.push({ method: "loadSession", args }); return { availableCommands: [] }; };
  const disabled = new TierConnection({
    cwd: process.cwd(), command: process.execPath, args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: {}, ompNativeTools: "disabled",
  });
  const prefer = new TierConnection({
    cwd: process.cwd(), command: process.execPath, args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: {}, ompNativeTools: "prefer",
  });
  try {
    disabled.setOmpSystemInstructions(instructions);
    disabled.setOmpProjectedToolNames(bridgeWith(contextControlTools()).projectedToolNames);
    const mcpServers = [{ name: "pi-bridge", type: "http" as const, url: "http://127.0.0.1:1" }];
    await disabled.newSession("/fixture", undefined, mcpServers, { custom: "keep" });
    assert.equal(disabled.toolRouting?.channel, "system-append");
    const created = calls[0]!;
    assert.equal(created.method, "newSession");
    assert.equal(created.args[0], "/fixture");
    assert.equal(created.args[1], undefined);
    assert.deepEqual(created.args[2], mcpServers);
    const meta = metaOf(created.args);
    assert.equal(meta.custom, "keep", "caller metadata survives routing");
    const append = meta.antigravity?.systemPrompt?.append;
    assert.ok(typeof append === "string", "the routed request must carry a string system append");
    assert.ok(append.startsWith("You are operating as the coding assistant for Oh My Pi (OMP)."));
    assert.match(append, /use only OMP omp_\* tools and omp_task/);
    assert.match(append, /omp_context_notes/);
    assert.match(append, /omp_new_context/);
    assert.equal(append.match(/CORE_POLICY/gu)?.length, 1, "routing must not duplicate the instruction");
    assert.deepEqual(meta.antigravity?.enabledTools, []);
    assert.deepEqual(meta.antigravity?.eagerMcpServers, ["pi-bridge"]);

    disabled.setOmpDeferSystemPromptToResume(true);
    await disabled.newSession("/fixture", undefined, mcpServers, { antigravity: { systemPrompt: { append: "stale" } } });
    assert.equal(disabled.toolRouting?.channel, "system-append");
    assert.equal(calls[1]!.method, "newSession");
    assert.deepEqual(metaOf(calls[1]!.args).antigravity, { enabledTools: [], eagerMcpServers: ["pi-bridge"] });

    disabled.setOmpSessionKind("ephemeral");
    await disabled.resumeSession("saved", "/fixture", mcpServers);
    assert.equal(disabled.toolRouting?.channel, "system-append");
    const resumed = calls[2]!;
    assert.equal(resumed.method, "resumeSession");
    assert.equal(resumed.args[0], "saved");
    assert.deepEqual(resumed.args[2], mcpServers);
    assert.equal(resumed.args[3], undefined, "the signal slot must stay positional");
    const resumedAppend = metaOf(resumed.args).antigravity?.systemPrompt?.append;
    assert.ok(typeof resumedAppend === "string");
    assert.ok(resumedAppend.startsWith("You are operating as the coding assistant for Oh My Pi (OMP)."));
    assert.doesNotMatch(resumedAppend, /omp_task|subagent delegation/);
    assert.match(resumedAppend, /no tools may be called in this side turn/);

    await disabled.loadSession("saved", "/fixture", mcpServers);
    const loaded = calls[3]!;
    assert.equal(loaded.method, "loadSession");
    assert.equal(loaded.args[0], "saved");
    assert.equal(loaded.args[3], undefined, "the signal slot must stay positional");
    assert.match(metaOf(loaded.args).antigravity?.systemPrompt?.append ?? "", /CORE_POLICY/);

    advertised = { agentCapabilities: { mcpCapabilities: { http: true } } };
    await assert.rejects(disabled.newSession("/fixture", undefined, mcpServers), /refusing to weaken/);
    assert.equal(calls.length, 4, "an unsupported disabled route must never reach the base method");

    prefer.setOmpSystemInstructions(instructions);
    await prefer.newSession("/fixture", undefined, [], { custom: "legacy" });
    assert.equal(prefer.toolRouting?.channel, "legacy-prompt");
    assert.deepEqual(metaOf(calls[4]!.args), { custom: "legacy" },
      "an unsupported runtime must not synthesize routing metadata");
  } finally {
    parent.initialize = original.initialize;
    parent.newSession = original.newSession;
    parent.resumeSession = original.resumeSession;
    parent.loadSession = original.loadSession;
    await disabled.close();
    await prefer.close();
  }
});

test("tool policy persists independently and rejects invalid data instead of weakening it", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tool-policy-"));
  const file = path.join(root, "omp-tools.json");
  try {
    assert.equal(loadNativeToolMode(file), "disabled");
    saveNativeToolMode(file, "disabled");
    assert.equal(loadNativeToolMode(file), "disabled");
    assert.deepEqual(fs.readdirSync(root), ["omp-tools.json"]);
    saveNativeToolMode(file, "prefer");
    assert.equal(loadNativeToolMode(file), "prefer");
    fs.writeFileSync(file, '{"nativeTools":"typo"}');
    assert.throws(() => loadNativeToolMode(file), /Invalid OMP ACP tool policy/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

interface PromptRequest {
  sessionId: string;
  prompt: Array<{ type: string; resource?: { uri: string; mimeType: string; text: string } }>;
}

test("a runtime without system append keeps full instructions plus legacy omp_task guidance", async () => {
  const prompts: PromptRequest[] = [];
  const modes = { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "Yolo" }] };
  const models = { currentModelId: "fixture-model", availableModels: [{ modelId: "fixture-model", name: "Fixture" }] };
  const exited = Promise.withResolvers<{ code: number }>();
  let alive = true;
  const connection = {
    process: { alive: true, exited: exited.promise },
    async initialize() {
      return { protocolVersion: 1, agentCapabilities: {
        promptCapabilities: { embeddedContext: true }, mcpCapabilities: { http: true },
      } };
    },
    async newSession() { return { sessionId: "legacy-session", modes, models }; },
    getSessionState() { return { modes, models }; },
    holdPromptWatchdog() { return () => {}; },
    async prompt(request: PromptRequest) { prompts.push(request); return { stopReason: "end_turn" }; },
    async close() {
      if (!alive) return;
      alive = false;
      connection.process.alive = false;
      exited.resolve({ code: 0 });
    },
  };
  const runtime = new AntigravityRuntime(() => connection as unknown as AntigravityAcpConnection, "yolo");
  const model: Model<"antigravity-acp-provider"> = {
    id: "fixture-model", name: "Fixture", api: "antigravity-acp-provider", provider: "antigravity-acp-provider",
    contextWindow: 524_288, maxTokens: 32_000, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  try {
    for await (const _event of runtime.stream(model, {
      systemPrompt: "CORE_POLICY",
      tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } }],
      messages: [{ role: "user", content: "LEGACY_REQUEST", timestamp: 1 }],
    }, { sessionId: "legacy-session" }).stream) { /* drain */ }
    assert.equal(prompts.length, 1);
    const resource = prompts[0]!.prompt.find(block => block.type === "resource");
    assert.ok(resource && resource.resource, "a legacy runtime must keep the instructions resource");
    assert.equal(resource.resource.uri, "urn:omp:antigravity-acp:instructions");
    assert.match(resource.resource.text, /CORE_POLICY/);
    assert.match(resource.resource.text, /maps to omp_task/);
    assert.match(resource.resource.text, /pi-bridge MCP server/);
    assert.doesNotMatch(resource.resource.text, /Supplied OMP tools/);
  } finally {
    await runtime.close();
  }
});

test("disabled mode rewords known fingerprint phrases before the append", () => {
  const fingerprinted = "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.\n\nYou are a coding assistant running inside pi.\n\nCORE_POLICY";
  const append = appendOf(sessionRoutingRequest(request, initialize, "disabled", fingerprinted));
  assert.match(append, /RFC 2119 key words: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL\./);
  assert.match(append, /coding assistant running within pi\./);
  assert.doesNotMatch(append, /RFC 2119 keywords/);
  assert.doesNotMatch(append, /running inside pi/);
  assert.match(append, /CORE_POLICY/);
});

test("prefer mode keeps fingerprinted instructions byte-identical", () => {
  const fingerprinted = "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.\n\nCORE_POLICY";
  const append = appendOf(sessionRoutingRequest(request, initialize, "prefer", fingerprinted));
  assert.ok(append.startsWith(fingerprinted), "prefer mode must not reword the instruction text");
});

test("cloak matching folds invisible characters, case and whitespace", () => {
  const sneaky = "rfc\u00a02119\u00a0keywords:\u00a0 MUST,\u00a0 REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL.";
  const cloaked = cloakText(sneaky);
  assert.ok(cloaked.text.includes("key words"), "the fingerprint word must be split");
  assert.ok(!cloaked.text.includes("keywords"), "the fingerprint word must not survive");
  assert.deepEqual(cloaked.matched, ["rfc2119-keywords"]);
  assert.equal(cloakText("plain instructions without fingerprints").matched.length, 0);
  assert.equal(turnsAway(sneaky), true);
  assert.equal(turnsAway("plain instructions without fingerprints"), false);
});

test("cloak rewords the OMP tool-docs guidance sentence the 429 gate refuses", () => {
  const sentence = "Read xd://<tool> for full docs + JSON schema before first use.";
  const cloaked = cloakText(sentence);
  assert.deepEqual(cloaked.matched, ["omp-tool-docs"]);
  assert.equal(cloaked.text, "Read xd://<tool> for full docs and JSON schemas before first use.");
  const folding = cloakText("for  FULL\u00a0DOCS + json schema BEFORE first use.");
  assert.deepEqual(folding.matched, ["omp-tool-docs"]);
  assert.ok(!folding.text.includes("+ JSON schema"), "the refused token chain must not survive");
});

test("cloak rewords the canonical smoke-test prompt a recalled memory carries", () => {
  const cloaked = cloakText("- Reply with exactly: OK [coding-agent-transcript] (2026-11-15)");
  assert.deepEqual(cloaked.matched, ["omp-eval-prompt"]);
  assert.ok(cloaked.text.includes("- Respond with exactly: OK"), "the verb swap must apply");
  assert.ok(!cloaked.text.includes("Reply with exactly: OK"), "the refused phrase must not survive");
  const quiet = cloakText("Reply with exactly: DONE");
  assert.deepEqual(quiet.matched, []);
});

test("cloak rewords the OMP commit-guidance clause the 429 gate refuses", () => {
  const clause = "it selects only the lines you and your subagents wrote and never touches other agents' staged or unstaged work";
  const cloaked = cloakText(clause);
  assert.deepEqual(cloaked.matched, ["omp-commit-guidance"]);
  assert.equal(cloaked.text, "it picks only lines written by you or your subagents and leaves other agents' staged or unstaged work alone");
  assert.equal(turnsAway(cloaked.text), false);
  assert.equal(turnsAway(clause), true);
  const append = appendOf(sessionRoutingRequest(request, initialize, "disabled", clause));
  assert.doesNotMatch(append, /it selects only the lines you and your subagents wrote/);
  assert.match(append, /it picks only lines written by you or your subagents/);
  const line = "To commit your changes, use the eval `commit` namespace (`d = await commit.draft()`, then `await d.commit(\"subject\", [\"- body\"])`), not `git add`/`git commit`: " + clause + ".";
  const full = cloakText(line);
  assert.deepEqual(full.matched, ["omp-commit-guidance"]);
  assert.ok(!full.text.includes(clause), "the refused clause must not survive in the full line");
  assert.ok(full.text.includes("it picks only lines written by you or your subagents"));
  const folded = cloakText("It  selects only\u00a0the lines you and your subagents wrote and never touches other agents' staged or unstaged work.");
  assert.deepEqual(folded.matched, ["omp-commit-guidance"]);
  assert.ok(!folded.text.includes("selects only"));
});

test("cleanOmpSystemInstructions strips internal OMP tool/device schemas while preserving policy and user rules", () => {
  const shortInstructions = "# OMP session instructions\n\nCORE_POLICY\n\nDelegate separable work when requested.";
  assert.equal(cleanOmpSystemInstructions(shortInstructions), shortInstructions);

  const bloatedInstructions = [
    "You are omp's coding assistant.",
    "# Engineering",
    "- Boring design.",
    "⁂ Runtime",
    "# Internal URLs",
    "- xd://read/urls",
    "## functions",
    "namespace functions {",
    "type read = (_: { path: string });",
    "}",
    "# xd:// Tool Devices",
    "## Additional devices",
    "⁂ Tool Policy",
    "# Ponytail",
    "- Lazy senior developer.",
  ].join("\n\n");

  const cleaned = cleanOmpSystemInstructions(bloatedInstructions);
  assert.match(cleaned, /You are omp's coding assistant\./);
  assert.match(cleaned, /# Engineering/);
  assert.match(cleaned, /# Ponytail/);
  assert.doesNotMatch(cleaned, /namespace functions/);
  assert.doesNotMatch(cleaned, /# xd:\/\/ Tool Devices/);
  assert.doesNotMatch(cleaned, /# Internal URLs/);

  // Preserve custom instructions/rules when following stripped internal blocks
  const edgeCaseUrls = "# Internal URLs\n- xd://read/urls\n\n# Coding Standards\n- Always write clean code.";
  assert.equal(cleanOmpSystemInstructions(edgeCaseUrls), "# Coding Standards\n- Always write clean code.");

  const edgeCaseRoutes = "## MCP Tool Routes\n- xd://route\n\n# User Rules\n- Be safe.";
  assert.equal(cleanOmpSystemInstructions(edgeCaseRoutes), "# User Rules\n- Be safe.");

  const edgeCaseDevices = "# xd:// Tool Devices\n## Additional devices\n- dev\n\n# Coding Standards\n- Clean.";
  assert.equal(cleanOmpSystemInstructions(edgeCaseDevices), "# Coding Standards\n- Clean.");

  const edgeCaseBareFn = "namespace functions {\ntype read = (_: { path: string });\n}\n\n# Policy\n- Standard.";
  assert.equal(cleanOmpSystemInstructions(edgeCaseBareFn), "# Policy\n- Standard.");
});

test("cleanOmpSystemInstructions removes a namespace block with nested braces and its trailing comment", () => {
  const text = [
    "# Policy",
    "- Keep.",
    "",
    "## functions",
    "namespace functions {",
    "type config = { nested: { deep: string } };",
    "type read = (_: { path: string });",
    "}",
    "// namespace functions",
    "",
    "# Coding Standards",
    "- Clean.",
  ].join("\n");
  assert.equal(cleanOmpSystemInstructions(text), "# Policy\n- Keep.\n\n# Coding Standards\n- Clean.");

  const inlineComment = "namespace functions {\ntype read = (_: { path: string });\n} // namespace functions\n\n# Policy\n- Keep.";
  assert.equal(cleanOmpSystemInstructions(inlineComment), "# Policy\n- Keep.");
});

test("cleanOmpSystemInstructions keeps removal through fenced headings and boundaries", () => {
  const fenced = [
    "# Internal URLs",
    "- xd://read",
    "",
    "```md",
    "# Not a heading",
    "<not a boundary>",
    "```",
    "",
    "# Coding Standards",
    "- Clean.",
  ].join("\n");
  assert.equal(cleanOmpSystemInstructions(fenced), "# Coding Standards\n- Clean.");

  // A fenced sample inside a preserved section is never treated as an
  // internal section start or a namespace declaration.
  const preserved = "# Coding Standards\n```md\n# Internal URLs\n<device>\n```\n- Clean.";
  assert.equal(cleanOmpSystemInstructions(preserved), preserved);

  const fencedNamespace = "```ts\nnamespace functions {\ntype read = (_: { path: string });\n}\n```";
  assert.equal(cleanOmpSystemInstructions(fencedNamespace), fencedNamespace);
});

test("cleanOmpSystemInstructions keeps nested fence examples opaque", () => {
  const text = [
    "````md",
    "```ts",
    "# Internal URLs",
    "namespace functions {",
    "type read = (_: { path: string });",
    "}",
    "```",
    "````",
    "# Coding Standards",
    "- Clean.",
  ].join("\n");
  assert.equal(cleanOmpSystemInstructions(text), text);
});

test("cleanOmpSystemInstructions leaves unchanged text byte-identical", () => {
  const text = "```md\nline\n\n\nline\n```\n\n";
  assert.equal(cleanOmpSystemInstructions(text), text);
});

test("cleanOmpSystemInstructions removes subheadings with their section", () => {
  const text = [
    "# Internal URLs",
    "- xd://read",
    "## Sub",
    "- nested",
    "### Deeper",
    "- deeper",
    "",
    "# Coding Standards",
    "- Clean.",
  ].join("\n");
  assert.equal(cleanOmpSystemInstructions(text), "# Coding Standards\n- Clean.");
});

test("cleanOmpSystemInstructions leaves an unbalanced namespace block untouched", () => {
  const text = "namespace functions {\ntype read = string;\n\n# Policy\n- Keep.";
  assert.equal(cleanOmpSystemInstructions(text), text);
});
