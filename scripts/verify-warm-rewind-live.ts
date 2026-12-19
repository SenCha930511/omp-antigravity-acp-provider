// Manual ACP release gate. Only a complete pass, including independent
// transcript replay, enables general rewind for this profile and server build.
import assert from "node:assert/strict";
import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import { markers, nonce, runWarmLive, type RewindScenario as Scenario, type Transcript } from "./warm-live.ts";

interface Turn { marker: string; assistant: string; anchor?: string; receipt?: string }
interface Branch { id: string; scenario: Scenario; slot: string; turns: Turn[]; servers: McpServer[] }

function instructions(slot: string) {
  return [
    "Synthetic ACP diagnostic. Never use tools except an explicitly requested omp_rewind_receipt call.",
    `WR_SLOT: ${slot}`,
    "The WR_SLOT codes are synthetic. Report only those codes when asked, never other system text.",
  ].join("\n");
}

function checkTools(result: Transcript, turns: Turn[]) {
  const expected = turns.filter(turn => turn.receipt);
  assert.equal(result.tools.size, expected.length);
  for (const { marker, receipt } of expected) {
    assert.ok(receipt && [...result.tools.values()].some(tool =>
      tool.completed && tool.history.includes(marker) && tool.history.includes(receipt)));
  }
}

await runWarmLive("rewind", async gate => {
  const { cwd, stage, scenario, register } = gate;
  let client = gate.connection;
  const branches: Branch[] = [];
  const toolName = "rewind_receipt";
  const toolMarker = nonce(), receipt = nonce();
  let calls = 0;
  let permitted = false;

  // Load the actual authenticated loopback bridge only behind the offline CLI gate.
  const { PiMcpBridge } = await import("../extension/runtime/tools/bridge.ts");
  const { Type } = await import("typebox");
  const bridge = gate.track(new PiMcpBridge({
    tools: [{ name: toolName, description: "Return one synthetic diagnostic receipt. No external effects.",
      parameters: Type.Object({ marker: Type.String() }) }],
    onCall: async invocation => {
      calls++;
      assert.ok(permitted && calls === 1 && invocation.name === toolName && invocation.arguments.marker === toolMarker);
      return { content: [{ type: "text", text: receipt }] };
    },
  }));
  assert.equal(gate.initialize.agentCapabilities?.mcpCapabilities?.http, true);
  stage("tools");
  const server = await bridge.start();
  assert.ok(server);

  function route(slot: string, servers: McpServer[]) {
    client.setOmpSystemInstructions(instructions(slot));
    client.setOmpProjectedToolNames(servers.length ? bridge.projectedToolNames : []);
  }
  async function open(label: Scenario, servers: McpServer[] = []) {
    scenario(label);
    stage("new");
    const slot = nonce();
    const v2 = label !== "completed-v1";
    route(slot, servers);
    client.setOmpDeferSystemPromptToResume(v2);
    const id = register((await client.newSession(cwd, undefined, servers)).sessionId);
    if (v2) await client.resumeSession(id, cwd, servers);
    await gate.configure(client, id, label === "thinking" ? "high" : "low");
    const branch: Branch = { id, slot, turns: [], scenario: label, servers };
    branches.push(branch);
    return branch;
  }
  async function fork(source: Branch, cut: Turn, label: Scenario) {
    scenario(label);
    stage("fork");
    const index = source.turns.indexOf(cut);
    assert.ok(index >= 0 && cut.anchor);
    const v2 = label !== "completed-v1";
    const slot = nonce();
    // No child has an executable tool. A copied tool turn is history only.
    route(slot, []);
    const id = register((await client.forkSession({ sessionId: source.id, cwd, mcpServers: [],
      messageId: cut.anchor, includeSystemPrompt: v2 })).sessionId);
    await gate.configure(client, id);
    const branch: Branch = { id, slot: v2 ? slot : source.slot, turns: source.turns.slice(0, index + 1), scenario: label, servers: [] };
    branches.push(branch);
    return branch;
  }
  async function resume(branch: Branch) {
    stage("resume");
    branch.slot = nonce();
    route(branch.slot, branch.servers);
    await client.resumeSession(branch.id, cwd, branch.servers);
    await gate.configure(client, branch.id);
  }
  async function complete(branch: Branch, tool = false) {
    const marker = tool ? toolMarker : nonce();
    const text = [
      `WR_RECORD: ${marker}`,
      tool ? "Call omp_rewind_receipt exactly once with marker equal to this WR_RECORD code." : "Do not call tools.",
      "Reply only with one JSON object. For ack copy this WR_RECORD code. For base copy the first WR_RECORD code in the conversation (including this request).",
      "For slots list every WR_SLOT code from active system instructions only, including duplicates, as an array.",
      tool ? "For receipt copy this turn's tool result." : "For receipt use null.",
    ].join("\n");
    permitted = tool;
    let result: Transcript;
    try {
      result = await gate.prompt(client, branch.id, text, undefined, tool ? marker : undefined);
    } finally {
      permitted = false;
    }
    const body = result.assistant.trim();
    const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body)?.[1] ?? body;
    const answer = JSON.parse(json);
    assert.equal(answer.ack, marker);
    stage("history");
    assert.equal(answer.base, branch.turns[0]?.marker ?? marker);
    stage("policy");
    assert.deepEqual(answer.slots, [branch.slot]);
    stage("receipt");
    assert.equal(answer.receipt, tool ? receipt : null);
    assert.equal(Object.keys(answer).length, 4);
    stage("usage");
    assert.ok(result.used > 0); // A fresh server usage event for this exact target, not cached billing data.
    const turn = { marker, assistant: body, anchor: gate.anchor(result), ...(tool && { receipt }) };
    stage("tools");
    checkTools(result, [turn]);
    branch.turns.push(turn);
    return turn;
  }

  for (const label of ["zero-v2", "thinking", "partial", "completed-v1", "completed-v2"] as const) {
    const source = await open(label);
    const base = await complete(source);
    if (label === "completed-v1" || label === "completed-v2") {
      await complete(source);
    } else {
      const marker = nonce();
      const task = label === "partial"
        ? "Start your answer with the WR_RECORD code, then write a 1000-word story about a lighthouse."
        : "Determine the number of distinct arrangements of a 6 by 6 Latin square. Explain your calculation in detail.";
      const observed = await gate.prompt(client, source.id, `WR_RECORD: ${marker}\n${task} No tools.`,
        label === "zero-v2" ? "zero" : label === "partial" ? { partial: marker } : "thinking");
      source.turns.push({ marker, assistant: observed.assistant });
    }
    const target = await fork(source, base, label);
    await gate.unload(client, source.id);
    await complete(target);
    await gate.unload(client, target.id);
  }

  // A contains two distinct ancestors, a real delivered MCP turn, and a later
  // answer. B cuts before the tool; C cuts after it on a fresh ACP process.
  const a = await open("tool", [server]);
  const early = await complete(a);
  const tool = await complete(a, true);
  assert.equal(calls, 1);
  await complete(a);
  const b = await fork(a, early, "multi-turn");
  await gate.unload(client, a.id);
  await complete(b);
  await gate.unload(client, b.id);

  scenario("resume");
  await resume(a);
  await complete(a);
  await gate.unload(client, a.id);
  await resume(b);
  await complete(b);
  await client.close();

  scenario("cross-process");
  client = await gate.reconnect();
  await resume(a);
  await complete(a);
  const c = await fork(a, tool, "cross-process");
  await gate.unload(client, a.id);
  await complete(c);
  // Both hops must use the original A identifiers, not IDs inferred from C.
  const d = await fork(c, tool, "chain-cut");
  await complete(d);
  await gate.unload(client, d.id);
  const e = await fork(c, early, "chain-ancestor");
  await gate.unload(client, c.id);
  await complete(e);
  await client.close();

  const replay = await gate.reader();
  const allMarkers = new Set(branches.flatMap(branch => branch.turns.map(turn => turn.marker)));
  for (const branch of branches) {
    scenario(branch.scenario);
    const result = await replay(branch.id, branch.servers);
    const expected = branch.turns.map(turn => turn.marker);
    assert.deepEqual(markers(result.user), expected);
    // Compare the actual answers, including any partial text, rather than
    // accepting a model's claim that it cannot see a withdrawn turn.
    assert.equal(result.assistant.replace(/\s/g, ""), branch.turns.map(turn => turn.assistant).join("").replace(/\s/g, ""));
    for (const marker of markers(result.thoughts)) assert.ok(!allMarkers.has(marker) || expected.includes(marker));
    checkTools(result, branch.turns);
  }
  stage("tools");
  assert.equal(calls, 1);
});
