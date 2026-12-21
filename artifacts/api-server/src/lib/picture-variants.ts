// Picture attempt ladder for one linked session. Every rung is EXACT 9:20, and the ladder starts at the highest size.
//
// Stanza: iq to=@s.whatsapp.net (Baileys S_WHATSAPP_NET), one picture type=image node. Proven by accepted:true.
//
// Ladder (highest first; a smaller rung is tried only after every larger rung was rejected):
//   1. 2160x4800 q100   2. 2160x4800 q95
//   3. 1440x3200 q100   4. 1440x3200 q95
//   5. 1080x2400 q100   6. 1080x2400 q95
//   7. 810x1800 q95  8. 720x1600 q95  9. 540x1200 q95  10. 486x1080 q95  11. 405x900 q95  12. 360x800 q95  13. 288x640 q95
//
// Rules:
// - Every canvas is exactly 9:20 (height = width / 0.45). No 9:16, 9:18 or square rung exists.
// - No crop, ever. The source is FIT inside the 9:20 canvas. Only the leftover area is filled, and only by
//   edge copy (never black, white or blur). A 9:20 source needs no fill at all.
// - Passthrough: the first rung sends the input JPEG bytes unchanged when they already are 2160x4800.
//   Every other rung is one encode from the normalized input. No rung re-encodes a previous rung's output.

import sharp from "sharp";
import type { BinaryNode } from "@whiskeysockets/baileys";

/** Ban-safe spacing between picture attempts in one session (15 s; 5 s would be 12/min, above the 4/min target). */
export const PICTURE_PACE_MS = 15_000;
/** The ladder below has 13 rungs. The cap equals the ladder length, so no rung is ever cut off. */
export const MAX_PICTURE_ATTEMPTS = 13;
/** A single picture query may take at most this long before it counts as rejected. */
export const PICTURE_QUERY_TIMEOUT_MS = 20_000;

/** Same value as Baileys' S_WHATSAPP_NET (WABinary/jid-utils.js). The "@" is required (see picture iq test). */
export const S_WHATSAPP_NET = "@s.whatsapp.net";

/** The one output ratio: 9:20 (width / height). */
export const EXACT_RATIO = 9 / 20;

export interface PictureVariant {
  name: string;
  /** Canvas width in pixels. The height is width / 0.45, which is always a whole number here. */
  width: number;
  /** Canvas height in pixels. */
  height: number;
  /** Canvas aspect (width / height). Always EXACT_RATIO. */
  targetRatio: number;
  /** JPEG quality for the encode. */
  quality: number;
  /** Rung 1 only: when the input JPEG is already exactly this size, send its bytes unchanged. */
  passthroughIfSame: boolean;
}

export interface RenderedVariant {
  buf: Buffer;
  width: number;
  height: number;
  /** width / height, always 0.45 for the 9:20 rungs. */
  ratio: number;
  /** The quality of the bytes sent. A passthrough reports the quality estimated from its JPEG tables. */
  quality: number;
  /** "requested" for an encode, "estimated" for a passthrough. */
  qualityNote: "requested" | "estimated";
  fill: "none" | "extend-lr" | "extend-tb";
  passthrough: boolean;
  /** True when the rung is larger than the source (the picture is scaled up; no detail is added). */
  upscaled: boolean;
}

/** The ladder, highest first. Every entry is exact 9:20. */
const LADDER: { width: number; quality: number }[] = [
  { width: 2160, quality: 100 },
  { width: 2160, quality: 95 },
  { width: 1440, quality: 100 },
  { width: 1440, quality: 95 },
  { width: 1080, quality: 100 },
  { width: 1080, quality: 95 },
  { width: 810, quality: 95 },
  { width: 720, quality: 95 },
  { width: 540, quality: 95 },
  { width: 486, quality: 95 },
  { width: 405, quality: 95 },
  { width: 360, quality: 95 },
  { width: 288, quality: 95 },
];

/** Ordered attempt list for one session. Same list for every source; only the fill differs by source ratio. */
export function variantSequence(): PictureVariant[] {
  return LADDER.map((e, i) => {
    const height = Math.round(e.width / EXACT_RATIO);
    return {
      name: `E${i + 1} exact ${e.width}x${height} 9:20 q${e.quality}`,
      width: e.width,
      height,
      targetRatio: EXACT_RATIO,
      quality: e.quality,
      passthroughIfSame: i === 0,
    };
  }).slice(0, MAX_PICTURE_ATTEMPTS);
}

export function variantDims(v: PictureVariant): { width: number; height: number } {
  return { width: v.width, height: v.height };
}

