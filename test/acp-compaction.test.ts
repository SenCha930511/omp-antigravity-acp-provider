import { test } from "node:test";
import assert from "node:assert/strict";
import type { PromptRequest, PromptResponse, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
  alignContextTokens,
  applyCompactionUpdate,
  formatCompactionNotice,
} from "../extension/acp-compaction.ts";
import { AntigravityAcpConnection, type AntigravityConnectionHandlers } from "../extension/runtime/acp/connection.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import { mockAcpPrompt } from "./fixtures/mock-acp-prompt.ts";

function bareConnection() {
  const connection: any = Object.create(TierConnection.prototype);
  connection.compactions = new Map();
  return connection;
}

test("ACP compaction chunks and upserts become one terminal notification", () => {
  const connection = bareConnection();
  connection.recordCompaction("session", {
    sessionUpdate: "compaction_summary_chunk",
    compactionId: "compact-1",
    content: { type: "text", text: "Earlier decisions: " },
  });
  connection.recordCompaction("session", {
    sessionUpdate: "compaction_summary_chunk",
    compactionId: "compact-1",
    content: { type: "text", text: "keep the API contract." },
  });
  let notices = connection.takeCompactionNotices();
  assert.deepEqual(notices, [], "in-progress compactions must not notify yet");

  connection.recordCompaction("session", {
    sessionUpdate: "compaction_update",
    compactionId: "compact-1",
    status: "completed",
  });
  notices = connection.takeCompactionNotices();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].status, "completed");
  assert.equal(notices[0].summary, "Earlier decisions: keep the API contract.");
  assert.deepEqual(connection.takeCompactionNotices(), [], "a completed compaction is notified once");
  assert.equal(connection.compactions.size, 0, "a claimed terminal record must be released");
});

test("compaction summaries are bounded", () => {
  const connection = bareConnection();
  connection.recordCompaction("session", {
    sessionUpdate: "compaction_summary_chunk",
    compactionId: "compact-long",
    content: { type: "text", text: "x".repeat(5000) },
  });
  const summary = connection.compactions.get("session")?.get("compact-long")?.summary;
  assert.equal(summary?.length, 4096);
});

test("compaction notices are claimed only by their owning ACP session", () => {
  const connection = bareConnection();
  for (const sessionId of ["session-a", "session-b"]) {
    connection.recordCompaction(sessionId, {
      sessionUpdate: "compaction_update",
      compactionId: `compact-${sessionId}`,
      status: "completed",
    });
  }
  const first = connection.takeCompactionNotices("session-a");
  assert.deepEqual(first.map((notice: { sessionId: string }) => notice.sessionId), ["session-a"]);
  const second = connection.takeCompactionNotices("session-b");
  assert.deepEqual(second.map((notice: { sessionId: string }) => notice.sessionId), ["session-b"]);
  assert.deepEqual(connection.takeCompactionNotices(), []);
});

test("compaction failures surface the error and clear on explicit null", () => {
  const failed = applyCompactionUpdate(undefined, "s", {
    compactionId: "c", status: "failed", error: "quota unavailable",
  });
  assert.equal(failed?.error, "quota unavailable");
  const cleared = applyCompactionUpdate(failed, "s", {
    compactionId: "c", status: "failed", error: null,
  });
  assert.equal(cleared?.error, undefined);
  assert.match(formatCompactionNotice({ sessionId: "s", compactionId: "c", status: "failed", summary: "", error: "quota unavailable" }), /quota unavailable/);
});

test("ACP context size is normalized to OMP's model context window", () => {
  assert.equal(alignContextTokens(75, 1_000, 1_000), 75);
  assert.equal(alignContextTokens(500, 1_000, 524_288), 262_144);
  assert.equal(alignContextTokens(500, 1_000, 262_144), 131_072);
  assert.equal(alignContextTokens(500, 0, 524_288), 500);
  assert.equal(alignContextTokens(-1, 1_000, 524_288), -1);
  assert.equal(alignContextTokens(500, 1_000, undefined), 500);
});

const contextRequest = { sessionId: "session", prompt: [] };

function tierWithUsageUpdates(prompt: (connection: TierConnection, request: PromptRequest) => Promise<PromptResponse>): TierConnection {
  const connection = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    ompAcpDirectory: "",
  });
  mockAcpPrompt(connection, request => prompt(connection, request));
  return connection;
}

