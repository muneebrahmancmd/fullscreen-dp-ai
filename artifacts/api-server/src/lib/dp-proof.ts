/**
 * Proof and experiment helpers for the GIF DP. Pure where possible; the sharp-based
 * builders are the only async parts. Nothing here talks to WhatsApp.
 *
 *  - Format parsers (GIF / WebP / PNG+APNG / JPEG, polyglot detection) for stored bytes.
 *  - Raw-format builders for the feature-flagged experiment (never on the default path).
 *  - The raw-experiment matrix state machine (one format per linked session, stop on streaks).
 *  - Burst pacing: 4 changes 2.75 s apart, then a 75 s hold. Within the observed budget.
 *  - The proof log that the user copies back.
 */
import zlib from "node:zlib";
import { createRequire } from "node:module";
import sharp from "sharp";
import { sha8, sampledIndices } from "./gif-dp.js";

// ── Pacing constants (burst mode) ───────────────────────────────────────────
/** Burst: this many changes in a row, spaced BURST_SPACING_MS apart. */
export const BURST_GROUP_SIZE = 4;
export const BURST_SPACING_MS = 2_750;
/** Mandatory hold after each burst group. Budget: 4 changes in 8.25 s, then 75 s. */
export const BURST_HOLD_MS = 75_000;
/** Burst mode stops the whole session after this many rate-overlimits. */
export const BURST_MAX_RATE_LIMITS = 2;
/** Ban-safe (default) mode: stop and unlink after this many rate-overlimits in one session. */
export const SAFE_MAX_RATE_LIMITS = 3;

/** Four frames spread across the loop so the story arc still reads (evenly sampled). */
export function burstFrameIndices(n: number): number[] {
  if (n <= BURST_GROUP_SIZE) return Array.from({ length: n }, (_, i) => i);
  return sampledIndices(n, BURST_GROUP_SIZE);
}

/**
 * Delay after an accepted change in burst mode. `groupCount` = changes accepted in the
 * current group (1..4). After the 4th change the hold is mandatory, then the group restarts.
 */
export function burstNextDelayMs(groupCount: number): number {
  return groupCount >= BURST_GROUP_SIZE ? BURST_HOLD_MS : BURST_SPACING_MS;
}

// ── Stored-format parsers ───────────────────────────────────────────────────

export type StoredFormat = "gif" | "webp" | "png" | "apng" | "jpeg" | "jpeg-gif-polyglot" | "unknown";
export interface StoredInfo {
  format: StoredFormat;
  animated: boolean;
  frames: number;
  magic: string;
}

