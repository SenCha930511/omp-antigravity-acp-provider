// Native audio and video for agy's Gemini models. agy 1.6+ advertises
// `promptCapabilities.audio` and `embeddedContext` and forwards ACP audio
// blocks and embedded video resource blobs (including their audio track) to
// Gemini. ACP has no first-class video block, so a clip travels as a `resource`
// blob. Non-Gemini partner models on agy (e.g. Claude) reject audio input, so
// only Gemini models advertise or send native audio/video.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TransferBlock } from "./prompt.ts";

const MAX_VIDEO_SOURCE_BYTES = 50 * 1024 * 1024;

export interface MediaSupport {
  readonly audio: boolean;
  readonly video: boolean;
}

export const NO_MEDIA: MediaSupport = { audio: false, video: false };

export const NON_AUDIO_PLACEHOLDER = "[audio omitted: model does not support audio]";
export const NON_VIDEO_PLACEHOLDER = "[video omitted: model does not support video]";

interface PromptMediaCapabilities {
  readonly audio?: boolean | null;
  readonly embeddedContext?: boolean | null;
}

export function isGeminiModel(id: string): boolean {
  return /^(?:models\/)?gemini-/iu.test(id);
}

/** What the runtime advertised, for one model. Video needs embedded resources. */
export function mediaSupport(modelId: string, capabilities: PromptMediaCapabilities | null | undefined): MediaSupport {
  if (!isGeminiModel(modelId) || capabilities?.audio !== true) return NO_MEDIA;
  return { audio: true, video: capabilities.embeddedContext === true };
}

/** OMP `input` for one model; offline catalogs pass no capabilities and stay text + image. */
export function modelInput(modelId: string, capabilities?: PromptMediaCapabilities | null): string[] {
  const media = mediaSupport(modelId, capabilities);
  return ["text", "image", ...(media.audio ? ["audio"] : []), ...(media.video ? ["video"] : [])];
}

/** OMP `audio` and `video` blocks; every other block passes through unchanged. */
export function isOmpMediaBlock(block: { type: string }): boolean {
  return block.type === "audio" || block.type === "video";
}

export interface OmpMediaBlock {
  type: string;
  data?: string;
  mimeType?: string;
  sourcePath?: string;
  videoId?: string;
  preview?: { type?: string; data?: string; mimeType?: string };
  metadata?: Record<string, unknown>;
}

export interface MediaPromptOptions {
  readonly artifactsDir?: string;
}

function resolveVideoSourcePath(sourcePath: string, artifactsDir?: string): string | undefined {
  if (sourcePath.startsWith("file://")) {
    try { return fileURLToPath(sourcePath); }
    catch { return undefined; }
  }
  if (sourcePath.startsWith("local://")) {
    if (!artifactsDir) return undefined;
    const relative = sourcePath.slice("local://".length);
    if (!relative || relative.includes("?") || relative.includes("#") || path.isAbsolute(relative)) return undefined;
    // OMP maps local://<file> under <artifactsDir>/local/<file> (internal-urls/local-root.ts).
    const candidates = [path.resolve(artifactsDir, "local"), path.resolve(artifactsDir)];
    for (const root of candidates) {
      const resolved = path.resolve(root, relative);
      if (resolved.startsWith(root + path.sep) && fs.existsSync(resolved)) return resolved;
    }
    return undefined;
  }
  return path.isAbsolute(sourcePath) ? sourcePath : undefined;
}

function readVideoBlob(block: OmpMediaBlock, artifactsDir?: string): string | undefined {
  if (typeof block.data === "string" && block.data.length > 0) return block.data;
  if (typeof block.sourcePath !== "string" || !block.sourcePath) return undefined;
  const resolved = resolveVideoSourcePath(block.sourcePath, artifactsDir);
  if (!resolved) return undefined;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_VIDEO_SOURCE_BYTES) return undefined;
    return fs.readFileSync(resolved).toString("base64");
  } catch {
    return undefined;
  }
}

/** One OMP media block as an ACP-ready prompt block. */
export function mediaPromptBlock(
  block: OmpMediaBlock,
  media: MediaSupport,
  options?: MediaPromptOptions,
): TransferBlock {
  if (block.type === "audio") {
    return media.audio && block.data && block.mimeType
      ? { type: "audio", data: block.data, mimeType: block.mimeType }
      : { type: "text", text: NON_AUDIO_PLACEHOLDER };
  }
  if (block.type === "video" && media.video && block.mimeType) {
    const blob = readVideoBlob(block, options?.artifactsDir);
    if (blob) {
      return {
        type: "resource",
        resource: { uri: `attachment:video.${videoExtension(block.mimeType)}`, mimeType: block.mimeType, blob },
      };
    }
    // Keep the preview frame when a referenced source file is missing or over budget.
    if (block.preview?.type === "image" && block.preview.data && block.preview.mimeType) {
      return { type: "image", data: block.preview.data, mimeType: block.preview.mimeType };
    }
  }
  return { type: "text", text: NON_VIDEO_PLACEHOLDER };
}

/** Historical attachment placeholders that pair with out-of-band media blocks. */
export function isMediaAttachmentBlock(block: { type: string; attachment?: unknown }): boolean {
  return (block.type === "image" || block.type === "audio" || block.type === "video") && typeof block.attachment === "number";
}

/** Base64 characters carried by a prompt block's media payload. */
export function mediaPayloadChars(block: TransferBlock): number {
  if (block.type === "image" || block.type === "audio") return block.data?.length ?? 0;
  if (block.type === "resource") return block.resource?.blob?.length ?? 0;
  return 0;
}

/** A display name for an embedded clip; agy reads the blob, never this URI. */
function videoExtension(mimeType: string): string {
  const subtype = mimeType.split(";", 1)[0]!.split("/")[1] ?? "";
  return subtype === "quicktime" ? "mov" : /^[a-z0-9]+$/u.test(subtype) ? subtype : "bin";
}
