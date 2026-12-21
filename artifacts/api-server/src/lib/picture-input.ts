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
  /** True when the input JPEG bytes were used unchanged (no re-encode). */
  passthrough: boolean;
  /** How transparency was flattened: "none" or the edge colour used. */
  flatten: string;
  sourceFormat: string;
  sourceWidth: number;
  sourceHeight: number;
  sourceRatio: number;
  /** Frames in the source (1 for still images). Only the first frame is used. */
  pages: number;
  hadAlpha: boolean;
}

/** Widest picture kept (same rule as the browser: width 1080, ratio exact). Wider sources are scaled once, q95. */
export const MAX_PICTURE_WIDTH = 1080;

/**
 * Average colour of the opaque border pixels. Used to flatten transparency onto the picture's own edge
 * colour, so a transparent PNG or WebP never gets a white or black frame. Falls back to white when the
 * border is fully transparent.
 */
export async function edgeColour(input: Buffer): Promise<{ r: number; g: number; b: number }> {
  const { data, info } = await sharp(input, { pages: 1 }).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  let r = 0, g = 0, b = 0, n = 0;
  const take = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    if (data[i + 3]! < 128) return;
    r += data[i]!; g += data[i + 1]!; b += data[i + 2]!; n++;
  };
  for (let x = 0; x < w; x++) { take(x, 0); take(x, h - 1); }
  for (let y = 0; y < h; y++) { take(0, y); take(w - 1, y); }
  if (n === 0) return { r: 255, g: 255, b: 255 };
  return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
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

  // Quality chain: a JPEG that is already sRGB, unrotated, opaque and at most 1080 px wide is passed through
  // byte-for-byte (no second encode). Everything else is encoded ONCE at q95, downscaled to 1080 max, with
  // alpha flattened onto the edge colour of the picture (never a white or black frame).
  const passthrough = format === "jpeg"
    && (!meta.orientation || meta.orientation === 1)
    && (meta.space === "srgb" || meta.space === "rgb")
    && meta.channels === 3
    && !meta.hasAlpha
    && w <= MAX_PICTURE_WIDTH;
  let buf: Buffer;
  let flatten = "none";
  try {
    if (passthrough) {
      // Decode check only: a cut-off JPEG must still be refused.
      await sharp(input).raw().toBuffer();
      buf = input;
    } else {
      let pipeline = sharp(input, { pages: 1 }).rotate();
      if (meta.hasAlpha) {
        const bg = await edgeColour(input);
        flatten = `edge rgb(${bg.r},${bg.g},${bg.b})`;
        pipeline = pipeline.flatten({ background: bg });
      }
      buf = await pipeline
        .resize({ width: MAX_PICTURE_WIDTH, withoutEnlargement: true, kernel: "lanczos3" })
        .toColourspace("srgb")
        .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
        .toBuffer();
    }
  } catch (err) {
    throw new UnreadablePictureError(`decode failed (${String((err as Error)?.message ?? err).slice(0, 80)})`);
  }
  return {
    buf,
    passthrough,
    flatten,
    sourceFormat: format,
    sourceWidth: w,
    sourceHeight: h,
    sourceRatio: Number((w / h).toFixed(4)),
    pages: meta.pages ?? 1,
    hadAlpha: !!meta.hasAlpha,
  };
}
