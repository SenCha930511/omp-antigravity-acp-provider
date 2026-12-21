import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentNoticeFilter, classifyOutputLimitNotice, isRefused429 } from "../extension/agent-notices.ts";
import { TierConnection } from "../extension/tier-connection.ts";
import { AntigravityAcpConnection, type AntigravityConnectionHandlers } from "../extension/runtime/acp/connection.ts";

test("classifies the output-limit notice and its retry suffix", () => {
  const full = "Your previous response was cut off because it exceeded the output token limit Please continue from where you left off, keeping your response shorter";
  assert.equal(classifyOutputLimitNotice(`${full} Retries remaining: 2`), "drop");
  assert.equal(classifyOutputLimitNotice("Your previous response was cut off"), "hold");
  assert.equal(classifyOutputLimitNotice("Please continue from where you left off"), "hold");
  assert.equal(classifyOutputLimitNotice("Retries remaining: 3"), "drop");
  assert.equal(classifyOutputLimitNotice("Here is the answer."), "emit");
});

test("reports a dropped output-limit notice once", () => {
  const filter = new AgentNoticeFilter();
  filter.accept("s", "your previous response was cut off because it exceeded the output token limit");
  assert.equal(filter.consumeOutputLimitNotice("s"), true);
  assert.equal(filter.consumeOutputLimitNotice("s"), false);
  filter.accept("s", "⚠ API error (attempt 1): upstream");
  assert.equal(filter.consumeOutputLimitNotice("s"), false);
});

test("drops a retry notice and keeps ordinary text byte-for-byte", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "your previous response was cut off because it exceeded the output"), undefined);
  assert.equal(filter.accept("s", " token limit please continue from where you left off, keeping your response shorter"), undefined);
  assert.equal(filter.dropped, 1);
  assert.equal(filter.accept("s", "Hello "), "Hello ");
  assert.equal(filter.accept("s", "world."), "world.");
});

test("counts only dropped retry and interruption notices as activity", () => {
  const filter = new AgentNoticeFilter();
  const cases = [
    ["⚠ Agent execution terminated due to error.\n", 0],
    ["⚠ There was a network issue connecting to the server, please try again.\n", 0],
    ["⚠ Your AI credits balance is too low to continue.\n", 0],
    ["⚠ Model produced invalid output.\n", 0],
    ["⚠ RESOURCE_EXHAUSTED (code 429): Quota resource has been exhausted.\n", 0],
    ["⚠ RESOURCE_EXHAUSTED (code 8): Capacity limit reached.\n", 0],
    ["⚠ API error (attempt 1): code 429, resource has been exhausted.\n", 0],
    ["Your previous response was cut off because it exceeded the output token limit\n", 0],
    ["```text\n⚠ API error (attempt 1): upstream\n```\n", 0],
    ["Discussion: ⚠ API error (attempt 1): upstream\n", 0],
    ["⚠ API error (attempt ", 0],
    ["1): upstream\n⚠ The stream was interrupted. Please continue the task you were working on.\n", 2],
    ["Here is the answer.\n", 2],
  ] as const;
  for (const [chunk, retries] of cases) {
    filter.accept("s", chunk);
    assert.equal(filter.retryNotices, retries, chunk);
  }
});

test("holds a complete API notice until its line ends", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "⚠ API error (attempt 1): upstream"), undefined);
  assert.equal(filter.accept("s", " detail\n"), undefined);
  assert.equal(filter.dropped, 1);
  assert.equal(filter.captured("s").apiDetail, "⚠ API error (attempt 1): upstream detail");
});

test("counts a held interruption only once when the stream boundary settles it", () => {
  for (const settle of ["flush", "captureHeldNotice"] as const) {
    const filter = new AgentNoticeFilter();
    const interruption = "⚠ The stream was interrupted. Please continue the task you were working on.";
    assert.equal(filter.accept("s", interruption), undefined);
    assert.equal(filter.retryNotices, 0);
    filter[settle]("s");
    assert.equal(filter.retryNotices, 1);
    assert.equal(filter.flush("s"), undefined);
    assert.equal(filter.retryNotices, 1);
  }
});

