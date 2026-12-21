// Upload normalizer (WebP support, defense in depth with the browser).
//
// Every upload is decoded by its bytes, never by its name or MIME type: a WebP named .jpg, or sent as
// application/octet-stream with no extension, works. The result is always a JPEG, sRGB, alpha flattened
// onto white, first frame only for animated WebP. GIF is not a picture input (GIF support was removed).

import sharp, { type Metadata } from "sharp";

export const ACCEPTED_FORMATS = ["jpeg", "png", "webp"] as const;
export const UNREADABLE_MESSAGE =
  "This file could not be read as a picture. Use a JPEG, PNG or WebP picture (GIF, HEIC, BMP and other formats are not supported).";

export interface NormalizedPicture {
  buf: Buffer;
  sourceFormat: string;
  sourceWidth: number;
  sourceHeight: number;
  sourceRatio: number;
  /** Frames in the source (1 for still images). Only the first frame is used. */
  pages: number;
  hadAlpha: boolean;
}

export class UnreadablePictureError extends Error {
  readonly code = "unreadable-picture";
  constructor(message: string) {
    super(message);
    this.name = "UnreadablePictureError";
  }
}

/** Decode the actual bytes and return a JPEG. Throws UnreadablePictureError for anything else. */
export async function normalizeToJpeg(input: Buffer): Promise<NormalizedPicture> {
  if (!input || input.length === 0) throw new UnreadablePictureError("the file is empty");
  // WebP declares its length in the RIFF header. A cut-off file is refused here, because some decoders
  // (including Chrome's) still produce a picture from it, filling the missing part.
  if (input.length >= 12 && input.toString("ascii", 0, 4) === "RIFF" && input.toString("ascii", 8, 12) === "WEBP") {
    const riffSize = input.readUInt32LE(4);
    if (input.length < riffSize + 8) {
      throw new UnreadablePictureError(`the WebP file is truncated (${input.length} of ${riffSize + 8} bytes)`);
    }
  }
  let meta: Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch (err) {
    throw new UnreadablePictureError(`not a recognised image (${String((err as Error)?.message ?? err).slice(0, 80)})`);
  }
  const format = meta.format ?? "unknown";
  if (!(ACCEPTED_FORMATS as readonly string[]).includes(format)) {
    throw new UnreadablePictureError(`format ${format} is not accepted`);
  }
  let w = meta.width ?? 0;
  let h = meta.height ?? 0;
  if (meta.orientation && meta.orientation >= 5) [w, h] = [h, w];
  if (!(w > 0 && h > 0)) throw new UnreadablePictureError("the picture has no size");

  let buf: Buffer;
  try {
    // pages: 1 = first frame only (animated WebP becomes a still).
    buf = await sharp(input, { pages: 1 })
      .rotate()
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .toColourspace("srgb")
      .jpeg({ quality: 95, chromaSubsampling: "4:2:0" })
      .toBuffer();
  } catch (err) {
    throw new UnreadablePictureError(`decode failed (${String((err as Error)?.message ?? err).slice(0, 80)})`);
  }
  return {
    buf,
    sourceFormat: format,
    sourceWidth: w,
    sourceHeight: h,
    sourceRatio: Number((w / h).toFixed(4)),
    pages: meta.pages ?? 1,
    hadAlpha: !!meta.hasAlpha,
  };
}
