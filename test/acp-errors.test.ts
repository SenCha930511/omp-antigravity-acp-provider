import { test } from "node:test";
import assert from "node:assert/strict";
import { AcpFailure, classifyAcpFailure } from "../extension/acp-errors.ts";
import { AcpOperationTimeoutError, AntigravityAcpError, redactTail } from "../extension/runtime/acp/errors.ts";
import { cloakText, turnsAway } from "../extension/prompt-cloak.ts";
import { cleanOmpSystemInstructions } from "../extension/tool-routing.ts";
import { buildPromptParts, ColdRebuildSeedOverflowError } from "../extension/runtime/prompt.ts";
import type { ColdRebuildAttribution } from "../extension/runtime/rebuild-diagnostic.ts";
import { PiEventWriter } from "../extension/runtime/stream/pi-events.ts";
import { PiEventWriter as BundledPiEventWriter } from "../extension/runtime.mjs";
import { usageFromPrompt } from "../extension/usage.ts";
import { contextOverflow } from "../extension/usage-accounting.ts";

function classify(message: string): AcpFailure {
  const failure = classifyAcpFailure(new Error(message));
  assert.ok(failure instanceof AcpFailure, `expected a classified failure for ${message}`);
  return failure;
}

test("auth failures carry the terminal sign-in hint", () => {
  const failure = classify("Antigravity authentication required: token expired");
  assert.equal(failure.code, "auth");
  assert.match(failure.message, /run `agy` once in a terminal/);
});

test("quota exhaustion stays non-retryable while throttling stays retryable", () => {
  const quota = classify("You exceeded your monthly limit");
  assert.equal(quota.code, "quota");
  assert.match(quota.message, /quota exceeded/);

  const rate = classify("upstream is overloaded");
  assert.equal(rate.code, "rate_limit");
  assert.match(rate.message, /rate limit/);
});

test("context, timeout, server and transport failures remain distinguishable", () => {
  const context = classify("prompt is too long for this model");
  assert.equal(context.code, "context");
  assert.equal(context.requiresCompaction, true);
  const wrapped = classifyAcpFailure(new AntigravityAcpError("protocol", "prompt is too long for this model"));
  assert.equal(wrapped.code, "context");
  assert.equal((wrapped as AcpFailure).requiresCompaction, true);
  const overflow = classifyAcpFailure(new AntigravityAcpError("protocol",
    "The input token count exceeds the maximum number of tokens allowed (1048576)"));
  assert.equal(overflow.code, "context");
  assert.equal((overflow as AcpFailure).requiresCompaction, true);
  assert.equal(classify("request timed out after 5000ms").code, "timeout");
  assert.equal(classify("Antigravity ACP error 503: service unavailable").code, "server");
  assert.equal(classify("ACP session did not advertise any models for gemini-4-neon; service temporarily unavailable while loading model catalog").code, "server");
  assert.equal(classify("ACP no longer advertises model gemini-4-neon").code, "model");
  assert.equal(classify("socket hang up").code, "transport");
  assert.equal(classify("ACP session ownership was lost").code, "protocol");
});

test("contextOverflow matches only the whole plain-text overflow notice", () => {
  const notice = "The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1098935.";
  assert.equal(contextOverflow(notice), `Antigravity context overflow: ${notice}`);
  assert.equal(contextOverflow(`\n  ${notice}\n`), `Antigravity context overflow: ${notice}`, "surrounding whitespace is trimmed");
  assert.equal(contextOverflow(notice.replace(/\.$/u, "")), `Antigravity context overflow: ${notice.replace(/\.$/u, "")}`, "the trailing period is optional");
  assert.equal(contextOverflow(`Normal explanation follows\n${notice}`), undefined, "a prefixed quotation is an answer");
  assert.equal(contextOverflow(`${notice} Extra trailing text`), undefined, "a suffixed quotation is an answer");
});

test("vendor codes survive when the message is ambiguous", () => {
  assert.equal(classifyAcpFailure(new AntigravityAcpError("aborted", "cancelled")).code, "aborted");
  assert.equal(classifyAcpFailure(new AntigravityAcpError("spawn", "bridge failed to bind")).code, "transport");
  const quota = classifyAcpFailure(new AntigravityAcpError("quota", "Account depleted. Resets at 2026-11-12T01:02:00.000Z"));
  assert.equal(quota.code, "quota");
  assert.match(quota.message, /quota exceeded/);
  assert.match(quota.message, /Resets at 2026-11-12T01:02:00\.000Z/);
  assert.equal(classifyAcpFailure(new AntigravityAcpError("invalid_input", "bad request")).code, "protocol");
  assert.equal(classifyAcpFailure(new AntigravityAcpError("model", "model unavailable")).code, "model");
});