/** Count GIF image descriptors by walking the blocks (not a byte search). */
export function gifFrameCount(b: Buffer): number {
  if (b.length < 13 || b.toString("latin1", 0, 3) !== "GIF") return 0;
  const flags = b[10]!;
  let p = 13 + (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  let frames = 0;
  const skipSubBlocks = () => {
    while (p < b.length) {
      const n = b[p]!;
      p += 1;
      if (n === 0) return;
      p += n;
    }
  };
  while (p < b.length) {
    const c = b[p]!;
    if (c === 0x3b) break; // trailer
    if (c === 0x21) {
      p += 2; // introducer + label
      skipSubBlocks();
    } else if (c === 0x2c) {
      frames++;
      if (p + 10 > b.length) break;
      const f = b[p + 9]!;
      p += 10 + (f & 0x80 ? 3 * (2 << (f & 7)) : 0) + 1; // descriptor, local table, LZW min code
      skipSubBlocks();
    } else {
      break; // corrupt: stop counting
    }
  }
  return frames;
}

export function webpInfo(b: Buffer): { animated: boolean; frames: number } | null {
  if (b.length < 16 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") return null;
  let p = 12;
  let animated = false;
  let frames = 0;
  while (p + 8 <= b.length) {
    const fourcc = b.toString("latin1", p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (fourcc === "VP8X" && p + 9 <= b.length) animated = (b[p + 8]! & 0x02) !== 0;
    if (fourcc === "ANMF") frames++;
    p += 8 + size + (size % 2);
  }
  return { animated: animated || frames > 0, frames: frames || 1 };
}

export function pngInfo(b: Buffer): { apng: boolean; frames: number } | null {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (b.length < 8 || !b.subarray(0, 8).equals(sig)) return null;
  let p = 8;
  let frames = 1;
  let apng = false;
  while (p + 8 <= b.length) {
    const len = b.readUInt32BE(p);
    const type = b.toString("latin1", p + 4, p + 8);
    if (type === "acTL" && p + 16 <= b.length) {
      apng = true;
      frames = b.readUInt32BE(p + 8);
    }
    p += 12 + len;
  }
  return { apng, frames };
}

/** Identify what WhatsApp stored (or what we are about to send). Never throws. */
export function identifyImage(b: Buffer): StoredInfo {
  const magic = b.subarray(0, 8).toString("hex");
  if (b.length >= 6 && (b.toString("latin1", 0, 6) === "GIF89a" || b.toString("latin1", 0, 6) === "GIF87a")) {
    const frames = gifFrameCount(b);
    return { format: "gif", animated: frames > 1, frames, magic };
  }
  const w = webpInfo(b);
  if (w) return { format: "webp", animated: w.animated, frames: w.frames, magic };
  const p = pngInfo(b);
  if (p) return { format: p.apng ? "apng" : "png", animated: p.apng, frames: p.frames, magic };
  if (b[0] === 0xff && b[1] === 0xd8) {
    // JPEG first; a GIF appended after it (polyglot) is reported separately.
    const gifAt = b.indexOf(Buffer.from("GIF89a", "latin1"), 2);
    const gifAt87 = b.indexOf(Buffer.from("GIF87a", "latin1"), 2);
    const at = [gifAt, gifAt87].filter((i) => i > 0);
    if (at.length) {
      const start = Math.min(...at);
      const frames = gifFrameCount(b.subarray(start));
      return { format: "jpeg-gif-polyglot", animated: frames > 1, frames, magic };
    }
    return { format: "jpeg", animated: false, frames: 1, magic };
  }
  return { format: "unknown", animated: false, frames: 0, magic };
}

// ── Raw-format builders (experiment only) ───────────────────────────────────

export const RAW_FORMAT_ORDER = ["webp-anim-640", "apng-640", "gif-96", "gif-640", "jpeg-gif-polyglot"] as const;
export type RawFormat = (typeof RAW_FORMAT_ORDER)[number];

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(td) >>> 0, 0);
  return Buffer.concat([len, td, crc]);
}

/** Encode raw RGBA frames as an APNG (acTL/fcTL/fdAT). Pure: no sharp here. */
export function encodeApng(w: number, h: number, frames: Buffer[], delayMs = 500): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(frames.length, 0);
  actl.writeUInt32BE(0, 4); // loop forever
  const parts: Buffer[] = [sig, pngChunk("IHDR", ihdr), pngChunk("acTL", actl)];
  let seq = 0;
  frames.forEach((rgba, i) => {
    const fc = Buffer.alloc(26);
    fc.writeUInt32BE(seq++, 0);
    fc.writeUInt32BE(w, 4);
    fc.writeUInt32BE(h, 8);
    fc.writeUInt32BE(0, 12);
    fc.writeUInt32BE(0, 16);
    fc.writeUInt16BE(delayMs, 20);
    fc.writeUInt16BE(1000, 22);
    fc[24] = 0; // dispose none
    fc[25] = 0; // blend source
    parts.push(pngChunk("fcTL", fc));
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) {
      raw[y * (w * 4 + 1)] = 0; // filter: none
      rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    }
    const z = zlib.deflateSync(raw);
    if (i === 0) {
      parts.push(pngChunk("IDAT", z));
    } else {
      const sn = Buffer.alloc(4);
      sn.writeUInt32BE(seq++, 0);
      parts.push(pngChunk("fdAT", Buffer.concat([sn, z])));
    }
  });
  parts.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** Build one raw format from the processed GIF. Each format is a separate, self-contained buffer. */
export async function buildRawFormat(format: RawFormat, gif: Buffer, firstJpeg?: Buffer): Promise<Buffer> {
  switch (format) {
    case "webp-anim-640":
      return sharp(gif, { animated: true }).resize(640, 640, { fit: "contain", background: "#000" }).webp({ quality: 80 }).toBuffer();
    case "gif-96":
      return sharp(gif, { animated: true }).resize(96, 96, { fit: "contain", background: "#000" }).gif().toBuffer();
    case "gif-640":
      return sharp(gif, { animated: true }).resize(640, 640, { fit: "contain", background: "#000" }).gif().toBuffer();
    case "apng-640": {
      const { data, info } = await sharp(gif, { animated: true })
        .resize(640, 640, { fit: "contain", background: "#000" })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const ph = info.pageHeight ?? info.height;
      const pages = Math.max(1, Math.round(data.length / (info.width * ph * 4)));
      const frameBytes = info.width * ph * 4;
      const pick = sampledIndices(pages, 10);
      const frames = pick.map((i) => data.subarray(i * frameBytes, (i + 1) * frameBytes));
      return encodeApng(info.width, ph, frames);
    }
    case "jpeg-gif-polyglot": {
      // A JPEG first frame with the GIF appended. Tests whether WhatsApp sniffs the header or the body.
      const jpeg = firstJpeg ?? (await sharp(gif, { animated: false }).jpeg({ quality: 90 }).toBuffer());
      return Buffer.concat([jpeg, gif]);
    }
  }
}

// ── Stanza builder (shape used by the raw path; the same shape as the GIF upload) ──

export interface ProfileIqNode {
  tag: "iq";
  attrs: { to: string; type: "set"; xmlns: "w:profile:picture" };
  content: Array<{ tag: "picture"; attrs: { type: "image" | "preview" }; content: Buffer }>;
}

