import sharp from "sharp";
import fs from "fs";

/**
 * GIF DP pipeline (used only when the user picks "GIF" mode; the picture pipeline is separate).
 *
 * Input : an animated GIF (2+ frames).
 * Output: a 9:16 animated GIF of 3–4 s (frames trimmed to GIF_MAX_MS, every frame letterboxed
 *         to fit 9:16 with black bars, no cropping), plus a 96×96 JPEG of the first frame
 *         that WhatsApp uses as the preview node.
 *
 * Size ladder: 360×640 → 270×480 → 240×426, first one under GIF_MAX_BYTES wins.
 * Uses sharp only (no ffmpeg / no new dependency).
 */

export const GIF_MIN_MS = 3000; // shorter than this: still processed, with a warning
export const GIF_MAX_MS = 4000; // frames beyond this are dropped
export const GIF_MAX_BYTES = 1_500_000; // conservative: WhatsApp's own DP size limit is not published
const MIN_FRAME_MS = 20; // GIF delays below this are treated as 100 ms (what browsers do)
const FALLBACK_FRAME_MS = 100;

export const GIF_LADDER: ReadonlyArray<{ width: number; height: number; colours: number }> = [
  { width: 360, height: 640, colours: 128 },
  { width: 270, height: 480, colours: 64 },
  { width: 240, height: 426, colours: 64 },
];

/** A message that is safe to show to the user as-is. */
export class GifDpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GifDpError";
  }
}

export interface GifDpResult {
  gif: Buffer;
  preview: Buffer;
  width: number;
  height: number;
  frames: number;
  durationMs: number;
  sourceFrames: number;
  sourceDurationMs: number;
  warnings: string[];
  /** Fallback routes need the original frames: raw source GIF, kept frame count, kept delays (ms). */
  source: Buffer;
  keep: number;
  keptDelays: number[];
}

/** Frame-cycling / static JPEG sizes (9:16), largest first. Same proven sizes as the picture route. */
export const FRAME_JPEG_LADDER: ReadonlyArray<{ width: number; height: number }> = [
  { width: 1080, height: 1920 },
  { width: 405, height: 720 },
];
/** Animated WebP sizes (9:16), largest first. */
export const WEBP_LADDER: ReadonlyArray<{ width: number; height: number }> = [
  { width: 540, height: 960 },
  { width: 360, height: 640 },
];
/** Frame-cycling: time between frame updates, taken from the GIF frame delay and clamped to this range. */

/** Letterboxed 9:16 frames as JPEG, in GIF order. One buffer per kept frame. */
export async function extractFrameJpegs(source: Buffer, keep: number, width: number, height: number): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for (let i = 0; i < keep; i++) {
    out.push(
      await sharp(source, { page: i })
        .resize(width, height, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 1 } })
        .jpeg({ quality: 95, chromaSubsampling: "4:2:0" })
        .toBuffer(),
    );
  }
  return out;
}

/** Animated WebP of the kept frames with the GIF's own timing (9:16 letterbox). */
export async function buildAnimatedWebp(source: Buffer, keep: number, delays: number[], width: number, height: number): Promise<Buffer> {
  return sharp(source, { animated: true, pages: keep })
    .resize(width, height, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 1 } })
    .webp({ delay: delays, loop: 0, quality: 90, effort: 4 })
    .toBuffer();
}

/** Animated route = a live frame loop. 405×720 is the size WhatsApp accepted (live). */
export const FRAME_CYCLE_SIZE: { width: number; height: number } = { width: 405, height: 720 };
/** Frames sampled evenly from the GIF for the loop. */
export const GIF_LOOP_FRAMES = 10;
/** Loop interval: start 2750 ms (2500–3000), +250 ms after each rate limit, capped at 4000 ms. */
export const LOOP_INTERVAL_START_MS = 2750;
export const LOOP_INTERVAL_MAX_MS = 4000;
export const LOOP_INTERVAL_STEP_MS = 250;
/** On rate-overlimit the loop pauses this long, then resumes on the same frame. */
export const RATE_LIMIT_PAUSE_MS = 20_000;
/** A live session lasts 150 s by default (at least 120 s), and can never exceed 10 minutes. */
export const GIF_SESSION_MS = 150_000;
export const GIF_SESSION_MAX_MS = 600_000;
/** Three refused frames in a row end the session. */
export const LOOP_MAX_CONSECUTIVE_REFUSALS = 3;
/** Wait once after a rate-overlimit before the first frame, when nothing has been accepted yet. */
export const RATE_LIMIT_BACKOFF_MS = 20_000;
/** Hard limits so the GIF flow can never hang. */
export const GIF_UPLOAD_TIMEOUT_MS = 15_000;
export const GIF_LADDER_BUDGET_MS = 90_000;