test("protocol errors are classified without relying on the message", () => {
  const failure = classifyAcpFailure(new AntigravityAcpError("protocol", "malformed frame"));
  assert.ok(failure instanceof AcpFailure);
  assert.equal(failure.code, "protocol");
  assert.match(failure.message, /protocol error/u);
});

test("unknown errors with a sensitive cause or stack are sanitized", () => {
  const cause = new Error("access_token=secret-token");
  const original = new Error("something unusual", { cause });
  const classified = classifyAcpFailure(original);
  assert.notEqual(classified, original);
  assert.equal(classified.message, "something unusual");
  const sanitized = classified.cause as Error;
  assert.ok(sanitized instanceof Error);
  assert.doesNotMatch(sanitized.message, /secret-token/u);
  assert.doesNotMatch(sanitized.stack ?? "", /secret-token/u);

  const empty = new Error("", { cause });
  const emptyClassified = classifyAcpFailure(empty);
  assert.notEqual(emptyClassified, empty);
  assert.doesNotMatch((emptyClassified.cause as Error).message, /secret-token/u);

  const stacked = new Error("something unusual");
  stacked.stack = "Error: something unusual\n    at access_token=secret-token";
  const stackClassified = classifyAcpFailure(stacked);
  assert.notEqual(stackClassified, stacked);
  assert.doesNotMatch(stackClassified.stack ?? "", /secret-token/u);
});

test("unknown failures are left untouched", () => {
  const original = new Error("something unusual");
  assert.equal(classifyAcpFailure(original), original);
});

test("classified failures do not retain the raw credential-bearing cause", () => {
  const failure = classifyAcpFailure(new AntigravityAcpError("auth", "login failed access_token=secret-token"));
  assert.match(failure.message, /access_token=\*\*\*/u);
  const cause = failure.cause as Error;
  assert.doesNotMatch(cause.message, /secret-token/u);
  assert.doesNotMatch(cause.stack ?? "", /secret-token/u);
});

test("redactTail keeps the newest output and still masks secrets", () => {
  const text = `BEGIN ${"old output ".repeat(600)}crash access_token=secret-value`;
  const tail = redactTail(text);
  assert.equal(tail.length <= 4_096, true);
  assert.match(tail, /crash access_token=<redacted>$/u);
  assert.doesNotMatch(tail, /BEGIN/u);
});

test("redactTail masks JSON Authorization headers, quoted Bearer values, and secondary cookies", () => {
  const jsonHeader = redactTail('{"Authorization":"Bearer my-secret-123456"}');
  assert.doesNotMatch(jsonHeader, /my-secret-123456/u);
  const escapedJson = redactTail('{\\"access_token\\":\\"esc-tok-123456\\",\\"client_secret\\":\\"GOCSPX-mySecretClientKey12345\\"}');
  assert.doesNotMatch(escapedJson, /esc-tok-123456|GOCSPX-mySecretClientKey12345/u);
  const standaloneSecret = redactTail("oauth secret GOCSPX-mySecretClientKey12345 leaked");
  assert.doesNotMatch(standaloneSecret, /GOCSPX-mySecretClientKey12345/u);
  const quotedBearer = redactTail('Authorization: "Bearer another-secret-654321"');
  assert.doesNotMatch(quotedBearer, /another-secret-654321/u);
  const cookies = redactTail("Cookie: session=abc123; csrf=xyz789\nnext line");
  assert.doesNotMatch(cookies, /abc123|xyz789/u);
  assert.match(cookies, /next line$/u);
  const digest = redactTail('Authorization: Digest username="u", response="secret"');
  assert.doesNotMatch(digest, /response="secret"/u);
  const tokenHeader = redactTail("Authorization: Token my_secret_token");
  assert.doesNotMatch(tokenHeader, /my_secret_token/u);
});

