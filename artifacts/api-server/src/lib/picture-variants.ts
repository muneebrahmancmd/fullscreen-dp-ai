// Picture attempt ladder for one linked session. Highest quality and exact ratio first.
//
// Stanza: iq to=@s.whatsapp.net (Baileys S_WHATSAPP_NET), one picture type=image node. Proven by a live
// accepted:true on the 405x720 rung (12:28 PKT), so the remaining question is only which picture size the
// phone shows best. The ladder therefore starts with the largest exact-ratio picture and steps down only
// on rejection.
//
// Order (for a 9:20 source; the same rungs apply to any band ratio with the exact canvas ratio):
//   E1 exact 1080 wide q92   (passthrough of the browser JPEG when it already has this size)
//   E2 exact 1080 wide q85
//   E3 810  E4 720  E5 540  E6 486  E7 405  E8 360  E9 288 wide, exact ratio, q92
//   F1 ratio 9:18 720 wide q92, F2 ratio 9:18 540 wide q92   (edge-extend, only if the source is not 9:18)
//   G1 ratio 9:16 405x720 q92                               (edge-extend, only if the source is not 9:16)
//   S1 square 1080x1080 q92                                 (edge-extend, LAST)
//
// Rules: no crop, no blur, no black or white bars. Exact ratio means no fill at all. The fill is edge-copy
// only, and only when the canvas ratio differs from the source ratio. Tall variants stay inside 9:16 … 9:20.

import sharp from "sharp";
import type { BinaryNode } from "@whiskeysockets/baileys";
import { RATIO_9_16, RATIO_9_20, type RatioPlan } from "./picture-ratio.js";

/** Ban-safe spacing between picture attempts in one session (15 s; 5 s would be 12/min, above the 4/min target). */
export const PICTURE_PACE_MS = 15_000;
/** Hard cap on attempts in one session. Enough for the full ladder above (13 rungs for a 9:20 source). */
export const MAX_PICTURE_ATTEMPTS = 13;
/** A single picture query may take at most this long before it counts as rejected. */
export const PICTURE_QUERY_TIMEOUT_MS = 20_000;

/** Same value as Baileys' S_WHATSAPP_NET (WABinary/jid-utils.js). The "@" is required (see picture iq test). */
export const S_WHATSAPP_NET = "@s.whatsapp.net";

export type VariantKind = "exact" | "fallback" | "square";

export interface PictureVariant {
  name: string;
  width: number;
  /** Canvas aspect (width / height). */
  targetRatio: number;
  /** JPEG quality for the encode (ignored when the passthrough applies). */
  quality: number;
  kind: VariantKind;
  /** E1 only: when the input JPEG already has this exact size, send its bytes unchanged (no re-encode). */
  passthroughIfSame: boolean;
}

export interface RenderedVariant {
  buf: Buffer;
  width: number;
  height: number;
  ratio: number;
  /** Numeric quality, or "as-received" for a passthrough. */
  quality: number | "as-received";
  fill: "none" | "extend-lr" | "extend-tb";
  passthrough: boolean;
}

const EXACT_WIDTHS: { width: number; quality: number }[] = [
  { width: 1080, quality: 92 },
  { width: 1080, quality: 85 },
  { width: 810, quality: 92 },
  { width: 720, quality: 92 },
  { width: 540, quality: 92 },
  { width: 486, quality: 92 },
  { width: 405, quality: 92 },
  { width: 360, quality: 92 },
  { width: 288, quality: 92 },
];

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

