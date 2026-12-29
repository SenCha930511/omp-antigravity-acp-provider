// Native audio and video for agy's Gemini models. agy 1.6+ advertises
// `promptCapabilities.audio` and `embeddedContext` and forwards ACP audio
// blocks and embedded video resource blobs (including their audio track) to
// Gemini. ACP has no first-class video block, so a clip travels as a `resource`
// blob. Non-Gemini partner models on agy (e.g. Claude) reject audio input, so
// only Gemini models advertise or send native audio/video.
import type { TransferBlock } from "./prompt.ts";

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

interface OmpMediaBlock {
  type: string;
  data?: string;
  mimeType?: string;
}

/** One OMP media block as an ACP-ready prompt block. */
export function mediaPromptBlock(block: OmpMediaBlock, media: MediaSupport): TransferBlock {
  if (block.type === "audio") {
    return media.audio && block.data && block.mimeType
      ? { type: "audio", data: block.data, mimeType: block.mimeType }
      : { type: "text", text: NON_AUDIO_PLACEHOLDER };
  }
  if (block.type === "video" && media.video && block.data && block.mimeType) {
    return {
      type: "resource",
      resource: { uri: `attachment:video.${videoExtension(block.mimeType)}`, mimeType: block.mimeType, blob: block.data },
    };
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