export function buildProfileIq(image: Buffer, preview?: Buffer): ProfileIqNode {
  const content: ProfileIqNode["content"] = [{ tag: "picture", attrs: { type: "image" }, content: image }];
  if (preview) content.push({ tag: "picture", attrs: { type: "preview" }, content: preview });
  return { tag: "iq", attrs: { to: "s.whatsapp.net", type: "set", xmlns: "w:profile:picture" }, content };
}

// ── Raw-experiment matrix (state machine, persisted by the caller) ──────────

export interface RawMatrixState {
  /** Formats already tried (each at most once). */
  attempted: RawFormat[];
  /** Consecutive rate-overlimit / not-acceptable results across formats. */
  badStreak: number;
  /** Set when the matrix stops: a streak of 2, or an animated format was stored. */
  stopped: boolean;
  stopReason: string | null;
  /** The format WhatsApp stored animated, if any. */
  keptAnimated: RawFormat | null;
}

export const EMPTY_RAW_STATE: RawMatrixState = { attempted: [], badStreak: 0, stopped: false, stopReason: null, keptAnimated: null };

/** The next format to try in this linked session, or null when the matrix is done or stopped. */
export function nextRawFormat(s: RawMatrixState): RawFormat | null {
  if (s.stopped) return null;
  return RAW_FORMAT_ORDER.find((f) => !s.attempted.includes(f)) ?? null;
}

export type RawServerResult = "accepted" | "not-acceptable" | "rate-overlimit" | "other";

/** Record one raw attempt. Pure: returns the new state. */
export function recordRawAttempt(
  s: RawMatrixState,
  format: RawFormat,
  server: RawServerResult,
  storedAnimated: boolean,
): RawMatrixState {
  const attempted = [...s.attempted, format];
  if (server === "accepted" && storedAnimated) {
    return { attempted, badStreak: 0, stopped: true, stopReason: "animated-stored", keptAnimated: format };
  }
  if (server === "not-acceptable" || server === "rate-overlimit") {
    const badStreak = s.badStreak + 1;
    if (badStreak >= 2) return { attempted, badStreak, stopped: true, stopReason: `streak-${server}`, keptAnimated: null };
    return { attempted, badStreak, stopped: false, stopReason: null, keptAnimated: null };
  }
  return { ...s, attempted, badStreak: server === "accepted" ? 0 : s.badStreak, keptAnimated: null };
}

// ── Proof log ───────────────────────────────────────────────────────────────

export interface ProofEvent {
  /** Milliseconds since the session started (or the flow started before the session). */
  t: number;
  ts: string;
  kind: string;
  [k: string]: unknown;
}

export interface ProofSummary {
  generatedAt: string;
  baileysVersion: string;
  mode: "safe-15s" | "burst";
  burstFellBack: boolean;
  experimentRaw: boolean;
  pacing: { startIntervalMs: number; holdMs: number; burstSpacingMs: number; burstGroup: number; maxAttemptsPer60s: number; sessionMs: number };
  result: Record<string, unknown>;
  events: ProofEvent[];
}

let cachedBaileysVersion: string | null = null;
export function baileysVersion(): string {
  if (cachedBaileysVersion !== null) return cachedBaileysVersion;
  try {
    const req = createRequire(import.meta.url);
    cachedBaileysVersion = String((req("@whiskeysockets/baileys/package.json") as { version?: string }).version ?? "unknown");
  } catch {
    cachedBaileysVersion = "unknown";
  }
  return cachedBaileysVersion;
}

/** Plain-text proof for copy/paste. Only what the log holds: no phone numbers, no QR, no pairing codes. */
export function proofText(p: ProofSummary): string {
  const lines: string[] = [];
  lines.push(`Fullscreen DP AI proof log  ${p.generatedAt}`);
  lines.push(`baileys=${p.baileysVersion} mode=${p.mode}${p.burstFellBack ? " (fell back to 15 s)" : ""} rawExperiment=${p.experimentRaw}`);
  lines.push(`pacing: start=${p.pacing.startIntervalMs} ms burstSpacing=${p.pacing.burstSpacingMs} ms hold=${p.pacing.holdMs} ms max=${p.pacing.maxAttemptsPer60s}/60s session=${p.pacing.sessionMs} ms`);
  lines.push(`result: ${JSON.stringify(p.result)}`);
  lines.push("events:");
  for (const e of p.events) {
    const rest = Object.entries(e)
      .filter(([k]) => k !== "t" && k !== "ts" && k !== "kind")
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    lines.push(`  +${(e.t / 1000).toFixed(1)}s ${e.ts} ${e.kind}${rest ? " " + rest : ""}`);
  }
  return lines.join("\n");
}

export function proofSummary(p: Omit<ProofSummary, "generatedAt" | "baileysVersion">): ProofSummary {
  return { generatedAt: new Date().toISOString(), baileysVersion: baileysVersion(), ...p };
}

export { sha8 };