/**
 * The iq node for a picture upload. Same shape as Baileys' updateProfilePicture (self): to S_WHATSAPP_NET,
 * type set, xmlns w:profile:picture, one picture type=image node, no target attribute.
 */
export function pictureIq(image: Buffer): BinaryNode {
  return {
    tag: "iq",
    attrs: { to: S_WHATSAPP_NET, type: "set", xmlns: "w:profile:picture" },
    content: [{ tag: "picture", attrs: { type: "image" }, content: image }],
  };
}

// Standard IJG luminance quantization table (quality 50), natural order. Used only to ESTIMATE the quality
// of a JPEG we pass through unchanged, so the log can say which quality WhatsApp received.
const STD_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

/**
 * Estimate the JPEG quality from its first quantization table (IJG scaling). Returns null when no table is
 * found. The estimate is for the log only; it never changes the bytes.
 */
export function estimateJpegQuality(buf: Buffer): number | null {
  for (let i = 2; i < buf.length - 70; i++) {
    if (buf[i] !== 0xff || buf[i + 1] !== 0xdb) continue;
    const pq = buf[i + 4]! >> 4; // 0 = 8-bit entries, 1 = 16-bit
    const start = i + 5;
    let sumV = 0;
    let sumStd = 0;
    for (let k = 0; k < 64; k++) {
      const v = pq ? buf.readUInt16BE(start + 2 * k) : buf[start + k]!;
      sumV += v;
      sumStd += STD_LUMA[k]!;
    }
    const scale = (100 * sumV) / sumStd; // IJG scale factor S (percent of the quality-50 table)
    const q = scale <= 100 ? (200 - scale) / 2 : 5000 / scale;
    return Math.max(1, Math.min(100, Math.round(q)));
  }
  return null;
}

/**
 * Render one rung from the normalized input. The picture is FIT inside the exact 9:20 canvas (no crop); the
 * leftover area is edge copy only (no black or white bars). A 9:20 source needs no fill.
 */
export async function renderVariant(input: Buffer, sourceRatio: number, v: PictureVariant): Promise<RenderedVariant> {
  const { width: cw, height: ch } = variantDims(v);
  const srcMeta = await sharp(input).metadata();
  const srcW = srcMeta.width ?? 0;
  const upscaled = cw > srcW && (srcMeta.orientation ?? 1) < 5;

  if (v.passthroughIfSame && srcMeta.format === "jpeg" && srcMeta.width === cw && srcMeta.height === ch && (!srcMeta.orientation || srcMeta.orientation === 1)) {
    const est = estimateJpegQuality(input);
    return {
      buf: input, width: cw, height: ch, ratio: cw / ch, quality: est ?? v.quality, qualityNote: "estimated",
      fill: "none", passthrough: true, upscaled: false,
    };
  }

  const base = sharp(input).rotate();
  let working: Buffer;
  let fill: RenderedVariant["fill"] = "none";

  if (Math.abs(v.targetRatio - sourceRatio) < 1e-6) {
    working = await base.resize(cw, ch, { fit: "fill", kernel: "lanczos3" }).toBuffer();
  } else if (v.targetRatio > sourceRatio) {
    // Canvas is wider than the source: fit to height, extend left/right with edge pixels (no crop).
    fill = "extend-lr";
    const fitted = await base.resize({ height: ch, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dx = Math.max(0, cw - fitted.info.width);
    working = await sharp(fitted.data).extend({
      left: Math.floor(dx / 2), right: dx - Math.floor(dx / 2), top: 0, bottom: 0, extendWith: "copy",
    }).toBuffer();
  } else {
    // Canvas is taller than the source: fit to width, extend top/bottom with edge pixels (no crop).
    fill = "extend-tb";
    const fitted = await base.resize({ width: cw, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dy = Math.max(0, ch - fitted.info.height);
    working = await sharp(fitted.data).extend({
      top: Math.floor(dy / 2), bottom: dy - Math.floor(dy / 2), left: 0, right: 0, extendWith: "copy",
    }).toBuffer();
  }

  // One encode: exact canvas size, sRGB, metadata stripped. 4:4:4 chroma at q90+ keeps colour edges sharp.
  const buf = await sharp(working).resize(cw, ch, { fit: "fill", kernel: "lanczos3" })
    .toColourspace("srgb")
    .jpeg({ quality: v.quality, progressive: false, chromaSubsampling: v.quality >= 90 ? "4:4:4" : "4:2:0" })
    .toBuffer();
  return { buf, width: cw, height: ch, ratio: cw / ch, quality: v.quality, qualityNote: "requested", fill, passthrough: false, upscaled };
}