test("holds a split notice until the next chunk settles it", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "your previous response was cut off because it exceeded the output"), undefined);
  assert.equal(filter.accept("s", " token limit please continue from where you left off, keeping your response shorter"), undefined);
  assert.equal(filter.dropped, 1);
});

test("flush releases a prefix that was model text and counts a complete held notice", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "your previous response was cut off"), undefined);
  assert.equal(filter.flush("s"), "your previous response was cut off");
  assert.equal(filter.dropped, 0);

  assert.equal(filter.accept("s", "your previous response was cut off because it exceeded the output token limit"), undefined);
  assert.equal(filter.flush("s"), undefined);
  assert.equal(filter.dropped, 1);
});

test("attributes flushed text to its own chunk, not another session or a discarded notice", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("a", "Your previous", "step-10"), undefined);
  assert.equal(filter.accept("b", "hello", "step-11"), "hello");
  assert.equal(filter.emittedMessageId("b"), "step-11");
  assert.equal(filter.flush("a"), "Your previous");
  assert.equal(filter.emittedMessageId("a"), "step-10");
  assert.equal(filter.accept("a", "\n⚠ API error (attempt 1): 503\n", "step-12"), "\n");
  assert.equal(filter.emittedMessageId("a"), undefined, "the retained newline is not model text from the warning");
});

test("preserves held provenance when a later chunk contributes only formatting", () => {
  const filter = new AgentNoticeFilter();
  filter.accept("a", "Your previous", "step-10");
  assert.equal(filter.accept("a", "\n⚠ API error (attempt 1): 503\n", "step-12"), "Your previous\n");
  assert.equal(filter.emittedMessageId("a"), "step-10");
});

test("uses the provenance of the last emitted model text, not still-held text", () => {
  const filter = new AgentNoticeFilter();
  filter.accept("a", "Your previous", "step-10");
  assert.equal(filter.accept("a", " model answered\nYour previous", "step-11"), "Your previous model answered");
  assert.equal(filter.emittedMessageId("a"), "step-11");
  assert.equal(filter.flush("a"), "\nYour previous");
  assert.equal(filter.emittedMessageId("a"), "step-11");
});

test("keeps hold state isolated per session", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("a", "your previous response was cut off"), undefined);
  assert.equal(filter.accept("b", "normal output"), "normal output");
  assert.equal(filter.flush("a"), "your previous response was cut off");
});

test("drops and captures each terminal notice line", () => {
  for (const line of [
    "⚠ Agent execution terminated due to error.",
    "⚠ There was a network issue connecting to the server, please try again.",
    "⚠ Your AI credits balance is too low to continue.",
  ]) {
    const filter = new AgentNoticeFilter();
    assert.equal(filter.accept("s", `answer\n${line}\nafter`), "answer\nafter");
    assert.equal(filter.dropped, 1);
    assert.equal(filter.terminalNotice("s"), line);
  }
});

test("captures a terminal banner that ends the stream without a newline", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "⚠ Agent execution terminated due to error."), undefined);
  assert.equal(filter.flush("s"), undefined);
  assert.equal(filter.dropped, 1);
  assert.equal(filter.terminalNotice("s"), "⚠ Agent execution terminated due to error.");
});

test("captures a held terminal banner without consuming another session's held prose", () => {
  const filter = new AgentNoticeFilter();
  const terminal = "⚠ Agent execution terminated due to error.";
  const prose = "\nYour previous response was cut off";
  assert.equal(filter.accept("terminal", `\n${terminal}`), undefined);
  assert.equal(filter.accept("prose", prose), undefined);
  filter.captureHeldNotice("terminal");
  filter.captureHeldNotice("prose");
  assert.equal(filter.consumeCaptured("terminal").terminal, terminal);
  assert.equal(filter.flush("prose"), prose);
  filter.captureHeldNotice("terminal");
  assert.equal(filter.consumeCaptured("terminal").terminal, undefined);
  assert.equal(filter.dropped, 1);
  assert.equal(filter.retryNotices, 0);
});

