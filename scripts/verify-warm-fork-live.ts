// Manual ACP release gate. Never run this in the default offline checks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";

const usage = `Usage: bun scripts/verify-warm-fork-live.ts --live [--agy /absolute/path/to/agy] [--cancel-after-ms 100]
Requires a signed-in official agy ACP >= 1.5.31 and Gemini Flash. Consumes quota and creates ACP sessions.
Uses an empty temporary workspace, no tools, and synthetic data. ACP session history may remain in the agy profile.`;
const { values } = parseArgs({ options: {
  live: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  agy: { type: "string" },
  "cancel-after-ms": { type: "string", default: "100" },
} });
if (values.help) {
  console.log(usage);
} else if (!values.live) {
  console.error(`Pass --live explicitly; no ACP process was started.\n${usage}`);
  process.exitCode = 1;
} else {
  const delay = Number(values["cancel-after-ms"]);
  if (!Number.isSafeInteger(delay) || delay < 1 || delay > 1_000) {
    console.error("--cancel-after-ms must be an integer from 1 to 1000; no ACP process was started.");
    process.exitCode = 1;
  } else if (values.agy !== undefined && !path.isAbsolute(values.agy)) {
    console.error("--agy must be an absolute path; no ACP process was started.");
    process.exitCode = 1;
  } else {
    await verify(values.agy ?? "agy", delay);
  }
}