test("AcpOperationTimeoutError keeps timeout classification with rule-matching stderr", () => {
  const failure = classifyAcpFailure(new AcpOperationTimeoutError("initialize", 90_000,
    "Error 429, Message: exhausted, Status: RESOURCE_EXHAUSTED")) as AcpFailure;
  assert.equal(failure.code, "timeout");
  assert.match(failure.message, /timed out/u);
  const authTail = classifyAcpFailure(new AcpOperationTimeoutError("initialize", 90_000, "authentication required")) as AcpFailure;
  assert.equal(authTail.code, "timeout");
});

test("OAuth token refresh EOF is a transport failure with proxy guidance", () => {
  const failure = classify("oauth2.googleapis.com/token: EOF");
  assert.equal(failure.code, "transport");
  assert.match(failure.message, /HTTP_PROXY/);
});

test("wrapped protocol OAuth EOF is still a transport failure", () => {
  const failure = classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error: oauth2.googleapis.com/token: EOF"));
  assert.equal(failure.code, "transport");
  assert.match(failure.message, /HTTP_PROXY/);
});

test("a fingerprinted 429 is a prompt rejection, not a quota problem", () => {
  const failure = classifyAcpFailure(new Error("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted"),
    { promptFingerprinted: true });
  assert.ok(failure instanceof AcpFailure);
  assert.equal(failure.code, "prompt_rejected");
  assert.match(failure.message, /despite remaining quota/);
});

test("a 429 without the fingerprint hint stays a quota failure", () => {
  const failure = classify("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted");
  assert.equal(failure.code, "quota");
  assert.doesNotMatch(failure.message, /fingerprint/);
});

test("a wrapped quota-code failure with the fingerprint hint explains the refusal", () => {
  const failure = classifyAcpFailure(new AntigravityAcpError("quota", "resource exhausted"),
    { promptFingerprinted: true });
  assert.equal(failure.code, "prompt_rejected");
  assert.match(failure.message, /prompt fingerprint refused/);
});

test("explicit quota wording stays quota even when the prompt is fingerprinted", () => {
  const failure = classifyAcpFailure(new AntigravityAcpError("quota",
    "Antigravity quota exceeded for gemini-4-hydrogen. Resets at 2026-11-16T05:00:00Z"),
    { promptFingerprinted: true });
  assert.equal(failure.code, "quota");
  assert.doesNotMatch(failure.message, /fingerprint/);
});

test("raw quota-exceeded wording stays quota even when the prompt is fingerprinted", () => {
  const failure = classifyAcpFailure(new Error("Antigravity quota exceeded for gemini-4-hydrogen. Resets at 2026-11-16T05:00:00Z"),
    { promptFingerprinted: true });
  assert.equal(failure.code, "quota");
  assert.doesNotMatch(failure.message, /fingerprint/);
});

// The runtime decides the hint from the instructions the session actually
// carries: the append channel cleans them, and disabled mode cloaks the known
// phrases away. Mirror that decision here so the classification contract stays
// pinned to the sent text.
const FINGERPRINTED_INSTRUCTIONS = "# OMP session instructions\n\nReply with exactly: OK\n\nBe concise.";

test("a prefer-mode instruction fingerprint turns the 429 banner into a prompt rejection", () => {
  const hint = { promptFingerprinted: turnsAway(cleanOmpSystemInstructions(FINGERPRINTED_INSTRUCTIONS)) };
  assert.equal(hint.promptFingerprinted, true);
  const failure = classifyAcpFailure(new Error("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted"), hint);
  assert.ok(failure instanceof AcpFailure);
  assert.equal(failure.code, "prompt_rejected");
  assert.match(failure.message, /despite remaining quota/);
  assert.doesNotMatch(failure.message, /quota exceeded/);
});

test("classification is idempotent for an already classified failure", () => {
  const hint = { promptFingerprinted: true };
  const first = classifyAcpFailure(new Error("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted"), hint);
  assert.ok(first instanceof AcpFailure);
  assert.equal(first.code, "prompt_rejected");
  const second = classifyAcpFailure(first, hint);
  assert.equal(second, first);
  assert.equal((second as AcpFailure).code, "prompt_rejected");
});

test("disabled-mode cloaked instructions do not set the fingerprint hint", () => {
  const sent = cloakText(cleanOmpSystemInstructions(FINGERPRINTED_INSTRUCTIONS)).text;
  assert.equal(turnsAway(sent), false);
  const failure = classifyAcpFailure(new Error("⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted"),
    { promptFingerprinted: turnsAway(sent) });
  assert.ok(failure instanceof AcpFailure);
  assert.equal(failure.code, "quota");
  assert.match(failure.message, /quota exceeded/);
});