test("holds a split terminal banner until the chunk settles it", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "answer\n⚠ Your AI credits bal"), "answer");
  assert.equal(filter.accept("s", "ance is too low to continue.\nnext"), "\nnext");
  assert.equal(filter.dropped, 1);
  assert.equal(filter.terminalNotice("s"), "⚠ Your AI credits balance is too low to continue.");
});

test("drops and captures the RESOURCE_EXHAUSTED 429 banner", () => {
  const filter = new AgentNoticeFilter();
  const banner = "⚠ RESOURCE_EXHAUSTED (code 429): Quota resource has been exhausted.";
  assert.equal(filter.accept("s", `before\n${banner}\nafter`), "before\nafter");
  assert.equal(filter.dropped, 1);
  assert.equal(filter.terminalNotice("s"), undefined);
  const capture = filter.captured("s");
  assert.equal(capture.apiDetail, banner);
  assert.equal(capture.refusedDetail, banner);
  assert.equal(isRefused429(capture.refusedDetail), true);
});

test("holds a partial 429 banner and resolves it with the detail captured", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "\n⚠ RESOURCE_EXHAUS"), undefined);
  assert.equal(filter.accept("s", "TED (code 429): Quota resource has been exhausted.\nafter"), "\nafter");
  assert.equal(filter.dropped, 1);
  assert.equal(filter.captured("s").refusedDetail, "⚠ RESOURCE_EXHAUSTED (code 429): Quota resource has been exhausted.");
});

test("keeps an interruption a notice but captures invalid output as terminal", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "⚠ The stream was interrupted. Please continue the task you were working on.\n"), undefined);
  assert.equal(filter.terminalNotice("s"), undefined);
  // Invalid output means the turn produced nothing usable: a banner-only
  // end_turn must fail with evidence instead of looking like model silence.
  assert.equal(filter.accept("s", "⚠ Model produced invalid output.\n"), undefined);
  assert.equal(filter.dropped, 2);
  assert.equal(filter.terminalNotice("s"), "⚠ Model produced invalid output.");
  assert.equal(filter.captured("s").apiDetail, undefined);
  assert.equal(filter.consumeCaptured("s").terminal, "⚠ Model produced invalid output.");
});

test("holds a split invalid-output banner until the chunk settles it", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "⚠ Model produced inva"), undefined);
  assert.equal(filter.accept("s", "lid output.\n"), undefined);
  assert.equal(filter.dropped, 1);
  assert.equal(filter.terminalNotice("s"), "⚠ Model produced invalid output.");
});

test("passes notice-looking lines inside a code fence through untouched", () => {
  const filter = new AgentNoticeFilter();
  const fenced = "```ts\n⚠ Your AI credits balance is too low to continue.\n```";
  assert.equal(filter.accept("s", fenced), fenced);
  assert.equal(filter.dropped, 0);
  assert.equal(filter.terminalNotice("s"), undefined);
  assert.equal(filter.accept("s", "\n⚠ Your AI credits balance is too low to continue.\n"), "\n");
  assert.equal(filter.dropped, 1);
});

test("nested and mismatched fence-like lines stay inside the outer fence", () => {
  const filter = new AgentNoticeFilter();
  const nested = "````markdown\n```ts\n⚠ Your AI credits balance is too low to continue.\n```\n````\n";
  assert.equal(filter.accept("s", nested), nested);
  assert.equal(filter.dropped, 0);
  assert.equal(filter.terminalNotice("s"), undefined);

  const mismatched = "~~~text\n```\n⚠ Agent execution terminated due to error.\n```\n~~~\n";
  assert.equal(filter.accept("t", mismatched), mismatched);
  assert.equal(filter.dropped, 0);
  assert.equal(filter.terminalNotice("t"), undefined);
});