/** Evenly spread page indices across the kept frames (max `max`, first and last included). Pure. */
export function sampledIndices(keep: number, max: number = GIF_LOOP_FRAMES): number[] {
  if (keep <= 0) return [];
  if (keep <= max) return Array.from({ length: keep }, (_, i) => i);
  const out: number[] = [];
  for (let i = 0; i < max; i++) {
    const idx = Math.round((i * (keep - 1)) / (max - 1));
    if (out[out.length - 1] !== idx) out.push(idx);
  }
  return out;
}

/** Letterboxed 9:16 JPEGs for the given GIF page indices, in the order given. */
export async function extractSampledFrames(source: Buffer, indices: number[], width: number, height: number): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for (const page of indices) {
    out.push(
      await sharp(source, { page })
        .resize(width, height, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 1 } })
        .jpeg({ quality: 95, chromaSubsampling: "4:2:0" })
        .toBuffer(),
    );
  }
  return out;
}


/** GIF87a / GIF89a magic bytes. */
export function isGifBuffer(buf: Buffer): boolean {
  return buf.length >= 6 && buf.subarray(0, 3).toString("latin1") === "GIF" && (buf.subarray(3, 6).toString("latin1") === "87a" || buf.subarray(3, 6).toString("latin1") === "89a");
}

/** Clamp GIF frame delays (0–19 ms → 100 ms) so timing matches what browsers show. */
export function normaliseDelays(raw: number[] | undefined, frameCount: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < frameCount; i++) {
    const d = raw?.[i];
    out.push(typeof d === "number" && d >= MIN_FRAME_MS ? d : FALLBACK_FRAME_MS);
  }
  return out;
}

/** How many leading frames fit into maxMs, and the resulting duration. Pure, unit-tested. */
export function planFrames(delays: number[], maxMs: number = GIF_MAX_MS): { keep: number; totalMs: number } {
  let total = 0;
  let keep = 0;
  for (const d of delays) {
    if (total + d > maxMs) break;
    total += d;
    keep++;
  }
  // Always keep at least one frame so a single over-long frame still produces an output.
  if (keep === 0 && delays.length > 0) return { keep: 1, totalMs: delays[0]! };
  return { keep, totalMs: total };
}

export async function processGifDp(filePath: string): Promise<GifDpResult> {
  const input = await fs.promises.readFile(filePath);
  if (!isGifBuffer(input)) {
    throw new GifDpError("GIF mode needs an animated .gif file. This file is not a GIF — switch to Picture mode for photos.");
  }

  const meta = await sharp(input, { animated: true }).metadata();
  const sourceFrames = meta.pages ?? 1;
  if (sourceFrames < 2) {
    throw new GifDpError("This GIF has only one frame, so it cannot animate. Upload an animated GIF of 3–4 seconds, or use Picture mode.");
  }

  const delays = normaliseDelays(meta.delay, sourceFrames);
  const sourceDurationMs = delays.reduce((a, b) => a + b, 0);
  const { keep, totalMs } = planFrames(delays, GIF_MAX_MS);
  const warnings: string[] = [];
  if (sourceDurationMs < GIF_MIN_MS) {
    warnings.push(`GIF is only ${(sourceDurationMs / 1000).toFixed(1)} s; target is 3–4 s.`);
  }
  if (keep < sourceFrames) {
    warnings.push(`Trimmed from ${sourceFrames} frames (${(sourceDurationMs / 1000).toFixed(1)} s) to ${keep} frames (${(totalMs / 1000).toFixed(1)} s).`);
  }

  const keptDelays = delays.slice(0, keep);
  let chosen: { gif: Buffer; width: number; height: number } | null = null;
  let smallest = Number.POSITIVE_INFINITY;
  for (const step of GIF_LADDER) {
    const gif = await sharp(input, { animated: true, pages: keep })
      .resize(step.width, step.height, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 1 } })
      .gif({ delay: keptDelays, loop: 0, colours: step.colours, effort: 7 })
      .toBuffer();
    smallest = Math.min(smallest, gif.length);
    if (gif.length <= GIF_MAX_BYTES) {
      chosen = { gif, width: step.width, height: step.height };
      if (step !== GIF_LADDER[0]) warnings.push(`Reduced to ${step.width}×${step.height} to fit the size limit.`);
      break;
    }
  }
  if (!chosen) {
    throw new GifDpError(
      `This GIF is too large even at 240×426 (${Math.round(smallest / 1024)} KB, limit ${Math.round(GIF_MAX_BYTES / 1024)} KB). Use a shorter or simpler GIF.`,
    );
  }

  const preview = await sharp(input).resize(96, 96, { fit: "cover", position: "centre" }).jpeg({ quality: 80 }).toBuffer();

  return {
    gif: chosen.gif,
    preview,
    width: chosen.width,
    height: chosen.height,
    frames: keep,
    durationMs: totalMs,
    sourceFrames,
    sourceDurationMs,
    warnings,
    source: input,
    keep,
    keptDelays,
  };
}
