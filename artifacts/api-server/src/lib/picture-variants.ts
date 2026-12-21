// Picture attempt sequence for one linked session (live diagnosis: every ladder size was refused,
// 1080x2400 at 521 KB down to 405x900 at 72 KB, so size alone is not the cause).
//
// Baileys 7.2.4 `updateProfilePicture` sends exactly one node:
//   iq{to:s.whatsapp.net,type:set,xmlns:w:profile:picture} > picture{type:image} = JPEG q50
// Our first version also sent a second `picture{type:preview}` node and encoded at q95 4:2:0.
// The variants below test those differences one at a time, most likely first, and every
// attempt is logged. Ratio stays inside the band (9:16 … 9:20). No crop, no blur, no bars.
//
// Pacing: the caller waits PICTURE_PACE_MS between attempts (ban-safe: 15 s or slower).

import sharp from "sharp";
import { RatioPlan, RATIO_9_16, RATIO_9_20 } from "./picture-ratio.js";

/** Ban-safe spacing between picture attempts in one session. */
export const PICTURE_PACE_MS = 15_000;
/** Hard cap on attempts in one session. */
export const MAX_PICTURE_ATTEMPTS = 10;

export interface PictureVariant {
  name: string;
  /** Canvas width in pixels. */
  width: number;
  /** Canvas aspect (width / height). Must stay inside the 9:16 … 9:20 band. */
  targetRatio: number;
  /** JPEG quality. 50 matches Baileys' standard profile picture encoding. */
  quality: number;
  progressive: boolean;
  /** Send the 96×96 `picture type=preview` node next to the full image. */
  preview: boolean;
  /** Round width and height to multiples of 16. */
  multiple16: boolean;
  /** "keep" = the source's own band ratio; "fallback" = a band ratio other than the source's. */
  kind: "keep" | "fallback";
}

export interface RenderedVariant {
  buf: Buffer;
  width: number;
  height: number;
  ratio: number;
  quality: number;
  progressive: boolean;
  fill: "none" | "extend-lr" | "extend-tb";
}

const RATIO_9_18 = 9 / 18;

/** Ordered attempt list for one session. Most likely to succeed first. */
export function variantSequence(plan: RatioPlan): PictureVariant[] {
  const keep = plan.targetRatio;
  const v = (name: string, width: number, targetRatio: number, kind: PictureVariant["kind"], o: Partial<PictureVariant> = {}): PictureVariant => ({
    name, width, targetRatio, kind, quality: 50, progressive: false, preview: false, multiple16: false, ...o,
  });
  const list: PictureVariant[] = [
    v("A1 baileys-standard 1080 keep (one node, q50)", 1080, keep, "keep"),
    v("A2 baileys-standard 1080 keep + preview 96x96", 1080, keep, "keep", { preview: true }),
    v("A3 baileys-standard 720 keep", 720, keep, "keep"),
    v("A4 baileys-standard 540 keep", 540, keep, "keep"),
    v("A5 baileys-standard 405 keep", 405, keep, "keep"),
    v("B1 baseline q85 mult-of-16 720 keep + preview", 720, keep, "keep", { quality: 85, multiple16: true, preview: true }),
    v("C1 ratio fallback 9:18 720 (edge-copy LR/TB)", 720, RATIO_9_18, "fallback"),
    v("C2 ratio fallback 9:16 720 (edge-copy LR/TB)", 720, RATIO_9_16, "fallback"),
    v("C3 ratio fallback 9:18 540 (edge-copy LR/TB)", 540, RATIO_9_18, "fallback"),
    v("C4 ratio fallback 9:16 540 (edge-copy LR/TB)", 540, RATIO_9_16, "fallback"),
  ];
  // A fallback whose ratio equals the source's keep ratio adds nothing new.
  const seen = new Set<string>();
  const out: PictureVariant[] = [];
  for (const item of list) {
    const key = `${item.width}|${item.targetRatio.toFixed(4)}|${item.quality}|${item.progressive}|${item.preview}|${item.multiple16}`;
    if (item.kind === "fallback" && Math.abs(item.targetRatio - keep) < 1e-6) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= MAX_PICTURE_ATTEMPTS) break;
  }
  return out;
}

const round16 = (n: number) => Math.max(16, Math.round(n / 16) * 16);

export function variantDims(v: PictureVariant): { width: number; height: number } {
  let width = v.width;
  let height = Math.round(width / v.targetRatio);
  if (v.multiple16) { width = round16(width); height = round16(height); }
  return { width, height };
}

/** Render one variant. Edge-copy fill only; the image is never cropped or blurred. */
export async function renderVariant(input: Buffer, plan: RatioPlan, v: PictureVariant): Promise<RenderedVariant> {
  const { width: cw, height: ch } = variantDims(v);
  const src = plan.sourceRatio;
  const base = sharp(input).rotate();
  let working: Buffer;
  let fill: RenderedVariant["fill"] = "none";

  if (Math.abs(v.targetRatio - src) < 1e-6) {
    working = await base.resize(cw, ch, { fit: "fill", kernel: "lanczos3" }).toBuffer();
  } else if (v.targetRatio > src) {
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

  // Exact final size (rounding only), sRGB, metadata stripped (sharp default), JPEG with the variant's settings.
  const finished = await sharp(working).resize(cw, ch, { fit: "fill", kernel: "lanczos3" })
    .toColourspace("srgb")
    .jpeg({ quality: v.quality, progressive: v.progressive, chromaSubsampling: "4:2:0" })
    .toBuffer({ resolveWithObject: true });
  return {
    buf: finished.data,
    width: finished.info.width,
    height: finished.info.height,
    ratio: finished.info.width / finished.info.height,
    quality: v.quality,
    progressive: v.progressive,
    fill,
  };
}

/** Preview tile: 96×96 square, centre cover, JPEG. Only used by variants with preview: true. */
export async function makePreview96(input: Buffer): Promise<{ buf: Buffer; width: number; height: number }> {
  const out = await sharp(input).rotate().resize(96, 96, { fit: "cover", position: "centre" })
    .toColourspace("srgb").jpeg({ quality: 80, chromaSubsampling: "4:2:0" }).toBuffer({ resolveWithObject: true });
  return { buf: out.data, width: out.info.width, height: out.info.height };
}

/** True when a band ratio is inside 9:16 … 9:20 (tolerance for rounding in multiple-of-16 variants). */
export function inBand(ratio: number): boolean {
  return ratio >= RATIO_9_20 - 0.005 && ratio <= RATIO_9_16 + 0.005;
}
