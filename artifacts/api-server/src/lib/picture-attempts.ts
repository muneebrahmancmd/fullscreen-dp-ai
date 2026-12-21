// Runs the picture attempt ladder inside ONE linked session. Pure apart from the injected I/O, so the
// tests use fakes (see test/picture-attempts.test.ts).
//
// Rules:
// - Each attempt emits progress: percent moves 65 → 95 and the message names attempt x/N, the variant and
//   the outcome.
// - Between attempts the UI gets a countdown ("next picture attempt in N s"), one event per second.
// - Each send has a 20 s timeout; a timeout counts as a rejection.
// - Stops on success, on rate-overlimit (no retry inside the penalty), or when the connection has closed.
// - The step down happens only on rejection (the ladder order is the only policy).

import { PictureVariant, PICTURE_PACE_MS, PICTURE_QUERY_TIMEOUT_MS } from "./picture-variants.js";

export const PROGRESS_FROM = 65;
export const PROGRESS_TO = 95;

/** Percent after `index` attempts (0-based index of the attempt; done=true means that attempt has finished). */
export function attemptPercent(index: number, total: number, done: boolean): number {
  const f = done ? index + 1 : index;
  return PROGRESS_FROM + Math.round(((PROGRESS_TO - PROGRESS_FROM) * f) / Math.max(1, total));
}

export interface AttemptPayload {
  buf: Buffer;
  width: number;
  height: number;
  /** Quality of the bytes sent (requested, or estimated for a passthrough). */
  quality: number;
  qualityNote: "requested" | "estimated";
  fill: string;
  passthrough: boolean;
  upscaled: boolean;
}

export interface AttemptDeps {
  variants: PictureVariant[];
  render(v: PictureVariant): Promise<AttemptPayload>;
  /** Sends one picture. */
  send(v: PictureVariant, payload: AttemptPayload): Promise<void>;
  emit(event: string, payload: unknown): void;
  log(msg: string, extra?: Record<string, unknown>): void;
  sleep(ms: number): Promise<void>;
  isClosed(): boolean;
  paceMs?: number;
  timeoutMs?: number;
}

export interface AcceptedPicture {
  variant: string;
  width: number;
  height: number;
  ratio: number;
  quality: number;
  qualityNote: "requested" | "estimated";
  KB: number;
  fill: string;
  passthrough: boolean;
  upscaled: boolean;
  attempts: number;
}

export type AttemptOutcome =
  | ({ ok: true } & AcceptedPicture)
  | { ok: false; reason: string; attempts: number; stopped: "exhausted" | "rate-overlimit" | "closed" };

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`picture query timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
};

const sizeOf = (p: AttemptPayload) => ({
  output: `${p.width}x${p.height}`,
  ratio: Number((p.width / p.height).toFixed(4)),
  quality: p.quality,
  qualityNote: p.qualityNote,
  KB: Math.round(p.buf.length / 1024),
  fill: p.fill,
  passthrough: p.passthrough,
  upscaled: p.upscaled,
});

export async function runPictureAttempts(d: AttemptDeps): Promise<AttemptOutcome> {
  const pace = d.paceMs ?? PICTURE_PACE_MS;
  const timeoutMs = d.timeoutMs ?? PICTURE_QUERY_TIMEOUT_MS;
  const total = d.variants.length;
  let sent = 0;
  let lastDonePct = PROGRESS_FROM;
  let lastReason = "no picture size was accepted";

  for (let i = 0; i < total; i++) {
    const v = d.variants[i]!;
    const label = `${i + 1}/${total}`;
    if (d.isClosed()) {
      d.log("picture attempts stopped: connection closed", { attempt: i + 1, of: total });
      return { ok: false, reason: "connection closed", attempts: sent, stopped: "closed" };
    }
    if (sent > 0) {
      // Ban-safe pacing with a visible countdown (one event per second).
      const steps = Math.max(1, Math.ceil(pace / 1000));
      for (let s = steps; s > 0; s--) {
        d.emit("progress", { percent: lastDonePct, message: `Next picture attempt ${label} in ${s} s` });
        await d.sleep(1000);
      }
    }
    sent++;
    d.emit("progress", { percent: attemptPercent(i, total, false), message: `Picture attempt ${label}: ${v.name} — sending` });

    const meta = { attempt: i + 1, of: total, variant: v.name, width: v.width, height: v.height, targetQuality: v.quality, toJidType: "server" };
    let payload: AttemptPayload | null = null;
    try {
      payload = await d.render(v);
      await withTimeout(d.send(v, payload), timeoutMs);
      d.log("picture attempt", { ...meta, ...sizeOf(payload), accepted: true });
      d.emit("progress", { percent: attemptPercent(i, total, true), message: `Picture attempt ${label} accepted: ${v.name}` });
      return {
        ok: true,
        variant: v.name,
        width: payload.width,
        height: payload.height,
        ratio: Number((payload.width / payload.height).toFixed(4)),
        quality: payload.quality,
        qualityNote: payload.qualityNote,
        KB: Math.round(payload.buf.length / 1024),
        fill: payload.fill,
        passthrough: payload.passthrough,
        upscaled: payload.upscaled,
        attempts: sent,
      };
    } catch (err) {
      const reason = String(err instanceof Error ? err.message : err).slice(0, 160);
      d.log("picture attempt", { ...meta, ...(payload ? sizeOf(payload) : {}), accepted: false, reason });
      lastReason = reason;
      lastDonePct = attemptPercent(i, total, true);
      d.emit("progress", { percent: lastDonePct, message: `Picture attempt ${label} rejected (${reason})` });
      if (/rate-overlimit/i.test(reason)) {
        d.log("rate-overlimit: picture attempts stopped (no retry inside the penalty)", { attempt: i + 1 });
        return { ok: false, reason, attempts: sent, stopped: "rate-overlimit" };
      }
      if (/connection closed/i.test(reason)) {
        return { ok: false, reason, attempts: sent, stopped: "closed" };
      }
    }
  }
  return { ok: false, reason: lastReason, attempts: sent, stopped: "exhausted" };
}