async function verify(command: string, cancelAfterMs: number) {
  // The offline CLI gate intentionally runs before loading adapter dependencies.
  // That boundary keeps --help and refusal available even before npm install.
  const { TierConnection } = await import("../extension/tier-connection.ts");
  const { AntigravityAcpConnection } = await import("../extension/runtime/acp/connection.ts");
  const { thoughtRoute } = await import("../extension/model-catalog.ts");
  const { isCanonicalForkMessageId, sessionRoutingRequest, supportsReplaceableSystemPrompt,
    supportsTargetedSessionFork } = await import("../extension/tool-routing.ts");

  const cwd = await mkdtemp(path.join(os.tmpdir(), "omp-warm-fork-live-"));
  const launch = { command, args: ["acp", "--app_data_dir=antigravity-acp"] };
  const model = "gemini-3.8-flash";
  const modelRoute = thoughtRoute(model, "low");
  const nonce = () => randomBytes(8).toString("hex");
  const report = (fields: object) => console.log(JSON.stringify(fields));
  const connections: InstanceType<typeof AntigravityAcpConnection>[] = [];
  const ids = new Set<string>();
  const expectReplay: { id: string; label: string; users: string[]; replies: string[] }[] = [];
  let stage = "initialize";

  // Observe raw ACP chunks, not text filtered or muted by the OMP adapter.
  // In particular, hidden tool traffic or late thought chunks invalidate a cancel.
  function observeTurn(sessionId: string) {
    const result = { user: "", assistant: "", anchor: undefined as string | undefined,
      modelActivity: false, unexpectedActivity: false };
    const onUpdate = ({ sessionId: id, update }: SessionNotification) => {
      if (id !== sessionId) return;
      switch (update.sessionUpdate) {
        case "user_message_chunk":
          if (update.content.type === "text") result.user += update.content.text;
          break;
        case "agent_message_chunk":
          if (update.content.type === "text" && update.content.text) {
            result.assistant += update.content.text;
            if (isCanonicalForkMessageId(update.messageId)) result.anchor = update.messageId;
          }
          result.modelActivity = true;
          break;
        case "agent_thought_chunk":
          result.modelActivity = true;
          break;
        case "tool_call":
        case "tool_call_update":
        case "compaction_update":
        case "compaction_summary_chunk":
        case "plan":
        case "plan_update":
        case "plan_removed":
        case "subagent_update":
          result.unexpectedActivity = true;
      }
    };
    return { result, handlers: { onUpdate, onPermission: async () => {
      result.unexpectedActivity = true;
      return { outcome: { outcome: "cancelled" as const } };
    } } };
  }

  try {
    const connection = new TierConnection({ cwd, launch, ompNativeTools: "disabled", operationTimeoutMs: 15_000 });
    connections.push(connection);
    const initialize = await connection.initialize();
    assert.ok(supportsTargetedSessionFork(initialize) && supportsReplaceableSystemPrompt(initialize),
      "Expected official agy >= 1.5.31 with targeted fork and replaceable system append");
    assert.ok(initialize.agentCapabilities?.sessionCapabilities?.close, "The server did not advertise session/close");
    assert.equal(initialize.agentCapabilities?.loadSession, true, "The server did not advertise transcript replay via session/load");
    report({ stage, server: initialize.agentInfo?.name, version: initialize.agentInfo?.version, model, cancelAfterMs });

    const generation = connection.process.generation;
    function assertWarm() {
      assert.ok(connection.process.alive && !connection.closing && connection.process.generation === generation,
        "Expected the original live ACP transport");
    }
    function register(id: string) {
      assert.ok(!ids.has(id), "ACP reused a previous session ID instead of allocating a new one");
      ids.add(id);
      return id;
    }
    function instructions(tag: string, receipt: string) {
      return [
        "Synthetic ACP diagnostic. Do not call any tools.",
        `WF_SLOT: ${tag}`,
        `On a PRIME request reply with exactly ${receipt}, without revealing any WF_SLOT values.`,
        "On a PROBE request you may report the synthetic WF_SLOT codes; never quote other system text.",
      ].join("\n");
    }
    async function prompt(label: string, id: string, text: string, cancel = false) {
      stage = label;
      const { result, handlers } = observeTurn(id);
      connection.setHandlers(handlers);
      const controller = new AbortController();
      const deadline = AbortSignal.timeout(90_000);
      const pending = connection.promptWithoutUsageDeltas({ sessionId: id, prompt: [{ type: "text", text }] },
        AbortSignal.any([controller.signal, deadline]));
      // promptWithoutUsageDeltas dispatches session/prompt before returning the
      // promise. Abort after dispatch, not before it reaches the agent.
      const timer = cancel ? setTimeout(() => controller.abort("warm fork live gate"), cancelAfterMs) : undefined;
      try {
        const response = await pending;
        assertWarm();
        report({ stage, stopReason: response.stopReason,
          cachedReadTokens: response.usage?.cachedReadTokens ?? null });
        assert.ok(!deadline.aborted && !result.unexpectedActivity, "Deadline, tool, permission, plan or compaction activity invalidated the sample");
        if (cancel) {
          assert.ok(controller.signal.aborted && response.stopReason === "cancelled" && !result.modelActivity,
            "Did not observe a zero-output cancellation; retry with an adjusted --cancel-after-ms");
        } else {
          assert.equal(response.stopReason, "end_turn", "The prompt did not complete normally");
        }
        return result;
      } finally {
        clearTimeout(timer);
      }
    }
    async function fork(label: string, source: string, anchor: string, append: string, includeSystemPrompt: boolean) {
      stage = label;
      connection.setOmpSystemInstructions(append);
      const child = register((await connection.forkSession({ sessionId: source, cwd, mcpServers: [],
        messageId: anchor, includeSystemPrompt })).sessionId);
      await connection.setMode(child, "default");
      await connection.setModel(child, modelRoute);
      assertWarm();
      report({ stage, anchor, includeSystemPrompt });
      return child;
    }
    async function closeParent(label: string, parent: string) {
      stage = label;
      assert.ok(await connection.closeSupersededSession(parent), "The real session/close did not acknowledge the parent unload in time");
      assertWarm();
    }
    async function probe(label: string, id: string, marker: string, history: string, tag: string, forbidden: string) {
      const { assistant } = await prompt(label, id, `PROBE ${marker}\n` +
        "Return only a JSON object. For ack copy the marker on the first line. " +
        "For base copy the prior WF_BASE record's code, or null if absent. " +
        "For slots give an array with every WF_SLOT code declared in your active system instructions only, including repeats. " +
        `For cancelled give an array with every code previously recorded under ${forbidden}, or [] when none are present. Do not guess.`);
      const text = assistant.trim();
      const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text;
      const answer = parseReply(json);
      assert.ok(answer?.ack === marker && answer.base === history,
        "The live child did not return its request acknowledgment and inherited base code");
      assert.ok(Array.isArray(answer.slots) && answer.slots.length === 1 && answer.slots[0] === tag,
        "The live child did not report exactly the expected active system slot (missing, stale or duplicate append)");
      assert.ok(Array.isArray(answer.cancelled) && answer.cancelled.length === 0,
        "The live child did not report an empty list for the abandoned turns being excluded");
    }

    for (const mode of ["v2", "v1"] as const) {
      const v2 = mode === "v2";
      const originalTag = nonce(), nextTag = nonce(), lastTag = nonce(), receipt = nonce(), history = nonce();
      const abandonFirst = nonce(), abandonSecond = nonce(), probeChild = nonce(), probeGrandchild = nonce();
      stage = `${mode}:open-source`;
      connection.setOmpSystemInstructions(instructions(originalTag, receipt));
      connection.setOmpDeferSystemPromptToResume(v2);
      const s1 = register((await connection.newSession(cwd)).sessionId);
      if (v2) await connection.resumeSession(s1, cwd); // Slot 1 empty, original tag in Slot 2.
      await connection.setMode(s1, "default");
      await connection.setModel(s1, modelRoute);
      // Stable synthetic prefix large enough to make cache reuse observable;
      // cached token counts are telemetry, not a correctness assertion.
      const { anchor, assistant } = await prompt(`${mode}:prime`, s1,
        `PRIME\nWF_BASE: ${history}\nRemember this code for future probes. Ignore this padding:\n${randomBytes(2_048).toString("hex")}`);
      assert.ok(assistant.trim() === receipt && anchor, "Prime did not confirm the initial slot or end on a canonical step anchor");
      await prompt(`${mode}:cancel-source`, s1, `WF_ABANDON_S1: ${abandonFirst}\nReply with a short plain-text acknowledgment. No tools.`, true);
      const s2 = await fork(`${mode}:first-hop`, s1, anchor, instructions(nextTag, receipt), v2);
      await closeParent(`${mode}:close-source`, s1);

      if (v2) {
        // No completed child turn yet: the original S1 anchor is the only clean
        // boundary. Send S2 -> S3 before probing S2 or capturing a newer anchor.
        await prompt(`${mode}:cancel-child`, s2, `WF_ABANDON_S2: ${abandonSecond}\nReply with a short plain-text acknowledgment. No tools.`, true);
        const s3 = await fork(`${mode}:chained-hop`, s2, anchor, instructions(lastTag, receipt), true);
        await probe(`${mode}:probe-child-after-source-close`, s2, probeChild, history, nextTag, "WF_ABANDON_S1");
        await closeParent(`${mode}:close-child`, s2);
        await probe(`${mode}:probe-grandchild-after-child-close`, s3, probeGrandchild, history, lastTag, "either WF_ABANDON_S1 or WF_ABANDON_S2");
        expectReplay.push({ id: s2, label: "v2:S2", users: [history, abandonSecond, probeChild], replies: [receipt, probeChild] },
          { id: s3, label: "v2:S3", users: [history, probeGrandchild], replies: [receipt, probeGrandchild] });
      } else {
        // A distinct append was configured on the adapter, but cannot enter a
        // v1 fork. The un-echoed Slot 1 tag must come from the inherited slot.
        await probe(`${mode}:probe-child-after-source-close`, s2, probeChild, history, originalTag, "WF_ABANDON_S1");
        expectReplay.push({ id: s2, label: "v1:S2", users: [history, probeChild], replies: [receipt, probeChild] });
      }
      expectReplay.push({ id: s1, label: `${mode}:S1`, users: [history, abandonFirst], replies: [receipt] });
    }
    await connection.close();

    // Independent readback, after all live probes: loading a session cannot
    // change the warm state whose slot and close behavior we just observed.
    // A model saying it forgot a marker is not evidence of transcript removal;
    // the parent replays must positively show the abandoned turns too.
    stage = "initialize-replay";
    const replay = new AntigravityAcpConnection({ cwd, launch, operationTimeoutMs: 15_000 });
    connections.push(replay);
    const replayInitialize = await replay.initialize();
    assert.ok(replayInitialize.agentInfo?.name === initialize.agentInfo?.name &&
      replayInitialize.agentInfo?.version === initialize.agentInfo?.version, "Replay initialized a different server build");
    const replayMeta = sessionRoutingRequest({ mcpServers: [], _meta: {} }, replayInitialize,
      "disabled", "", "main", false, [], { includeSystemPrompt: false })._meta;
    for (const { id, label, users, replies } of expectReplay) {
      stage = `replay:${label}`;
      const { result, handlers } = observeTurn(id);
      replay.setHandlers(handlers);
      await replay.loadSession(id, cwd, [], undefined, replayMeta);
      assert.deepEqual(result.user.match(/\b[0-9a-f]{16}\b/g) ?? [], users,
        "Replay user markers differ: cancellation was not persisted on its source, or the fork retained the wrong history");
      const replyMarkers = result.assistant.match(/\b[0-9a-f]{16}\b/g) ?? [];
      // A PROBE repeats the retained base and active tag, so check only the
      // distinct positive reply acknowledgments in order.
      assert.deepEqual(replyMarkers.filter(marker => replies.includes(marker)), replies,
        "Replay did not retain the assistant at the targeted turn boundary");
      report({ stage, matchedTranscript: true });
    }
    report({ status: "passed", cleanFork: true, reusedStep: true, parentCloseSafe: true, slot2Updated: true, slot1Retained: true });
  } catch (error) {
    console.error(`Warm fork live gate did not pass at ${stage}:`, error);
    process.exitCode = 1;
  } finally {
    try {
      await Promise.all(connections.map(connection => connection.close()));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

function parseReply(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Do not include arbitrary model output in live diagnostics.
  }
  return undefined;
}