test("keeps fence and capture state isolated per session", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("a", "```\n"), "```\n");
  assert.equal(filter.accept("b", "⚠ Agent execution terminated due to error.\n"), undefined);
  assert.equal(filter.accept("a", "⚠ Agent execution terminated due to error.\n"), "⚠ Agent execution terminated due to error.\n");
  assert.equal(filter.terminalNotice("b"), "⚠ Agent execution terminated due to error.");
  assert.equal(filter.terminalNotice("a"), undefined);
  assert.equal(filter.accept("a", "```\n"), "```\n");
  assert.equal(filter.accept("a", "⚠ Model produced invalid output.\n"), undefined);
  assert.equal(filter.dropped, 2);
});

test("forget clears stream state but keeps the finished turn's captures", () => {
  const filter = new AgentNoticeFilter();
  filter.accept("s", "```\n");
  assert.equal(filter.accept("s", "⚠ Agent execution terminated due to error.\n"), "⚠ Agent execution terminated due to error.\n");
  filter.forget("s");
  assert.equal(filter.accept("s", "⚠ Agent execution terminated due to error.\n"), undefined);
  assert.equal(filter.terminalNotice("s"), "⚠ Agent execution terminated due to error.");
});

test("consumeCaptured returns and resets the captured record", () => {
  const filter = new AgentNoticeFilter();
  filter.accept("s", "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.\n");
  const first = filter.consumeCaptured("s");
  assert.equal(first.terminal, undefined);
  assert.equal(first.refusedDetail, "⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted.");
  assert.equal(filter.terminalNotice("s"), undefined);
  assert.deepEqual(filter.consumeCaptured("s"), { terminal: undefined, apiDetail: undefined, refusedDetail: undefined });
});

test("TierConnection delivers retry activity before remaining text, including after rebinding", async () => {
  const seen: string[][] = [];
  const handlers = (owner: string): AntigravityConnectionHandlers => ({
    onActivity: async sessionId => {
      await Promise.resolve();
      seen.push([owner, "activity", sessionId]);
    },
    onUpdate: ({ update }) => {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        seen.push([owner, "text", update.content.text]);
      }
    },
  });
  const connection = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    handlers: handlers("initial"),
  });
  // Inject notifications at the ACP client boundary without a live agent.
  const send = (sessionId: string, text: string) => connection["handlers"].onUpdate!({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  });
  try {
    await send("first", "⚠ API error (attempt 1): upstream");
    await send("first", "\n⚠ API error (attempt 2): 503\n");
    await send("first", "⚠ RESOURCE_EXHAUSTED (code 8): Capacity limit reached.\n");
    await send("first", "⚠ RESOURCE_EXHAUSTED (code 429): Quota resource has been exhausted.\n");
    connection.rebindHandlers(handlers("rebound"));
    await send("next", "⚠ API error (attempt 1): 503\n");
    await send("next", "⚠ The stream was interrupted. Please continue the task you were working on.");
    await connection["handlers"].onUpdate!({ sessionId: "next", update: { sessionUpdate: "plan", entries: [] } });
    await send("next", "answer");
    assert.deepEqual(seen, [
      // Both notices arrived in one chunk after the first was held to its
      // newline, so one activity signal covers them and no blank line leaks.
      ["initial", "activity", "first"],
      ["rebound", "activity", "next"],
      ["rebound", "activity", "next"],
      ["rebound", "text", "answer"],
    ]);
  } finally {
    await connection.close();
  }
});

