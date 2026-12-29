import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import { CatalogStore } from "../extension/catalog-store.ts";
import { projectCatalog, readPromptCapabilities } from "../extension/model-catalog.ts";
import {
  NON_AUDIO_PLACEHOLDER, NON_VIDEO_PLACEHOLDER, mediaSupport, modelInput,
} from "../extension/runtime/media.ts";
import { historyInputError, messageFingerprint } from "../extension/runtime/history-boundary.ts";
import { buildPromptParts, type TransferContext } from "../extension/runtime/prompt.ts";
import { pendingDeliveryProofs, toolResultEnvelope } from "../extension/runtime/tools/delivery.ts";
import { AntigravityAcpConnection } from "../extension/runtime/acp/connection.ts";
import type { TierConnection } from "../extension/runtime.mjs";
import type { SessionCleanup } from "../extension/session-cleanup.ts";

test("catalog advertises audio and video only for Gemini when runtime supports them", () => {
  const caps = readPromptCapabilities({ audio: true, embeddedContext: true });
  assert.deepEqual(caps, { audio: true, embeddedContext: true });

  const [gemini, claude, gpt] = projectCatalog([
    { modelId: "gemini-helium", name: "Gemini Helium", selector: true },
    { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", selector: true },
    { modelId: "gpt-oss-120b", name: "GPT-OSS-120b", selector: true },
  ], caps);
  assert.deepEqual(gemini?.input, ["text", "image", "audio", "video"]);
  assert.deepEqual(claude?.input, ["text", "image"]);
  assert.deepEqual(gpt?.input, ["text", "image"]);

  // Offline catalogs pass no capabilities and stay text + image.
  assert.deepEqual(modelInput("gemini-helium"), ["text", "image"]);
  // Audio without embeddedContext cannot carry video resource blobs.
  assert.deepEqual(modelInput("gemini-helium", { audio: true, embeddedContext: false }), ["text", "image", "audio"]);
  assert.deepEqual(modelInput("models/gemini-4-neon", caps), ["text", "image", "audio", "video"]);
});

test("history boundary validates audio/video and ignores volatile mirrors in fingerprints", () => {
  const audioBase = { type: "audio", data: "AAAA", mimeType: "audio/wav", durationSec: 1.5 };
  const videoBase = {
    type: "video", data: "BBBB", mimeType: "video/mp4",
    durationSec: 2, width: 320, height: 240, fps: 2, hasAudio: true, startOffsetSec: 0, endOffsetSec: 2,
  };
  const ctx = {
    messages: [{ role: "user", content: [{ type: "text", text: "watch" }, audioBase, videoBase] }],
  } as unknown as Context;
  assert.equal(historyInputError(ctx.messages), undefined);

  const withMirrors = {
    role: "user",
    content: [
      { type: "text", text: "watch" },
      { ...audioBase, url: "https://example.invalid/a.wav", providerFile: { provider: "google", id: "files/1" } },
      { ...videoBase, url: "https://example.invalid/v.mp4", providerFile: { provider: "google", id: "files/2" } },
    ],
  } as unknown as Context["messages"][number];
  assert.equal(historyInputError([withMirrors]), undefined);
  assert.equal(messageFingerprint(withMirrors), messageFingerprint(ctx.messages[0]!));

  const badAudio = { messages: [{ role: "user", content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav", durationSec: Number.NaN }] }] } as unknown as Context;
  assert.match(historyInputError(badAudio.messages)?.message ?? "", /Unsupported or invalid history/);
  const badVideo = { messages: [{ role: "user", content: [{ type: "video", data: "BBBB" }] }] } as unknown as Context;
  assert.match(historyInputError(badVideo.messages)?.message ?? "", /Unsupported or invalid history/);
});

test("prompt planning sends native audio and embedded video blobs and rebinds historical attachments", () => {
  const geminiMedia = mediaSupport("gemini-helium", { audio: true, embeddedContext: true });
  const context: TransferContext = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "earlier" },
          { type: "audio", data: "QUJD", mimeType: "audio/wav" },
          { type: "video", data: "REVGRw==", mimeType: "video/quicktime" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "noted" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "now" },
          { type: "audio", data: "SElK", mimeType: "audio/mpeg" },
          { type: "video", data: "S0xN", mimeType: "video/mp4" },
        ],
      },
    ],
  };

  // Cold build includes historical audio + video as paired out-of-band blocks.
  const cold = buildPromptParts(context, true, 0, { media: geminiMedia, maxImageBytes: 0 });
  assert.ok(cold.prompt.some(b => b.type === "audio" && b.data === "QUJD" && b.mimeType === "audio/wav"));
  assert.ok(cold.prompt.some(b => b.type === "resource" && b.resource?.uri === "attachment:video.mov" && b.resource.blob === "REVGRw=="));
  assert.ok(cold.prompt.some(b => b.type === "audio" && b.data === "SElK" && b.mimeType === "audio/mpeg"));
  assert.ok(cold.prompt.some(b => b.type === "resource" && b.resource?.uri === "attachment:video.mp4" && b.resource.blob === "S0xN"));

  // Unsupported models get explicit placeholders instead of raw bytes.
  const unsupported = buildPromptParts(context, true, 0, { media: mediaSupport("claude-sonnet-5-5", { audio: true, embeddedContext: true }) });
  assert.ok(!unsupported.prompt.some(b => b.type === "audio" || (b.type === "resource" && b.resource?.blob)));
  assert.ok(unsupported.prompt.some(b => b.type === "text" && b.text === NON_AUDIO_PLACEHOLDER));
  assert.ok(unsupported.prompt.some(b => b.type === "text" && b.text === NON_VIDEO_PLACEHOLDER));
});