/** Ordered attempt list for one session, built from the source plan. */
export function variantSequence(plan: Pick<RatioPlan, "targetRatio">): PictureVariant[] {
  const T = plan.targetRatio;
  const list: PictureVariant[] = [];
  EXACT_WIDTHS.forEach((e, i) => {
    const h = Math.round(e.width / T);
    list.push({
      name: `E${i + 1} exact ${e.width}x${h} q${e.quality}`,
      width: e.width, targetRatio: T, quality: e.quality, kind: "exact", passthroughIfSame: i === 0,
    });
  });
  if (!near(T, 0.5)) {
    list.push({ name: "F1 ratio 9:18 720x1440 q92", width: 720, targetRatio: 0.5, quality: 92, kind: "fallback", passthroughIfSame: false });
    list.push({ name: "F2 ratio 9:18 540x1080 q92", width: 540, targetRatio: 0.5, quality: 92, kind: "fallback", passthroughIfSame: false });
  }
  if (!near(T, RATIO_9_16)) {
    list.push({ name: "G1 ratio 9:16 405x720 q92", width: 405, targetRatio: RATIO_9_16, quality: 92, kind: "fallback", passthroughIfSame: false });
  }
  list.push({ name: "S1 square-fallback 1080x1080 q92", width: 1080, targetRatio: 1, quality: 92, kind: "square", passthroughIfSame: false });
  return list.slice(0, MAX_PICTURE_ATTEMPTS);
}

export function variantDims(v: PictureVariant): { width: number; height: number } {
  return { width: v.width, height: Math.round(v.width / v.targetRatio) };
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

/**
 * Render one variant from the normalized input. Exact ratio: resize only, no fill. Ratio change: edge-copy
 * fill only. The image is never cropped or blurred, and the fill is never black or white.
 */
export async function renderVariant(input: Buffer, sourceRatio: number, v: PictureVariant): Promise<RenderedVariant> {
  const { width: cw, height: ch } = variantDims(v);

  if (v.passthroughIfSame) {
    const m = await sharp(input).metadata();
    if (m.format === "jpeg" && m.width === cw && m.height === ch && (!m.orientation || m.orientation === 1)) {
      return { buf: input, width: cw, height: ch, ratio: cw / ch, quality: "as-received", fill: "none", passthrough: true };
    }
  }

  const base = sharp(input).rotate();
  let working: Buffer;
  let fill: RenderedVariant["fill"] = "none";

  if (near(v.targetRatio, sourceRatio)) {
    working = await base.resize(cw, ch, { fit: "fill", kernel: "lanczos3" }).toBuffer();
  } else if (v.targetRatio > sourceRatio) {
    // Canvas is wider than the source: fit to height, extend left/right with edge pixels.
    fill = "extend-lr";
    const fitted = await base.resize({ height: ch, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dx = Math.max(0, cw - fitted.info.width);
    working = await sharp(fitted.data).extend({
      left: Math.floor(dx / 2), right: dx - Math.floor(dx / 2), top: 0, bottom: 0, extendWith: "copy",
    }).toBuffer();
  } else {
    // Canvas is taller than the source: fit to width, extend top/bottom with edge pixels.
    fill = "extend-tb";
    const fitted = await base.resize({ width: cw, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dy = Math.max(0, ch - fitted.info.height);
    working = await sharp(fitted.data).extend({
      top: Math.floor(dy / 2), bottom: dy - Math.floor(dy / 2), left: 0, right: 0, extendWith: "copy",
    }).toBuffer();
  }

  // One encode: exact size, sRGB, metadata stripped. 4:4:4 chroma at q90+ so colour edges stay sharp.
  const buf = await sharp(working).resize(cw, ch, { fit: "fill", kernel: "lanczos3" })
    .toColourspace("srgb")
    .jpeg({ quality: v.quality, progressive: false, chromaSubsampling: v.quality >= 90 ? "4:4:4" : "4:2:0" })
    .toBuffer();
  return { buf, width: cw, height: ch, ratio: cw / ch, quality: v.quality, fill, passthrough: false };
}

/** True when a band ratio is inside 9:16 … 9:20 (small tolerance for rounding). */
export function inBand(ratio: number): boolean {
  return ratio >= RATIO_9_20 - 0.005 && ratio <= RATIO_9_16 + 0.005;
}