test("TierConnection drops a stale capture before the next prompt", async () => {
  const connection: any = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: { onUpdate: async () => undefined },
  });
  const original = AntigravityAcpConnection.prototype.prompt;
  AntigravityAcpConnection.prototype.prompt = async () => ({ stopReason: "end_turn" });
  try {
    const banner = (sessionId: string, trailing = "\n") => ({
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `⚠ Agent execution terminated due to error.${trailing}` } },
    });
    await connection.handlers.onUpdate(banner("stale"));
    await connection.handlers.onUpdate(banner("kept", ""));
    await connection.prompt({ sessionId: "stale", prompt: [] });
    assert.equal(connection.consumeNoticeCapture("stale"), undefined,
      "a turn that threw before its capture was consumed must not leak it into the next turn");
    assert.equal(connection.consumeNoticeCapture("kept")?.terminal, "⚠ Agent execution terminated due to error.");
  } finally {
    AntigravityAcpConnection.prototype.prompt = original;
    await connection.close();
  }
});

test("TierConnection flushes a held prefix at the terminal boundary", async () => {
  const seen: any[] = [];
  const connection: any = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: { onUpdate: async (notification: any) => { seen.push(notification); } },
  });
  const original = AntigravityAcpConnection.prototype.prompt;
  let calls = 0;
  AntigravityAcpConnection.prototype.prompt = async function () {
    calls++;
    await this.handlers.onUpdate({
      sessionId: "session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: calls === 1 ? "your previous response was cut off" : "second" },
      },
    });
    return { stopReason: "end_turn" };
  };
  try {
    await connection.prompt({ sessionId: "session", prompt: [] });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].update.content.text, "your previous response was cut off");
    await connection.handlers.onUpdate({
      sessionId: "session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } },
    });
    assert.equal(seen.length, 1, "a late chunk from the closed turn must be ignored");
    await connection.prompt({ sessionId: "session", prompt: [] });
    assert.equal(seen.length, 2);
    assert.equal(seen[1].update.content.text, "second");
  } finally {
    AntigravityAcpConnection.prototype.prompt = original;
    await connection.close();
  }
});

test("TierConnection drops a complete notice at the terminal boundary", async () => {
  const seen: any[] = [];
  const connection: any = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 1000)"],
    handlers: { onUpdate: async (notification: any) => { seen.push(notification); } },
  });
  const original = AntigravityAcpConnection.prototype.prompt;
  AntigravityAcpConnection.prototype.prompt = async function () {
    await this.handlers.onUpdate({
      sessionId: "session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "your previous response was cut off because it exceeded the output token limit" },
      },
    });
    return { stopReason: "end_turn" };
  };
  try {
    await connection.prompt({ sessionId: "session", prompt: [] });
    assert.equal(seen.length, 0);
  } finally {
    AntigravityAcpConnection.prototype.prompt = original;
    await connection.close();
  }
});

test("TierConnection reports hidden tool attempts without changing tool update presentation", async () => {
  const seen: string[] = [];
  const connection = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    handlers: {
      onHiddenToolAttempt: sessionId => { seen.push(`hidden:${sessionId}`); },
      onUpdate: ({ update }) => {
        seen.push(update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? update.content.text : update.sessionUpdate);
      },
    },
  });
  const sessionId = "session";
  const onUpdate = connection["handlers"].onUpdate!;
  const toolCallUpdate = { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" } as const;
  try {
    await onUpdate({
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "your previous response was cut off" } },
    });
    await onUpdate({
      sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read", status: "pending" },
    });
    await onUpdate({ sessionId, update: toolCallUpdate });
    assert.deepEqual(seen, ["your previous response was cut off", "hidden:session", "hidden:session"]);

    connection.debugToolUpdates = true;
    await onUpdate({ sessionId, update: toolCallUpdate });
    assert.deepEqual(seen, ["your previous response was cut off", "hidden:session", "hidden:session", "tool_call_update"]);
  } finally {
    await connection.close();
  }
});