test("tool delivery fingerprints and forwards audio and embedded video resource blocks", () => {
  const resultA = {
    content: [
      { type: "text" as const, text: "media" },
      { type: "audio" as const, data: "AAAA", mimeType: "audio/wav" },
      { type: "resource" as const, resource: { uri: "attachment:video.mp4", mimeType: "video/mp4", blob: "BBBB" } },
    ],
  };
  const resultB = {
    content: [
      { type: "text" as const, text: "media" },
      { type: "audio" as const, data: "AAAA", mimeType: "audio/wav" },
      { type: "resource" as const, resource: { uri: "attachment:video.mp4", mimeType: "video/mp4", blob: "CCCC" } },
    ],
  };
  const proofA = pendingDeliveryProofs([{ callId: "c1", toolName: "read", result: resultA }])!;
  const proofB = pendingDeliveryProofs([{ callId: "c1", toolName: "read", result: resultB }])!;
  assert.notEqual(proofA[0]?.resultFingerprint, proofB[0]?.resultFingerprint);

  const envelope = toolResultEnvelope([{ callId: "c1", toolName: "read", result: resultA }], "continuation", { images: true, maxBytes: 96_000 });
  assert.ok(envelope.some(b => b.type === "audio" && b.data === "AAAA"));
  assert.ok(envelope.some(b => b.type === "resource" && b.resource?.blob === "BBBB" && b.resource.mimeType === "video/mp4"));
});

test("CatalogStore persists and reloads promptCapabilities", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-catalog-media-"));
  const cachePath = path.join(dir, "models-cache.json");
  try {
    const store = new CatalogStore(
      cachePath,
      {} as SessionCleanup,
      async () => {},
      () => [],
      async () => {},
      () => ({
        async initialize() {
          return {
            protocolVersion: 1,
            agentCapabilities: { promptCapabilities: { image: true, audio: true, embeddedContext: true } },
            authMethods: [],
          };
        },
        async authenticate() {},
        async newSession() {
          return {
            sessionId: "disc-media",
            models: { availableModels: [
              { modelId: "gemini-helium", name: "Gemini Helium" },
              { modelId: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
            ] },
          };
        },
        getSessionState() { return {}; },
        async discardSession() {},
        async close() {},
      }) as unknown as TierConnection,
    );
    const refreshed = await store.refresh({ defaults: {}, models: {} });
    assert.deepEqual(refreshed.find(m => m.id === "gemini-helium")?.input, ["text", "image", "audio", "video"]);
    assert.deepEqual(refreshed.find(m => m.id === "claude-sonnet-5-5")?.input, ["text", "image"]);

    // Fresh store instance reads promptCapabilities back from disk.
    const reloaded = new CatalogStore(cachePath, {} as SessionCleanup, async () => {}, () => []);
    const loaded = reloaded.loadInitialOrCached({ defaults: {}, models: {} });
    assert.deepEqual(loaded.find(m => m.id === "gemini-helium")?.input, ["text", "image", "audio", "video"]);
    assert.deepEqual(loaded.find(m => m.id === "claude-sonnet-5-5")?.input, ["text", "image"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AntigravityAcpConnection.steer adopts a mid-turn prompt and chains sequential steers", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-steer-"));
  const agentScript = `
    let buf = "";
    const pending = [];
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      for (;;) {
        const idx = buf.indexOf("\\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true, audio: true, embeddedContext: true } } } });
        } else if (msg.method === "session/prompt") {
          pending.push(msg.id);
          if (pending.length > 1) {
            send({ jsonrpc: "2.0", id: pending.shift(), result: { stopReason: "end_turn" } });
          }
          if (msg.params?.prompt?.some(b => b.text === "finish")) {
            const finalId = pending.shift();
            setImmediate(() => send({ jsonrpc: "2.0", id: finalId, result: { stopReason: "max_tokens" } }));
          }
        }
      }
    });
  `;
  const conn = new AntigravityAcpConnection({
    cwd,
    command: process.execPath,
    args: ["-e", agentScript],
    initializeTimeoutMs: 5_000,
    operationTimeoutMs: 5_000,
  });
  try {
    await conn.initialize();
    await assert.rejects(() => conn.steer({ sessionId: "s1", prompt: [{ type: "text", text: "nope" }] }), /No ACP prompt is running/);

    const turn = conn.prompt({ sessionId: "s1", prompt: [{ type: "text", text: "start" }] });
    await new Promise(r => setTimeout(r, 25));
    await conn.steer({ sessionId: "s1", prompt: [{ type: "text", text: "steer-1" }] });
    await conn.steer({ sessionId: "s1", prompt: [{ type: "text", text: "finish" }] });
    const result = await turn;
    assert.equal(result.stopReason, "max_tokens");
  } finally {
    await conn.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
