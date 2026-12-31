import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import { CatalogStore } from "../extension/catalog-store.ts";
import { projectCatalog, readPromptCapabilities } from "../extension/model-catalog.ts";
import {
  NON_AUDIO_PLACEHOLDER, NON_VIDEO_PLACEHOLDER, mediaPromptBlock, mediaSupport, modelInput,
} from "../extension/runtime/media.ts";
import { historyInputError, messageFingerprint } from "../extension/runtime/history-boundary.ts";
import { buildPromptParts, type TransferContext } from "../extension/runtime/prompt.ts";
import { planToolProjection } from "../extension/runtime/tools/bridge.ts";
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
  assert.deepEqual(gemini?.compat, { supportsVideoRead: true });
  assert.deepEqual(claude?.input, ["text", "image"]);
  assert.equal(claude?.compat, undefined);
  assert.deepEqual(gpt?.input, ["text", "image"]);
  assert.equal(gpt?.compat, undefined);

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

  const sourceVideo = {
    messages: [{
      role: "user",
      content: [{
        type: "video",
        videoId: "vid_r_abc",
        sourcePath: "local://attached-video-123.mp4",
        mimeType: "video/mp4",
        preview: { type: "image", data: "UE5H", mimeType: "image/png" },
        metadata: { durationSeconds: 4.8, width: 320, height: 240, hasAudio: true },
      }],
    }],
  } as unknown as Context;
  assert.equal(historyInputError(sourceVideo.messages), undefined);

  const emptyVideo = { messages: [{ role: "user", content: [{ type: "video", mimeType: "video/mp4" }] }] } as unknown as Context;
  assert.match(historyInputError(emptyVideo.messages)?.message ?? "", /Unsupported or invalid history/);
});

test("mediaPromptBlock resolves OMP 19.8.x sourcePath video blocks safely with preview fallback", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-media-src-"));
  try {
    const localDir = path.join(dir, "local");
    fs.mkdirSync(localDir, { recursive: true });
    const mp4Path = path.join(localDir, "clip.mp4");
    // Minimal valid ISO BMFF header ("ftypisom")
    const raw = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(12, 0x01)]);
    fs.writeFileSync(mp4Path, raw);
    // Real outside file for traversal and symlink escape checks.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-media-out-"));
    try {
      const outsidePath = path.join(outsideDir, "secret.mp4");
      fs.writeFileSync(outsidePath, raw);
      const escapeLink = path.join(localDir, "escape.mp4");
      fs.symlinkSync(outsidePath, escapeLink);

      const preview = { type: "image", data: "UE5H", mimeType: "image/png" };
      const gemini = mediaSupport("gemini-helium", { audio: true, embeddedContext: true });

      const fromLocal = mediaPromptBlock(
        { type: "video", sourcePath: "local://clip.mp4", mimeType: "video/mp4" },
        gemini,
        { artifactsDir: dir },
      );
      assert.deepEqual(fromLocal, {
        type: "resource",
        resource: { uri: "attachment:video.mp4", mimeType: "video/mp4", blob: raw.toString("base64") },
      });

      const fromAbsolute = mediaPromptBlock({ type: "video", sourcePath: mp4Path, mimeType: "video/mp4" }, gemini);
      assert.deepEqual(fromAbsolute, fromLocal);

      // Lexical traversal to an existing outside file must be rejected.
      const relEscape = path.relative(localDir, outsidePath).replaceAll(path.sep, "/");
      const traversal = mediaPromptBlock(
        { type: "video", sourcePath: `local://${relEscape}`, mimeType: "video/mp4", preview },
        gemini,
        { artifactsDir: dir },
      );
      assert.deepEqual(traversal, preview);

      // Symlink escaping artifactsDir/local must be rejected.
      const symlinkEscape = mediaPromptBlock(
        { type: "video", sourcePath: "local://escape.mp4", mimeType: "video/mp4", preview },
        gemini,
        { artifactsDir: dir },
      );
      assert.deepEqual(symlinkEscape, preview);

      // Non-video MIME, bad container magic, UNC, and file:// with hostname must be rejected.
      const secretTxt = path.join(localDir, "secret.txt");
      fs.writeFileSync(secretTxt, Buffer.from("top-secret-password"));
      assert.deepEqual(
        mediaPromptBlock({ type: "video", sourcePath: secretTxt, mimeType: "text/plain", preview }, gemini),
        preview,
      );
      assert.deepEqual(
        mediaPromptBlock({ type: "video", sourcePath: secretTxt, mimeType: "video/mp4", preview }, gemini),
        preview,
      );
      assert.deepEqual(
        mediaPromptBlock({ type: "video", sourcePath: "\\\\server\\share\\video.mp4", mimeType: "video/mp4", preview }, gemini),
        preview,
      );
      assert.deepEqual(
        mediaPromptBlock({ type: "video", sourcePath: "file://remote-host/share/video.mp4", mimeType: "video/mp4", preview }, gemini),
        preview,
      );
      assert.deepEqual(
        mediaPromptBlock({ type: "video", sourcePath: mp4Path, mimeType: "video/mp4", preview }, gemini, { maxEncodedBytes: 4 }),
        preview,
      );
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history boundary accepts optional preview fields and undefined metadata values", () => {
  const block = {
    type: "video",
    videoId: "vid_1",
    sourcePath: "local://clip.mp4",
    mimeType: "video/mp4",
    preview: { type: "image", data: "UE5H", mimeType: "image/png", detail: "low", url: "https://example.invalid/p.png" },
    metadata: { durationSeconds: 2.5, width: undefined },
  };
  assert.equal(historyInputError([{ role: "user", content: [block] } as unknown as Context["messages"][number]]), undefined);
});

