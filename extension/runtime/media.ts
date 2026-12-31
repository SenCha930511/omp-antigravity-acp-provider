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

// Outbound ACP frames cap at 32 MiB; base64 expands bytes by 4/3, so default
// raw clip reads stay well below that ceiling with room for JSON envelopes.
export const DEFAULT_MAX_VIDEO_FRAME_BYTES = 32 * 1024 * 1024;
export const VIDEO_FRAME_ENVELOPE_RESERVE_BYTES = 64 * 1024;
const MAX_VIDEO_SOURCE_BYTES = maxRawBytesForEncodedBudget(DEFAULT_MAX_VIDEO_FRAME_BYTES - VIDEO_FRAME_ENVELOPE_RESERVE_BYTES);
const MAGIC_HEADER_BYTES = 16;

export function maxRawBytesForEncodedBudget(maxEncodedBytes: number): number {
  return Math.max(0, Math.floor((maxEncodedBytes * 3) / 4));
}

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
  /** Maximum encoded base64 bytes allowed for this video block. */
  readonly maxEncodedBytes?: number;
}

function isVideoMimeType(mimeType: string): boolean {
  return /^video\/[a-z0-9.+-]+(?:\s*;.*)?$/iu.test(mimeType.trim());
}

function isUncPath(filePath: string): boolean {
  return filePath.startsWith("\\\\") || filePath.startsWith("//");
}

/** Check magic signatures for video containers OMP accepts (mp4/mov/m4v/mkv/webm/avi/wmv/flv/ogv). */
function hasVideoContainerMagic(header: Uint8Array): boolean {
  if (header.byteLength < 4) return false;
  // ISO BMFF (mp4, mov, m4v, 3gp): "ftyp" at byte 4
  if (header.byteLength >= 8 && header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) return true;
  // EBML (mkv, webm)
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return true;
  // RIFF AVI
  if (header.byteLength >= 12
    && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
    && header[8] === 0x41 && header[9] === 0x56 && header[10] === 0x49 && header[11] === 0x20) return true;
  // ASF / WMV
  if (header.byteLength >= 8
    && header[0] === 0x30 && header[1] === 0x26 && header[2] === 0xb2 && header[3] === 0x75
    && header[4] === 0x8e && header[5] === 0x66 && header[6] === 0xcf && header[7] === 0x11) return true;
  // FLV
  if (header[0] === 0x46 && header[1] === 0x4c && header[2] === 0x56) return true;
  // Ogg Video
  if (header[0] === 0x4f && header[1] === 0x67 && header[2] === 0x67 && header[3] === 0x53) return true;
  return false;
}

function resolveVideoSourcePath(sourcePath: string, artifactsDir?: string): string | undefined {
  if (isUncPath(sourcePath)) return undefined;
  if (sourcePath.startsWith("file://")) {
    try {
      const parsed = new URL(sourcePath);
      if (parsed.hostname) return undefined;
      const filePath = fileURLToPath(parsed);
      return isUncPath(filePath) ? undefined : filePath;
    } catch {
      return undefined;
    }
  }
  if (sourcePath.startsWith("local://")) {
    if (!artifactsDir) return undefined;
    const relative = sourcePath.slice("local://".length);
    if (!relative || relative.includes("?") || relative.includes("#") || path.isAbsolute(relative)) return undefined;
    // OMP maps local://<file> under <artifactsDir>/local/<file> (internal-urls/local-root.ts).
    const candidates = [path.resolve(artifactsDir, "local"), path.resolve(artifactsDir)];
    for (const root of candidates) {
      const lexical = path.resolve(root, relative);
      if (!lexical.startsWith(root + path.sep)) continue;
      try {
        const realRoot = fs.realpathSync(root);
        const realTarget = fs.realpathSync(lexical);
        if (realTarget.startsWith(realRoot + path.sep)) return realTarget;
      } catch {
        continue;
      }
    }
    return undefined;
  }
  return path.isAbsolute(sourcePath) ? sourcePath : undefined;
}

function readVideoBlob(block: OmpMediaBlock, options?: MediaPromptOptions): string | undefined {
  const maxEncoded = options?.maxEncodedBytes;
  if (typeof block.data === "string" && block.data.length > 0) {
    if (maxEncoded !== undefined && block.data.length > maxEncoded) return undefined;
    return block.data;
  }
  if (typeof block.sourcePath !== "string" || !block.sourcePath) return undefined;
  if (!block.mimeType || !isVideoMimeType(block.mimeType)) return undefined;
  const maxRaw = maxEncoded !== undefined
    ? Math.min(MAX_VIDEO_SOURCE_BYTES, maxRawBytesForEncodedBudget(maxEncoded))
    : MAX_VIDEO_SOURCE_BYTES;
  if (maxRaw <= 0) return undefined;
  const resolved = resolveVideoSourcePath(block.sourcePath, options?.artifactsDir);
  if (!resolved) return undefined;
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(resolved, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxRaw) return undefined;
    const headerLen = Math.min(MAGIC_HEADER_BYTES, stat.size);
    const header = Buffer.allocUnsafe(headerLen);
    let headerRead = 0;
    while (headerRead < headerLen) {
      const n = fs.readSync(fd, header, headerRead, headerLen - headerRead, null);
      if (n === 0) return undefined;
      headerRead += n;
    }
    if (!hasVideoContainerMagic(header)) return undefined;
    if (stat.size === headerRead) return header.toString("base64");
    const body = Buffer.allocUnsafe(stat.size);
    header.copy(body, 0, 0, headerRead);
    let offset = headerRead;
    while (offset < stat.size) {
      const n = fs.readSync(fd, body, offset, stat.size - offset, null);
      if (n === 0) break;
      offset += n;
    }
    return body.subarray(0, offset).toString("base64");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Best-effort close. */ }
    }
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
    const blob = readVideoBlob(block, options);
    if (blob) {
      return {
        type: "resource",
        resource: { uri: `attachment:video.${videoExtension(block.mimeType)}`, mimeType: block.mimeType, blob },
      };
    }
    // Keep the preview frame when a referenced source file is missing, rejected, or over budget.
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