test("typed failures redact diagnostics on construction and keep their classification", () => {
  const original = new AcpFailure("protocol", "code 429 access_token=hidden-message", {
    cause: new Error("refresh_token=hidden-cause"),
    requiresCompaction: true,
  });
  assert.match(original.message, /code 429 access_token=\*\*\*/);
  assert.match(original.stack ?? "", /access_token=\*\*\*/);
  assert.match((original.cause as Error).message, /refresh_token=\*\*\*/);
  assert.match((original.cause as Error).stack ?? "", /refresh_token=\*\*\*/);
  assert.doesNotMatch(`${original.message}\n${original.stack}\n${(original.cause as Error).stack}`, /hidden-(?:message|cause)/);
  const classified = classifyAcpFailure(original, { promptFingerprinted: true });
  assert.equal(classified, original);
  assert.equal(original.code, "protocol", "the diagnostic's 429 must not turn this into a quota error");
  assert.equal(original.requiresCompaction, true);
});

for (const steps of [7, 64, 429, 500]) {
  test(`cold rebuild reports exactly ${steps} steps and valid recovery commands`, async () => {
    const writer = new PiEventWriter({ id: "fixture" });
    writer.fail(new ColdRebuildSeedOverflowError(steps, 6));
    const message = await writer.stream.result() as typeof writer.message;
    assert.equal(message.stopReason, "error");
    const guidance = steps <= 64
      ? `You can also raise the limit with /antigravity-acp context set default maxColdSeedSteps ${steps} (or set it for the current model). ` +
        `If OMP_ACP_MAX_COLD_SEED_STEPS is set, change it to ${steps} instead.`
      : "The highest configurable limit is 64 steps.";
    assert.equal(message.errorMessage,
      `Maximum context length exceeded: cold ACP session rebuild requires ${steps} hidden history seed steps (safe limit is 6). ` +
      `Shorten the conversation with /compact or /shake, or start a new conversation with /new. ${guidance} ` +
      "No history or current request was sent or silently truncated.");
    assert.equal(message.errorRequiresCompaction, true);
  });
}

test("cold prompt overflow explains the rebuild and why warm fork was unavailable", t => {
  const previous = process.env.OMP_ACP_MAX_COLD_SEED_STEPS;
  delete process.env.OMP_ACP_MAX_COLD_SEED_STEPS;
  t.after(() => {
    if (previous !== undefined) process.env.OMP_ACP_MAX_COLD_SEED_STEPS = previous;
  });
  // Each of these two 150 kB history records fits alone, but they cannot share a step.
  const history = { role: "user", content: "私".repeat(50_000) };
  const messages = [history, history, { role: "user", content: "private-current-request" }];
  assert.throws(() => buildPromptParts({ messages }, true, undefined, {
    policy: { maxColdSeedSteps: 0 },
    coldRebuild: { reason: "prefix-mismatch", forkFallback: "rpc-failed" },
  }), {
    code: "context",
    requiresCompaction: true,
    requiredSteps: 1,
    maxColdSeedSteps: 0,
    rebuildReason: "prefix-mismatch",
    forkFallback: "rpc-failed",
    message: /^Maximum context length exceeded: cold ACP session rebuild \(reason: prefix-mismatch; warm fork unavailable: rpc-failed\) requires 1 hidden history seed steps .*\/antigravity-acp context set default maxColdSeedSteps 1/,
  });
});

test("cold start overflow explains the missing session to OMP without a fork fallback", async () => {
  const writer = new PiEventWriter({ id: "fixture" });
  writer.fail(new ColdRebuildSeedOverflowError(7, 6, { reason: "no-saved-session" }));
  const message = await writer.stream.result() as typeof writer.message;
  assert.equal(message.errorRequiresCompaction, true);
  assert.match(message.errorMessage!,
    /^Maximum context length exceeded: cold ACP session rebuild \(reason: no-saved-session\) requires 7 hidden history seed steps/);
});