test("TierConnection reports identity-rejected permissions without forwarding them for review", async () => {
  const seen: string[] = [];
  const connection = new TierConnection({
    cwd: process.cwd(),
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    handlers: {
      onHiddenToolAttempt: sessionId => { seen.push(`hidden:${sessionId}`); },
      onPermission: async ({ sessionId }) => {
        seen.push(`review:${sessionId}`);
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
    },
  });
  try {
    const onPermission = connection["handlers"].onPermission!;
    const options = [
      { kind: "allow_once", optionId: "allow_once", name: "Allow once" },
      { kind: "reject_once", optionId: "reject_once", name: "Reject once" },
    ] satisfies Parameters<typeof onPermission>[0]["options"];
    const rejected = await onPermission({
      sessionId: "untrusted",
      toolCall: { toolCallId: "unannounced", _meta: { mcpServerName: "unverified" } },
      options,
    });
    const review = await onPermission({
      sessionId: "native",
      toolCall: { toolCallId: "native-read" },
      options,
    });
    assert.deepEqual(rejected.outcome, { outcome: "selected", optionId: "reject_once" });
    assert.deepEqual(review.outcome, { outcome: "selected", optionId: "allow_once" });
    assert.deepEqual(seen, ["hidden:untrusted", "review:native"]);
  } finally {
    await connection.close();
  }
});

test("drops and captures agy 1.5.27 specific terminal banners without leaking a leading newline", () => {
  const cases = [
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 83h59m20s.",
    "⚠ NOT_FOUND (code 404): Requested entity was not found.",
    "⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found",
    "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found",
    "⚠ Post \"https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo\": context deadline exceeded",
  ];
  for (const banner of cases) {
    const filter = new AgentNoticeFilter();
    assert.equal(filter.accept("s", `\n${banner}\n`), undefined, banner);
    assert.equal(filter.dropped, 1, banner);
    assert.equal(filter.retryNotices, 0, banner);
    assert.equal(filter.terminalNotice("s"), banner);
  }
});

test("holds split agy 1.5.27 banners and leaves ordinary warning prose untouched", () => {
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", "\n⚠ Individual "), undefined);
  assert.equal(filter.accept("s", "quota reached. Resets in 10m.\n"), undefined);
  assert.equal(filter.terminalNotice("s"), "⚠ Individual quota reached. Resets in 10m.");

  const split = new AgentNoticeFilter();
  assert.equal(split.accept("s", "\n⚠ NOT_FOUND (co"), undefined);
  assert.equal(split.accept("s", "de 404): Requested entity was not found.\n"), undefined);
  assert.equal(split.terminalNotice("s"), "⚠ NOT_FOUND (code 404): Requested entity was not found.");

  const prose = new AgentNoticeFilter();
  assert.equal(prose.accept("s", "⚠ Note: check permissions before running.\n"), "⚠ Note: check permissions before running.\n");
  assert.equal(prose.accept("s", "⚠️ watchdog alert\n"), "⚠️ watchdog alert\n");
  assert.equal(prose.dropped, 0);
  assert.equal(prose.terminalNotice("s"), undefined);
});

test("isRefused429 recognizes Individual quota reached on 429 RESOURCE_EXHAUSTED", () => {
  const banner = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 83h59m20s.";
  assert.equal(isRefused429(banner), true);
  const filter = new AgentNoticeFilter();
  assert.equal(filter.accept("s", `\n${banner}\n`), undefined);
  assert.equal(filter.captured("s").refusedDetail, banner);
  assert.equal(filter.retryNotices, 0);
});

test("consecutive turn-start banners stay silent without leaking blank lines", () => {
  const filter = new AgentNoticeFilter();
  const chunk = "\n⚠ API error (attempt 1): upstream reset\n\n⚠ Individual quota reached. Resets in 1h.\n";
  assert.equal(filter.accept("s", chunk), undefined);
  assert.equal(filter.dropped, 2);
  assert.equal(filter.terminalNotice("s"), "⚠ Individual quota reached. Resets in 1h.");
});
