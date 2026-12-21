// Profile picture ratio band (RATIO-7).
//
// ratio = width / height of the source image.
//   ratio >  9:16 (0.5625)           → target 9:16. Full image fitted to width, top/bottom
//                                       filled with the edge pixels (copy). No crop, no blur, no bars.
//   0.45 ≤ ratio ≤ 9:16 (0.5625)     → keep the exact source ratio (9:16, 9:18, 9:20 …). No padding.
//   ratio <  9:20 (0.45)             → target 9:20. Full image fitted to height, left/right filled
//                                       with the edge pixels (copy). No crop, no blur, no bars.
//
// Quality ladder: 1080 wide → 720 → 540 → 405. The next step is used only after WhatsApp rejects a step.

import sharp from "sharp";

export const RATIO_9_16 = 9 / 16; // 0.5625
export const RATIO_9_20 = 9 / 20; // 0.45
const EPS = 1e-9;

export const PICTURE_LADDER: readonly number[] = [1080, 720, 540, 405];

export type RatioMode = "extend-vertical" | "keep-exact" | "extend-horizontal";

export interface RatioPlan {
  mode: RatioMode;
  sourceW: number;
  sourceH: number;
  sourceRatio: number;
  /** The aspect the output canvas uses (width / height). */
  targetRatio: number;
}

/** Plan from pixel dimensions. Pure, no I/O. */
export function planRatio(width: number, height: number): RatioPlan {
  if (!(width > 0) || !(height > 0)) throw new Error("image has no size");
  const r = width / height;
  if (r > RATIO_9_16 + EPS) {
    return { mode: "extend-vertical", sourceW: width, sourceH: height, sourceRatio: r, targetRatio: RATIO_9_16 };
  }
  if (r >= RATIO_9_20 - EPS) {
    return { mode: "keep-exact", sourceW: width, sourceH: height, sourceRatio: r, targetRatio: r };
  }
  return { mode: "extend-horizontal", sourceW: width, sourceH: height, sourceRatio: r, targetRatio: RATIO_9_20 };
}

/** Read the source size after EXIF rotation, then plan. */
export async function planPicture(input: Buffer): Promise<RatioPlan> {
  const meta = await sharp(input).metadata();
  let w = meta.width ?? 0;
  let h = meta.height ?? 0;
  if (meta.orientation && meta.orientation >= 5) [w, h] = [h, w];
  return planRatio(w, h);
}

/** Output canvas for one ladder step (the step is the canvas width). */
export function canvasFor(plan: RatioPlan, width: number): { width: number; height: number } {
  const height = Math.round(width / plan.targetRatio);
  return { width, height };
}

export interface RenderedPicture {
  buf: Buffer;
  width: number;
  height: number;
  ratio: number;
}

/** Render one ladder step: no crop, no blur, edge-copy fill only where the ratio needs it. */
export async function renderPicture(input: Buffer, plan: RatioPlan, ladderWidth: number): Promise<RenderedPicture> {
  const { width: cw, height: ch } = canvasFor(plan, ladderWidth);
  const base = sharp(input).rotate();
  let working: Buffer;

  if (plan.mode === "keep-exact") {
    working = await base.resize(cw, ch, { fit: "fill", kernel: "lanczos3" }).toBuffer();
  } else if (plan.mode === "extend-vertical") {
    // Fit to width; the image is wider than the canvas ratio, so height is short → extend top/bottom.
    const fitted = await base.resize({ width: cw, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dy = Math.max(0, ch - fitted.info.height);
    working = await sharp(fitted.data).extend({
      top: Math.floor(dy / 2), bottom: dy - Math.floor(dy / 2), left: 0, right: 0, extendWith: "copy",
    }).toBuffer();
  } else {
    // Fit to height; the image is taller than the canvas ratio, so width is short → extend left/right.
    const fitted = await base.resize({ height: ch, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dx = Math.max(0, cw - fitted.info.width);
    working = await sharp(fitted.data).extend({
      left: Math.floor(dx / 2), right: dx - Math.floor(dx / 2), top: 0, bottom: 0, extendWith: "copy",
    }).toBuffer();
  }

  // Exact final size (rounding can leave a 1 px difference). Only a tiny resample, never a crop.
  const finished = await sharp(working).resize(cw, ch, { fit: "fill", kernel: "lanczos3" })
    .jpeg({ quality: 95, chromaSubsampling: "4:2:0" }).toBuffer({ resolveWithObject: true });
  return {
    buf: finished.data,
    width: finished.info.width,
    height: finished.info.height,
    ratio: finished.info.width / finished.info.height,
  };
}

/** Small preview tile used by WhatsApp next to the full picture (unchanged from before). */
export async function makePreview(input: Buffer): Promise<Buffer> {
  return sharp(input).rotate().resize(96, 96, { fit: "cover", position: "centre" })
    .jpeg({ quality: 80, chromaSubsampling: "4:2:0" }).toBuffer();
}
