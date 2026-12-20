import sharp from "sharp";
import fs from "fs";
import { createHash } from "node:crypto";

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
/** Three refused frames in a row end the session. */
export const LOOP_MAX_CONSECUTIVE_REFUSALS = 3;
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

// ── Pacing, frame distinctness and viewer hashes (round 4) ───────────────────

/**
 * Pacing, from the live logs (Railway 37cbc4c7, 2026-12-20): 5 changes accepted in ~13 s at 2.75 s
 * spacing, then rejected; the next change was accepted ~70 s after the first rejection, and a later
 * run was blocked for the rest of the session. So WhatsApp allows a short burst and then a slow trickle.
 * Design: base cadence 15 s (4 per minute). A rate limit holds the SAME frame for 60 s, then 120 s, then
 * 120 s (cap). No retries inside a penalty. Never more than 5 change attempts in any 60 s window.
 */
export const LOOP_INTERVAL_START_MS = 15_000;
export const LOOP_INTERVAL_MAX_MS = 120_000;
/** First penalty after a rate limit; doubles per consecutive limit, capped at LOOP_INTERVAL_MAX_MS. */
export const RATE_LIMIT_PAUSE_MS = 60_000;
/** Maximum change attempts allowed in any 60 s window (test invariant). */
export const MAX_ATTEMPTS_PER_60S = 5;
/** A live session lasts 600 s (10 min) by default and can never exceed 10 minutes. */
export const GIF_SESSION_MS = 600_000;
export const GIF_SESSION_MAX_MS = 600_000;
/** Phase A (before frame 1 is accepted): rate-limit waits, the same penalty table. */
export const RATE_LIMIT_BACKOFF_MS = RATE_LIMIT_PAUSE_MS;
/** Mean absolute grey difference (0–255, 32×32) below which two frames count as near-duplicates. */
export const DISTINCT_MIN_DIFF = 6;

/** Penalty after the k-th consecutive rate limit (k ≥ 1): 60 s, 120 s, 120 s (cap). Pure. */
export function rateLimitPenaltyMs(consecutive: number): number {
  if (consecutive <= 0) return 0;
  return Math.min(LOOP_INTERVAL_MAX_MS, RATE_LIMIT_PAUSE_MS * 2 ** (consecutive - 1));
}

/** Short hash for logs (first 8 hex chars of SHA-256). */
export function sha8(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 8);
}

/** Viewer-side check: the stored picture changed since the last check (null = first check). Pure. */
export function hashChanged(previous: string | null, next: string): boolean {
  return previous === null || previous !== next;
}

/** Mean absolute difference between two equal-size greyscale signatures (0–255). Pure. */
export function frameDistance(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 255;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / n;
}

/**
 * Greedy distinct selection in GIF order: keep a candidate only if it differs from EVERY frame already
 * kept by at least `minDiff`. Returns positions into `sigs`. Pure.
 */
export function selectDistinctIndices(sigs: Buffer[], max: number, minDiff: number = DISTINCT_MIN_DIFF): { picked: number[]; minPairDiff: number } {
  const picked: number[] = [];
  for (let i = 0; i < sigs.length && picked.length < max; i++) {
    if (picked.every((p) => frameDistance(sigs[p]!, sigs[i]!) >= minDiff)) picked.push(i);
  }
  let minPairDiff = picked.length > 1 ? Number.POSITIVE_INFINITY : 255;
  for (let a = 0; a < picked.length; a++) {
    for (let b = a + 1; b < picked.length; b++) {
      minPairDiff = Math.min(minPairDiff, frameDistance(sigs[picked[a]!]!, sigs[picked[b]!]!));
    }
  }
  return { picked, minPairDiff: Math.round(minPairDiff * 10) / 10 };
}

/** 32×32 greyscale raw signature of one GIF page. */
async function frameSignature(source: Buffer, page: number): Promise<Buffer> {
  return sharp(source, { page }).resize(32, 32, { fit: "fill" }).greyscale().raw().toBuffer();
}

/**
 * Plan the loop: candidates evenly spread over the GIF, distinct frames kept (near-duplicates skipped),
 * up to `maxFrames`, rendered at width×height JPEG. Returns hashes for logs.
 */
export async function planLoopFrames(
  source: Buffer,
  keep: number,
  maxFrames: number,
  width: number,
  height: number,
  minDiff: number = DISTINCT_MIN_DIFF,
): Promise<{ indices: number[]; frames: Buffer[]; frameHashes: string[]; minPairDiff: number; candidates: number }> {
  const candidates = sampledIndices(keep, Math.max(maxFrames * 4, 40));
  const sigs: Buffer[] = [];
  for (const page of candidates) sigs.push(await frameSignature(source, page));
  const { picked, minPairDiff } = selectDistinctIndices(sigs, maxFrames, minDiff);
  const indices = picked.map((i) => candidates[i]!);
  const frames = await extractSampledFrames(source, indices, width, height);
  return { indices, frames, frameHashes: frames.map(sha8), minPairDiff, candidates: candidates.length };
}