test("prompt planning degrades older sourcePath videos to preview within transfer budget", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-budget-"));
  try {
    const ftyp = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(1024, 0x02)]);
    const oldVideo = path.join(dir, "old.mp4");
    const newVideo = path.join(dir, "new.mp4");
    fs.writeFileSync(oldVideo, ftyp);
    fs.writeFileSync(newVideo, ftyp);
    const gemini = mediaSupport("gemini-helium", { audio: true, embeddedContext: true });
    const oldPreview = { type: "image", data: "T0xE", mimeType: "image/png" };
    const newPreview = { type: "image", data: "TkVX", mimeType: "image/png" };
    const parts = buildPromptParts({
      messages: [
        { role: "user", content: [{ type: "video", sourcePath: oldVideo, mimeType: "video/mp4", preview: oldPreview }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "video", sourcePath: newVideo, mimeType: "video/mp4", preview: newPreview }] },
      ],
    }, true, 0, { media: gemini, policy: { maxTransferBytes: 68_000 } });
    // Budget allows at most one clip; newest keeps the resource blob and older degrades to preview.
    const blobs = parts.prompt.filter(b => b.type === "resource" && b.resource?.blob);
    assert.equal(blobs.length, 1);
    assert.ok(parts.prompt.some(b => b.type === "image" && b.data === "T0xE"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("planToolProjection omits video_read since providerMetadata media is unsupported", () => {
  const omissions = planToolProjection([
    { name: "read", description: "read files", parameters: { type: "object", properties: {} } },
    { name: "video_read", description: "slice video", parameters: { type: "object", properties: {} } },
  ]);
  assert.ok(omissions.some(o => o.name === "video_read"));
  assert.ok(!omissions.some(o => o.name === "read"));
});

test("CatalogStore treats fresh pre-media caches without promptCapabilities as stale", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cache-fresh-"));
  try {
    const cachePath = path.join(dir, "models-cache.json");
    const store = new CatalogStore(
      cachePath,
      {} as SessionCleanup,
      async () => {},
      () => [],
      async () => {},
      () => ({} as TierConnection),
    );
    const now = new Date().toISOString();
    fs.writeFileSync(cachePath, JSON.stringify({
      schemaVersion: 2,
      discoveredAt: now,
      models: [{ modelId: "gemini-helium", name: "Gemini Helium", selector: true }],
    }));
    assert.equal(store.cachedCatalogIsFresh(60_000), false);

    fs.writeFileSync(cachePath, JSON.stringify({
      schemaVersion: 2,
      discoveredAt: now,
      models: [{ modelId: "gemini-helium", name: "Gemini Helium", selector: true }],
      promptCapabilities: { audio: false, embeddedContext: false },
    }));
    assert.equal(store.cachedCatalogIsFresh(60_000), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

  // Unsupported model (e.g. after switching Gemini -> Claude) gets placeholders.
  const gated = toolResultEnvelope([{ callId: "c1", toolName: "read", result: resultA }], "continuation", { images: true, maxBytes: 96_000 });
  assert.ok(gated.some(b => b.type === "text" && b.text === NON_AUDIO_PLACEHOLDER));
  assert.ok(gated.some(b => b.type === "text" && b.text === NON_VIDEO_PLACEHOLDER));

  const envelope = toolResultEnvelope([{ callId: "c1", toolName: "read", result: resultA }], "continuation", {
    images: true, media: { audio: true, video: true }, maxBytes: 96_000,
  });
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

test("CatalogStore persists negative promptCapabilities when initialize omits them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-catalog-omit-"));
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
          return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
        },
        async authenticate() {},
        async newSession() {
          return { sessionId: "disc-omit", models: { availableModels: [{ modelId: "gemini-helium", name: "Gemini Helium" }] } };
        },
        getSessionState() { return {}; },
        async discardSession() {},
        async close() {},
      }) as unknown as TierConnection,
    );
    await store.refresh({ defaults: {}, models: {} });
    assert.equal(store.cachedCatalogIsFresh(60_000), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AntigravityAcpConnection.steer serializes parallel steers, merges usage, and rejects on timeout", async () => {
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
          if (msg.params?.prompt?.some(b => b.text === "start")) {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ack" } } } });
            continue;
          }
          if (msg.params?.prompt?.some(b => b.text === "hang")) {
            continue;
          }
          if (pending.length > 1) {
            send({ jsonrpc: "2.0", id: pending.shift(), result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
          }
          if (msg.params?.prompt?.some(b => b.text === "finish")) {
            const finalId = pending.shift();
            setImmediate(() => send({ jsonrpc: "2.0", id: finalId, result: { stopReason: "max_tokens", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } }));
          }
        }
      }
    });
  `;
  const started = Promise.withResolvers<void>();
  const conn = new AntigravityAcpConnection({
    cwd,
    command: process.execPath,
    args: ["-e", agentScript],
    initializeTimeoutMs: 5_000,
    operationTimeoutMs: 5_000,
    steerTimeoutMs: 250,
    handlers: {
      onUpdate() { started.resolve(); },
    },
  });
  try {
    await conn.initialize();
    await assert.rejects(() => conn.steer({ sessionId: "s1", prompt: [{ type: "text", text: "nope" }] }), /No ACP prompt is running/);

    const turn = conn.prompt({ sessionId: "s1", prompt: [{ type: "text", text: "start" }] });
    await started.promise;
    // Parallel steers serialize cleanly instead of dropping the second one.
    await Promise.all([
      conn.steer({ sessionId: "s1", prompt: [{ type: "text", text: "steer-1" }] }),
      conn.steer({ sessionId: "s1", prompt: [{ type: "text", text: "finish" }] }),
    ]);
    const result = await turn;
    assert.equal(result.stopReason, "max_tokens");
    assert.equal(result.usage?.inputTokens, 25);
    assert.equal(result.usage?.outputTokens, 7);
    assert.equal(result.usage?.totalTokens, 32);

    // Timeout rejects cleanly when the agent queues a steer without adopting it.
    const started2 = Promise.withResolvers<void>();
    const conn2 = new AntigravityAcpConnection({
      cwd,
      command: process.execPath,
      args: ["-e", agentScript],
      initializeTimeoutMs: 5_000,
      operationTimeoutMs: 5_000,
      steerTimeoutMs: 150,
      handlers: { onUpdate() { started2.resolve(); } },
    });
    try {
      await conn2.initialize();
      const turn2 = conn2.prompt({ sessionId: "s2", prompt: [{ type: "text", text: "start" }] });
      await started2.promise;
      await assert.rejects(() => conn2.steer({ sessionId: "s2", prompt: [{ type: "text", text: "hang" }] }), /steer was not accepted within 150ms/);
      void turn2.catch(() => undefined);
    } finally {
      await conn2.close();
    }
  } finally {
    await conn.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