async function reportUpdate(connection: TierConnection, sessionId: string, update: SessionNotification["update"]) {
  // Inject at the wire handler boundary; Tier still validates and accounts for the notification.
  const { handlers } = connection as unknown as { handlers: Required<Pick<AntigravityConnectionHandlers, "onUpdate">> };
  await handlers.onUpdate({ sessionId, update });
}

async function reportContext(connection: TierConnection, used: number, size: number, sessionId = contextRequest.sessionId) {
  await reportUpdate(connection, sessionId, { sessionUpdate: "usage_update", used, size });
}

test("two-argument Tier prompts report only context occupancy observed during that turn", async () => {
  let first = true;
  const connection = tierWithUsageUpdates(async tier => {
    if (first) {
      first = false;
      await reportContext(tier, 500, 1_000);
    } else {
      await reportContext(tier, 750, 1_000, "other-session");
    }
    return { stopReason: "end_turn" };
  });
  try {
    connection.setOmpContextWindow(contextRequest.sessionId, 524_288);
    const response = await connection.prompt(contextRequest, undefined);
    assert.equal(response._meta?.ompContextTokens, 262_144);
    assert.deepEqual(response._meta?.ompAcpContext, { used: 500, size: 1_000, ompContextWindow: 524_288 });

    const next = await connection.prompt(contextRequest, undefined);
    assert.equal(next._meta?.ompContextTokens, undefined, "the previous turn and another session cannot supply occupancy");
  } finally {
    await connection.close();
  }
});

for (const { newUsage, finalOccupancy } of [
  { newUsage: false, finalOccupancy: undefined },
  { newUsage: true, finalOccupancy: 600 },
]) {
  test(`Tier final occupancy ${newUsage ? "reports new usage" : "omits stale usage"} after a writer boundary advances`, async () => {
    let boundary = 0;
    let yieldOccupancy: number | undefined;
    const connection = tierWithUsageUpdates(async tier => {
      await reportContext(tier, 100, 200);
      yieldOccupancy = tier.getFreshContextTokens?.(contextRequest.sessionId, boundary);
      // OMP swaps writers and delivers the tool result without sending another ACP prompt.
      boundary = tier.getContextUsageRevision?.(contextRequest.sessionId) ?? 0;
      if (newUsage) await reportContext(tier, 150, 200);
      return { stopReason: "end_turn" };
    });
    try {
      connection.setOmpContextWindow(contextRequest.sessionId, 800);
      const response = await (connection.promptWithMinUsageRev?.(contextRequest, undefined, () => boundary)
        ?? connection.prompt(contextRequest, undefined));
      assert.equal(response._meta?.ompContextTokens, finalOccupancy);
      assert.equal(yieldOccupancy, 400, "the same usage was fresh at the earlier writer");
    } finally {
      await connection.close();
    }
  });
}

test("the supplemental /usage query cannot supply the completed turn's server occupancy", async () => {
  const previous = process.env.OMP_ACP_USAGE;
  process.env.OMP_ACP_USAGE = "auto";
  let queries = 0;
  const connection = tierWithUsageUpdates(async (tier, request) => {
    if (request.prompt.some(block => block.type === "text" && block.text === "/usage")) {
      queries++;
      await reportContext(tier, 500, 1_000);
    }
    return { stopReason: "end_turn" };
  });
  try {
    connection.configureUsage("auto");
    await reportUpdate(connection, contextRequest.sessionId, {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "usage", description: "Show usage" }],
    });
    const response = await connection.prompt(contextRequest, undefined);
    assert.equal(queries, 2, "the fixture must exercise both supplemental queries");
    assert.equal(response._meta?.ompContextTokens, undefined);
  } finally {
    if (previous === undefined) delete process.env.OMP_ACP_USAGE;
    else process.env.OMP_ACP_USAGE = previous;
    await connection.close();
  }
});

test("Tier drops adapter provenance keys from prompt response metadata without a fresh usage update", async () => {
  const connection = tierWithUsageUpdates(async () => ({
    stopReason: "end_turn", _meta: { ompContextTokens: 500, ompAcpContext: { used: 500, size: 1_000 }, other: "preserved" },
  }));
  try {
    const response = await connection.prompt(contextRequest, undefined);
    assert.deepEqual(response._meta, { other: "preserved" });
  } finally {
    await connection.close();
  }
});

