import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openOmp, trace, type TraceEntry } from "./omp-session-rpc.ts";

const prompts = (rows: TraceEntry[]) => rows.filter(row => row.kind === "prompt");
const recovery = (rows: TraceEntry[]) => rows.filter(row => ["new", "resume", "fork"].includes(row.kind));

// A real OMP process and the built adapter use stdio ACP and loopback MCP.
// Only the external model is replaced; the host owns its tree and compaction.
export async function exerciseRewind(source: string | undefined, scenario: "tree" | "long" | "timed" | "tools" | "tools-debug") {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-rewind-")));
  const state = path.join(home, "agent/antigravity-acp-provider");
  const start = (resume?: string) => openOmp(home, state, source, {}, resume);
  let host: { close(): Promise<void>; stderr(): string } | undefined;
  try {
    await fs.mkdir(state, { recursive: true });
    if (scenario === "tools-debug") {
      await fs.writeFile(path.join(state, "config.json"), JSON.stringify({ debugToolUpdates: true }));
    }
    await fs.mkdir(path.join(home, "work"));
    const reads = scenario === "tools" || scenario === "tools-debug" ? 6 : 1;
    for (let i = 0; i < reads; i++) {
      await fs.writeFile(path.join(home, `work/witness-${i}.txt`), `PRIVATE_TOOL_RESULT_${i}\n`);
    }
    await fs.writeFile(path.join(state, "models-cache.json"), JSON.stringify({ schemaVersion: 2,
      models: [{ modelId: "gemini-3.8-flash", name: "Offline flash" }] }));
    await fs.writeFile(path.join(state, "context.json"), JSON.stringify({ defaults: {
      contextWindow: 1_000_000, maxTokens: 32_000, usageMode: "off",
    }, models: {} }));
    await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ compaction: {
      enabled: true, methodOrder: ["soft"], keepRecentTokens: 128, reserveTokens: 8_192,
      asyncEnabled: false, autoContinue: true,
    }, memory: { enabled: false } }));
    let rpc = host = start();
    const rows = () => trace(state);
    // OMP caps RPC responses below the size of the long transcript. A durable
    // cursor keeps snapshots bounded without modifying the actual history.
    let since: string | undefined;
    const entries = async () => {
      const entries = (await rpc.command("get_entries", { since })).data?.entries;
      assert.ok(entries);
      return entries;
    };
    const last = async (role: string) => {
      const entry = (await entries()).findLast(row => row.message?.role === role);
      assert.ok(entry, `Missing ${role} transcript entry`);
      return entry;
    };
    async function navigate(entryId: string) {
      const before = (await rows()).length;
      const result = (await rpc.command("navigate_tree", { entryId, summarize: false })).data;
      assert.equal(result?.cancelled, false);
      const nav = (await rows()).slice(before);
      assert.ok(nav.some(row => row.event === "session_tree"));
      assert.deepEqual([...recovery(nav), ...prompts(nav)], [], "navigation alone must not touch ACP");
      return result.editorText;
    }
    async function send(request: string) {
      const before = (await rows()).length;
      await rpc.prompt(request);
      const turn = (await rows()).slice(before);
      assert.ok(!turn.some(row => row.kind === "before-compact" || row.event === "session_compact"),
        "pre-prompt maintenance must not replace a recoverable history with a summary");
      const label = request.split(" ", 1)[0];
      const sent = prompts(turn);
      assert.deepEqual(sent.map(row => [row.labels, row.hiddenSeed, row.history, row.toolResult]),
        [[[label], false, false, false]], "send the new request once without history or tool deliveries");
      const [prompt] = sent;
      assert.ok(prompt.id && prompt.messageId && prompt.pid);
      return { id: prompt.id, messageId: prompt.messageId, pid: prompt.pid, turn };
    }
    async function forkFrom(entryId: string, old: string, next: string, base: { id: string; messageId: string }) {
      const restored = await navigate(entryId);
      assert.equal(restored, old);
      // The host's Retry turn action navigates to the user node and submits
      // its restored draft. This is distinct from the /retry failure command.
      const child = await send(next === old ? restored : next);
      assert.notEqual(child.id, base.id);
      const forks = recovery(child.turn).filter(row => row.kind === "fork");
      assert.deepEqual(forks.map(row => [row.source, row.messageId, row.id]), [[base.id, base.messageId, child.id]]);
      assert.ok(!forks[0].retained?.includes(old), "fork must cut before the withdrawn request");
      return child;
    }
    async function resumeAt(entryId: string, next: string, id: string) {
      await navigate(entryId);
      const result = await send(next);
      assert.equal(result.id, id);
      assert.deepEqual(recovery(result.turn).map(row => [row.kind, row.id]), [["resume", id]]);
      return result;
    }

    async function interruptAndEdit(base: { id: string; messageId: string }, label: "RW_ZERO" | "RW_THINKING" | "RW_PARTIAL") {
      const phase = { RW_ZERO: "held", RW_THINKING: "thinking_delta", RW_PARTIAL: "text_delta" }[label];
      const before = (await rows()).length;
      const sent = await rpc.command("prompt", { message: label });
      const observed = await rpc.until(async () => (await rows()).slice(before).find(row =>
        row.kind === phase || row.kind === "adapter-error"), phase);
      assert.equal(observed.kind, phase, observed.message);
      await rpc.command("abort");
      assert.equal((await rpc.frame("prompt_result", sent.id, label)).status, "aborted");
      const edit = await forkFrom((await last("user")).id, label, `${label}_EDIT`, base);
      const interrupted = (await rows()).slice(before);
      assert.ok(interrupted.some(row => row.kind === "cancel" && row.id === base.id));
      assert.deepEqual(prompts(interrupted).map(row => row.label), [label, `${label}_EDIT`]);
      return edit;
    }

    if (scenario === "timed") {
      const base = await send("RW_TIMED");
      const answer = (await last("assistant")).message!;
      assert.equal(answer.stopReason, "stop");
      const blocks = answer.content;
      assert.ok(Array.isArray(blocks));
      assert.ok(Number.isFinite(blocks[0]?.duration) && blocks[0].duration >= 0, JSON.stringify(blocks));
      assert.deepEqual(blocks, [
        { type: "thinking", thinking: "Offline thought.", duration: blocks[0].duration },
        { type: "text", text: "Offline answer." },
      ]);
      let target: string | undefined;
      for (const label of ["RW_FOLLOW", "RW_AGAIN"]) {
        const appended = await send(label);
        assert.equal(appended.id, base.id);
        assert.deepEqual(recovery(appended.turn), []);
        target ??= (await last("user")).id;
      }
      const file = (await rpc.command("get_state")).data?.sessionFile;
      assert.ok(file && target);
      await rpc.close();
      rpc = host = start(file);
      const resumed = await send("RW_REOPEN");
      assert.equal(resumed.id, base.id);
      assert.deepEqual(recovery(resumed.turn).map(row => [row.kind, row.id]), [["resume", base.id]]);
      await forkFrom(target, "RW_FOLLOW", "RW_REVISED", base);
      assert.deepEqual((await rows()).filter(row => row.kind === "execution" || row.kind === "tool-delivered"), []);
      return;
    }

    if (scenario === "tools" || scenario === "tools-debug") {
      const base = await send("RW_BASE");
      const tools = await send("RW_TOOLS");
      assert.equal(tools.id, base.id);
      assert.equal(tools.turn.filter(row => row.kind === "tool-delivered").length, 6);
      await interruptAndEdit(tools, "RW_THINKING");
      const log = await rows();
      assert.equal(log.filter(row => row.kind === "execution").length, 6, "editing must not repeat tools");
      assert.equal(log.filter(row => row.kind === "tool-delivered").length, 6, "results must not be redelivered");
      return;
    }

    if (scenario === "tree") {
      const base = await send("RW_BASE");
      const tool = await send("RW_TOOL");
      assert.equal(tool.id, base.id);
      assert.deepEqual(recovery(tool.turn), [], "ordinary append needs no recovery");
      const target = (await last("user")).id;
      const a = await send("RW_A_TAIL");
      assert.equal(a.id, base.id);
      const aLeaf = await last("assistant");
      const b = await forkFrom(target, "RW_TOOL", "RW_EDIT", base);
      const bLeaf = await last("assistant");
      await resumeAt(aLeaf.id, "RW_BACK_TO_A", a.id);
      const returned = await resumeAt(bLeaf.id, "RW_BACK_TO_B", b.id);
      const originalLeaf = await last("assistant");
      const retried = await forkFrom((await last("user")).id, "RW_BACK_TO_B", "RW_BACK_TO_B", b);
      const retriedLeaf = await last("assistant");
      const boundary = (turn: TraceEntry[]) => turn.findLast(row => row.kind === "done-usage")?.boundaryId;
      assert.ok(boundary(returned.turn));
      assert.ok(boundary(retried.turn));
      assert.notEqual(boundary(returned.turn), boundary(retried.turn), "identical regenerated answers are distinct turns");
      // Both answers and both prompts are byte-identical. Blindly continuing
      // the loaded session would leak the regenerated answer into its sibling.
      await resumeAt(originalLeaf.id, "RW_AFTER_ORIGINAL", returned.id);
      let retained = await resumeAt(retriedLeaf.id, "RW_AFTER_RETRY", retried.id);
      for (const label of ["RW_ZERO", "RW_THINKING", "RW_PARTIAL"] as const) {
        retained = await interruptAndEdit(retained, label);
      }
      const log = await rows();
      assert.deepEqual(log.filter(row => row.kind === "execution").map(row => row.label), ["read"]);
      assert.deepEqual(log.filter(row => row.kind === "tool-delivered").map(row => row.id), [a.id]);
      return;
    }

    // More than seven physical 188,000-byte frames even without history
    // framing. The independent cold fork below checks the actual default gate.
    const chinese = "这是保留的中文对话。".repeat(5000);
    let prefix = await send(`RW_LONG_0 ${chinese}`);
    for (let i = 1; i < 10; i++) {
      const appended = await send(`RW_LONG_${i} ${chinese}`);
      assert.equal(appended.id, prefix.id);
      prefix = appended;
      if (i % 3 === 2) since = (await last("assistant")).id;
    }
    const a = await send("RW_ORIGINAL");
    const aLeaf = await last("assistant");
    const b = await forkFrom((await last("user")).id, "RW_ORIGINAL", "RW_REVISED", prefix);
    const bLeaf = await last("assistant");
    const marker = b.turn.findLast(row => row.kind === "done-usage")?.boundaryId;
    assert.ok(marker, "final assistant needs a completion marker");
    assert.equal(bLeaf.message?.ompAcpBoundaryId, marker, "OMP snapshots must preserve the completion marker");
    assert.ok(b.turn.slice(0, b.turn.findIndex(row => row.kind === "stream")).some(row => row.kind === "probe" && !row.managed),
      "OMP must not rely on pre-navigation occupancy before the provider call");
    assert.equal(b.turn.findLast(row => row.kind === "done-usage")?.usage?.contextTokensSource, "server");
    await rpc.until(async () => (await rows()).find(row => row.kind === "peer-exit" && row.pid === b.pid), "idle ACP process exit");
    await resumeAt(aLeaf.id, "RW_AFTER_IDLE", a.id);
    const file = (await rpc.command("get_state")).data?.sessionFile;
    assert.ok(file);
    await rpc.close();
    assert.ok((await fs.readFile(file, "utf8")).includes(marker), "saved transcript must include the original marker");
    rpc = host = start(file);
    const reloaded = (await entries()).find(entry => entry.id === bLeaf.id);
    assert.equal(reloaded?.message?.ompAcpBoundaryId, marker, "restart must recover the same assistant marker");
    const restarted = await resumeAt(bLeaf.id, "RW_AFTER_RESTART", b.id);
    assert.ok(restarted.turn.find(row => row.kind === "stream")?.boundaries?.includes(marker),
      "provider context conversion dropped the completed boundary");
    const afterThinking = await interruptAndEdit(restarted, "RW_THINKING");
    await interruptAndEdit(afterThinking, "RW_PARTIAL");

    // A separate OMP transcript has no right to the original route. Its cold
    // rebuild must overflow before any ACP request, compact, then retry once.
    await rpc.command("fork");
    const beforeCold = (await rows()).length;
    await rpc.prompt("RW_COLD");
    const cold = (await rows()).slice(beforeCold);
    const overflow = cold.findIndex(row => row.kind === "adapter-error" && row.requiresCompaction);
    assert.ok(overflow >= 0, "independent cold replay must actually exceed the default history budget");
    const counts = cold[overflow].message?.match(/requires (\d+) hidden history seed steps \(safe limit is (\d+)\)/);
    assert.ok(counts && Number(counts[1]) > 6 && Number(counts[2]) === 6, cold[overflow].message);
    assert.equal(prompts(cold.slice(0, overflow)).length, 0);
    const compacted = cold.findIndex(row => row.event === "session_compact");
    assert.ok(compacted > overflow);
    const coldId = cold.slice(0, overflow).find(row => row.kind === "new")?.id;
    assert.ok(coldId && coldId !== a.id && coldId !== b.id);
    assert.deepEqual(prompts(cold).filter(row => row.id === coldId).map(row => row.label), ["RW_COLD"]);
  } catch (error) {
    const recent = (await trace(state)).slice(-50).map(row => [row.event ?? row.kind, row.label ?? row.managed,
      row.id ?? row.sessionId, row.messageId ?? row.message]);
    throw new Error(`${String(error)}\n${JSON.stringify(recent)}\n${host?.stderr()}`, { cause: error });
  } finally {
    try { await host?.close(); } finally { await fs.rm(home, { recursive: true, force: true }); }
  }
}
