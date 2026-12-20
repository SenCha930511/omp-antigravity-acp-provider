import assert from "node:assert/strict";
import test from "node:test";

import { canonicalJson, readBundledRuntimeManifest } from "../extension/runtime/acp/runtime-manifest.ts";
import { ACP_STEP_TEXT_BYTES, buildPromptParts } from "../extension/runtime/prompt.ts";
import { AntigravityRuntime } from "../extension/runtime/runtime.ts";

test("canonicalJson uses locale-independent code-unit key ordering and verifies bundled manifest", () => {
  const sample = {
    "darwin-x86_64": 1,
    "darwin-aarch64": 2,
    args: [],
    archive: "fixture.zip",
  };
  assert.equal(
    canonicalJson(sample),
    '{"archive":"fixture.zip","args":[],"darwin-aarch64":2,"darwin-x86_64":1}',
  );
  const manifest = readBundledRuntimeManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.releases.length > 0);
});

test("buildPromptParts throws instead of looping when resource URI overhead exceeds available seed capacity", () => {
  const hugeUri = `file:///${"a".repeat(ACP_STEP_TEXT_BYTES)}`;
  assert.throws(
    () => buildPromptParts({
      messages: [
        {
          role: "user",
          content: [
            { type: "resource", resource: { uri: hugeUri, mimeType: "text/plain", text: "hello" } },
          ],
        },
      ],
    }, true, 0, { policy: { contextWindow: 1_000_000, maxTokens: 8192, inputTokenBudget: 900_000, maxTransferBytes: 2_000_000, maxImageBytes: 1_000_000 } }),
    /Maximum context length exceeded/u,
  );
});

test("requestPermission cancels when bridged MCP tools are already pending in the batch window", async () => {
  const runtime = Object.create(AntigravityRuntime.prototype) as unknown as {
    requestPermission: (binding: unknown, request: unknown) => Promise<{ outcome: { outcome: string } }>;
  };
  const binding = {
    route: { kind: "main", routingId: "main-session" },
    session: { sessionId: "acp-session-1" },
    writer: { finished: false, toolCall() { assert.fail("must not emit permission tool call while tools are pending"); } },
    permission: undefined,
    pendingTools: new Map([["tool-1", {}]]),
    abortRequested: false,
  };
  const response = await runtime.requestPermission(binding, {
    sessionId: "acp-session-1",
    options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
  });
  assert.deepEqual(response, { outcome: { outcome: "cancelled" } });
});