for (const continuationTokens of [undefined, 800]) {
  test(`an automatic output continuation ${continuationTokens === undefined ? "cannot reuse first-prompt occupancy" : "publishes its own fresh occupancy"}`, async () => {
    let calls = 0;
    let parkedOccupancy: number | undefined;
    const connection = tierWithUsageUpdates(async tier => {
      if (++calls === 1) {
        await reportContext(tier, 100, 1_000);
        return { stopReason: "max_tokens", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
      }
      parkedOccupancy = tier.getFreshContextTokens(contextRequest.sessionId, 0);
      if (continuationTokens !== undefined) await reportContext(tier, continuationTokens, 1_000);
      return { stopReason: "end_turn", usage: { inputTokens: 18, outputTokens: 3, totalTokens: 21 } };
    });
    try {
      const response = await connection.prompt(contextRequest, undefined);
      assert.equal(calls, 2);
      assert.equal(parkedOccupancy, undefined, "a tool yield in the continuation would need a new usage update");
      assert.equal(response._meta?.ompContextTokens, continuationTokens);
      assert.equal(response.usage?.totalTokens, 33, "billing continues to aggregate both physical calls");
    } finally {
      await connection.close();
    }
  });
}

test("malformed usage updates cannot turn stale occupancy into fresh server usage", async () => {
  const connection = tierWithUsageUpdates(async tier => {
    await reportContext(tier, -1, 1_000);
    await reportContext(tier, 200, -1);
    await reportContext(tier, 200.5, 1_000);
    await reportContext(tier, 200, Number.MAX_SAFE_INTEGER + 1);
    await reportContext(tier, 200, 0);
    return { stopReason: "end_turn" };
  });
  try {
    await reportContext(connection, 100, 1_000);
    const start = connection.getContextUsageRevision?.(contextRequest.sessionId);
    const response = await connection.prompt(contextRequest, undefined);
    assert.equal(response._meta?.ompContextTokens, undefined);
    assert.equal(connection.getContextUsageRevision?.(contextRequest.sessionId), start);
  } finally {
    await connection.close();
  }
});

test("a valid usage update that aligns to zero does not establish server occupancy", async () => {
  const connection = tierWithUsageUpdates(async tier => {
    await reportContext(tier, 1, 1_000);
    return { stopReason: "end_turn" };
  });
  try {
    connection.setOmpContextWindow(contextRequest.sessionId, 100);
    const response = await connection.prompt(contextRequest, undefined);
    assert.equal(response._meta?.ompContextTokens, undefined);
    assert.equal(connection.getFreshContextTokens?.(contextRequest.sessionId, 0), undefined);
    assert.ok((connection.getContextUsageRevision?.(contextRequest.sessionId) ?? 0) > 0);
  } finally {
    await connection.close();
  }
});

test("TierConnection forwards normal ACP updates through the presentation filter", async () => {
  const seen: any[] = [];
  const connection: any = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: { onUpdate: async (notification: any) => { seen.push(notification); } },
  });
  try {
    await connection.handlers.onUpdate({
      sessionId: "session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].update.content.text, "hello");
  } finally {
    await connection.close();
  }
});

test("TierConnection aborts the upstream prompt immediately for explicit cancellation", async () => {
  const original = AntigravityAcpConnection.prototype.prompt;
  let upstreamSignal: AbortSignal | undefined;
  const started = Promise.withResolvers<void>();
  AntigravityAcpConnection.prototype.prompt = async (_request: any, signal?: AbortSignal) => {
    upstreamSignal = signal;
    started.resolve();
    return new Promise((_, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  };
  const connection: any = Object.assign(Object.create(TierConnection.prototype), {
    activePrompts: 0,
    usageMode: "off",
    usageQueryCount: 0,
    usageQueryMs: 0,
    steerMode: "queue",
    steerTimings: { idleMs: 60_000, maxMs: 300_000 },
    contextUsage: new Map(),
    ompContextWindows: new Map(),
    compactions: new Map(),
    usageStatus: new Map(),
    usageBaselines: new Map(),
    usageCommands: new Set(),
    usageCaptures: new Map(),
    firstOutput: new Map(),
    steerMuted: new Set(),
    steerActivity: new Map(),
  });
  try {
    const cancelled = new AbortController();
    const pending = connection.prompt({ sessionId: "session", prompt: [] }, cancelled.signal);
    await started.promise;
    cancelled.abort("user cancelled");
    await assert.rejects(pending);
    assert.equal(upstreamSignal?.aborted, true, "explicit cancellation must not wait for the grace");
    assert.equal(upstreamSignal?.reason, "user cancelled");
    assert.equal(connection.steerMuted.has("session"), true, "cancellation must freeze late ACP output");
  } finally {
    AntigravityAcpConnection.prototype.prompt = original;
  }
});