test("cold rebuild overflow validates attribution before exposing either field", () => {
  for (const reason of ["/private/history", "rewind", "constructor", { session: "private-session" }]) {
    const error = new ColdRebuildSeedOverflowError(7, 6, { reason, forkFallback: "unsupported" } as ColdRebuildAttribution);
    assert.equal(error.rebuildReason, undefined);
    assert.equal(error.forkFallback, undefined);
    assert.match(error.message, /^Maximum context length exceeded: cold ACP session rebuild requires /);
  }
  for (const forkFallback of ["private-session", "__proto__", { digest: "private-digest" }]) {
    const error = new ColdRebuildSeedOverflowError(7, 6, {
      reason: "prefix-mismatch", forkFallback,
    } as ColdRebuildAttribution);
    assert.equal(error.rebuildReason, "prefix-mismatch");
    assert.equal(error.forkFallback, undefined);
    assert.match(error.message, /^Maximum context length exceeded: cold ACP session rebuild \(reason: prefix-mismatch\) requires /);
  }
});

test("an aborted cold rebuild does not request compaction", async () => {
  const writer = new PiEventWriter({ id: "fixture" });
  writer.fail(new ColdRebuildSeedOverflowError(7, 6), true);
  const aborted = await writer.stream.result() as typeof writer.message;
  assert.equal(aborted.stopReason, "aborted");
  assert.equal(aborted.errorRequiresCompaction, undefined);
});

test("parked writer reports server occupancy without changing billing or mutating a completed turn", async () => {
  const writer = new PiEventWriter({ id: "fixture" });
  writer.message.usage = usageFromPrompt({
    stopReason: "end_turn", usage: { inputTokens: 72_000, cachedReadTokens: 65_000, outputTokens: 300 },
  });
  writer.noteServerContextTokens(55_000);
  writer.done("toolUse");
  writer.noteServerContextTokens(56_000);
  const message = await writer.stream.result() as typeof writer.message;
  assert.equal(message.stopReason, "toolUse");
  assert.equal(message.usage.contextTokens, 55_000);
  assert.equal(message.usage.contextTokensSource, "server");
  assert.equal(message.usage.cacheRead, 65_000);
  assert.equal(message.usage.totalTokens, 72_300);
});

test("agy 1.5.27 quota, credits, model, and 404 banners classify cleanly even when fingerprinted", () => {
  const individual = classifyAcpFailure(
    new Error("⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 83h59m20s."),
    { promptFingerprinted: true },
  );
  assert.ok(individual instanceof AcpFailure);
  assert.equal(individual.code, "quota");
  assert.match(individual.message, /quota exceeded/i);
  assert.doesNotMatch(individual.message, /fingerprint/i);

  const credits = classifyAcpFailure(new Error("⚠ Your AI credits balance is too low to continue."), { promptFingerprinted: true });
  assert.ok(credits instanceof AcpFailure);
  assert.equal(credits.code, "quota");

  const missingModel = classifyAcpFailure(new Error("⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found"));
  assert.ok(missingModel instanceof AcpFailure);
  assert.equal(missingModel.code, "model");

  const notFound = classifyAcpFailure(new Error("⚠ NOT_FOUND (code 404): Requested entity was not found."));
  assert.ok(notFound instanceof AcpFailure);
  assert.equal(notFound.code, "server");
  assert.match(notFound.message, /server error/i);
});

test("AcpFailure identity survives across the runtime.mjs bundle boundary", async () => {
  const writer = new BundledPiEventWriter({ id: "fixture" });
  writer.fail(new AcpFailure("protocol", "code 429 context detail", { requiresCompaction: true }));
  const message = await writer.stream.result() as { stopReason: string; errorMessage?: string; errorRequiresCompaction?: boolean };
  assert.equal(message.stopReason, "error");
  assert.equal(message.errorRequiresCompaction, true);
  assert.doesNotMatch(message.errorMessage ?? "", /quota exceeded/iu);
});

test("wrapped JSON-RPC protocol errors classify specific upstream failures while keeping ambiguous ones protocol", () => {
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error -32001: 503 service unavailable")) as AcpFailure).code, "server");
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error -32001: RESOURCE_EXHAUSTED (code 429)")) as AcpFailure).code, "quota");
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error -32001: RESOURCE_EXHAUSTED (code 429)"), { promptFingerprinted: true }) as AcpFailure).code, "prompt_rejected");
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error -32001: authentication required")) as AcpFailure).code, "auth");
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error -32001: unknown model key foo")) as AcpFailure).code, "model");
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "Antigravity ACP error -32001: request timed out")) as AcpFailure).code, "timeout");
  assert.equal((classifyAcpFailure(new AntigravityAcpError("protocol", "malformed frame")) as AcpFailure).code, "protocol");
});
