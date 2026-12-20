import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {
  BURST_GROUP_SIZE, BURST_HOLD_MS, BURST_SPACING_MS, burstFrameIndices, burstNextDelayMs,
  gifFrameCount, identifyImage, encodeApng, buildRawFormat, buildProfileIq, RAW_FORMAT_ORDER,
  EMPTY_RAW_STATE, nextRawFormat, recordRawAttempt, proofText, type ProofSummary,
} from "../src/lib/dp-proof.js";

const gifFixture = fs.readFileSync(path.join(process.cwd(), "test", "fixtures", "anim-6s.gif"));

// ── Parsers ────────────────────────────────────────────────────────────────

test("GIF parser counts frames by walking blocks, and the fixture is animated", async () => {
  const meta = await sharp(gifFixture, { animated: true }).metadata();
  const info = identifyImage(gifFixture);
  assert.equal(info.format, "gif");
  assert.equal(info.animated, true);
  assert.equal(info.frames, meta.pages ?? 1, "frame count matches sharp's page count");
});

test("a single-frame PNG is not animated; an encoded APNG is detected with its frame count", async () => {
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: "#f00" } }).png().toBuffer();
  assert.deepEqual({ ...identifyImage(png), magic: undefined }, { format: "png", animated: false, frames: 1, magic: undefined });
  const frames = [0, 1, 2].map((k) => Buffer.alloc(8 * 8 * 4, 40 * k + 10));
  const apng = encodeApng(8, 8, frames);
  const info = identifyImage(apng);
  assert.equal(info.format, "apng");
  assert.equal(info.animated, true);
  assert.equal(info.frames, 3);
  // sharp (libvips) decodes only the default image of an APNG, so it cannot check the animation.
  // Check the encoder structurally instead: one fcTL per frame, one IDAT, the rest fdAT.
  const types: string[] = [];
  for (let p = 8; p + 8 <= apng.length;) { const len = apng.readUInt32BE(p); types.push(apng.toString("latin1", p + 4, p + 8)); p += 12 + len; }
  assert.equal(types.filter((t) => t === "fcTL").length, 3, "3 frame-control chunks");
  assert.equal(types.filter((t) => t === "IDAT").length, 1, "one default image");
  assert.equal(types.filter((t) => t === "fdAT").length, 2, "two further frames");
  const still = await sharp(apng).metadata();
  assert.equal(still.format, "png", "the default image still decodes as a PNG");
  assert.equal(still.width, 8);
});

test("WebP parser: animated flag and ANMF count from a real animated WebP", async () => {
  const webp = await sharp(gifFixture, { animated: true }).resize(64, 64).webp().toBuffer();
  const info = identifyImage(webp);
  assert.equal(info.format, "webp");
  assert.equal(info.animated, true);
  assert.ok(info.frames > 1);
});

test("polyglot: JPEG first frame with a GIF appended is reported as polyglot and animated", async () => {
  const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#0f0" } }).jpeg().toBuffer();
  const info = identifyImage(Buffer.concat([jpeg, gifFixture]));
  assert.equal(info.format, "jpeg-gif-polyglot");
  assert.equal(info.animated, true);
  assert.equal(identifyImage(jpeg).format, "jpeg");
});

test("corrupt or empty buffers never throw and report unknown", () => {
  assert.equal(identifyImage(Buffer.alloc(0)).format, "unknown");
  assert.equal(gifFrameCount(Buffer.from("GIF89a\x01\x00")), 0);
  assert.equal(identifyImage(Buffer.from("garbage!!")).format, "unknown");
});

// ── Raw builders: each format is produced and sniffs as itself ─────────────

test("every raw format builds and the stored bytes identify as the intended format", async () => {
  const expect: Record<string, { format: string; animated: boolean }> = {
    "webp-anim-640": { format: "webp", animated: true },
    "apng-640": { format: "apng", animated: true },
    "gif-96": { format: "gif", animated: true },
    "gif-640": { format: "gif", animated: true },
    "jpeg-gif-polyglot": { format: "jpeg-gif-polyglot", animated: true },
  };
  for (const f of RAW_FORMAT_ORDER) {
    const buf = await buildRawFormat(f, gifFixture);
    assert.ok(buf.length > 100, f + " has bytes");
    const info = identifyImage(buf);
    assert.equal(info.format, expect[f]!.format, f + " format");
    assert.equal(info.animated, expect[f]!.animated, f + " animated");
  }
});

// ── Stanza builder ─────────────────────────────────────────────────────────

test("IQ stanza: w:profile:picture set to s.whatsapp.net, picture type=image, preview only when given", () => {
  const img = Buffer.from("IMG");
  const withPrev = buildProfileIq(img, Buffer.from("PRV"));
  assert.equal(withPrev.tag, "iq");
  assert.deepEqual(withPrev.attrs, { to: "s.whatsapp.net", type: "set", xmlns: "w:profile:picture" });
  assert.equal(withPrev.content.length, 2);
  assert.equal(withPrev.content[0]!.attrs.type, "image");
  assert.equal(withPrev.content[0]!.content, img);
  assert.equal(withPrev.content[1]!.attrs.type, "preview");
  const noPrev = buildProfileIq(img);
  assert.equal(noPrev.content.length, 1, "no preview node when none is given");
});

// ── Raw matrix: order, one per format, stop on streak 2, keep animated ─────

test("raw matrix: safest-first order, each format once, stop after 2 bad results in a row", () => {
  let s = EMPTY_RAW_STATE;
  assert.equal(nextRawFormat(s), "webp-anim-640", "safest first");
  s = recordRawAttempt(s, "webp-anim-640", "not-acceptable", false);
  assert.equal(s.stopped, false);
  assert.equal(nextRawFormat(s), "apng-640", "next format after one refusal");
  s = recordRawAttempt(s, "apng-640", "rate-overlimit", false);
  assert.equal(s.stopped, true, "2 bad in a row stops the matrix");
  assert.equal(s.stopReason, "streak-rate-overlimit");
  assert.equal(nextRawFormat(s), null, "no further format once stopped");
});

test("raw matrix: an accepted result resets the streak; a format is never retried", () => {
  let s = recordRawAttempt(EMPTY_RAW_STATE, "webp-anim-640", "not-acceptable", false);
  s = recordRawAttempt(s, "apng-640", "accepted", false);
  assert.equal(s.badStreak, 0);
  assert.equal(s.stopped, false);
  assert.ok(!nextRawFormat(s)?.match(/webp-anim-640|apng-640/), "tried formats are skipped");
});

test("raw matrix: an accepted format that WhatsApp stores animated is kept and stops rotation", () => {
  const s = recordRawAttempt(EMPTY_RAW_STATE, "gif-96", "accepted", true);
  assert.equal(s.stopped, true);
  assert.equal(s.stopReason, "animated-stored");
  assert.equal(s.keptAnimated, "gif-96");
  assert.equal(nextRawFormat(s), null);
});

// ── Burst pacing ───────────────────────────────────────────────────────────

test("burst cadence: 3 gaps of 2.75 s inside a group, then the mandatory 75 s hold", () => {
  assert.equal(burstNextDelayMs(1), BURST_SPACING_MS);
  assert.equal(burstNextDelayMs(2), BURST_SPACING_MS);
  assert.equal(burstNextDelayMs(3), BURST_SPACING_MS);
  assert.equal(burstNextDelayMs(BURST_GROUP_SIZE), BURST_HOLD_MS);
  assert.equal(BURST_HOLD_MS, 75_000);
});

test("burst invariant: over a 600 s session, never more than 5 attempts in any 60 s window", () => {
  // Simulate a session where every change is accepted (worst case for attempts per window).
  const times: number[] = [];
  let t = 0;
  let group = 1; // frame 1 counts as the first change of the first group
  times.push(0);
  while (t < 600_000) {
    const delay = burstNextDelayMs(group);
    group = group >= BURST_GROUP_SIZE ? 1 : group + 1;
    t += delay;
    if (t >= 600_000) break;
    times.push(t);
  }
  for (let i = 0; i < times.length; i++) {
    const inWindow = times.filter((x) => x >= times[i]! && x < times[i]! + 60_000).length;
    assert.ok(inWindow <= 5, "window from " + times[i] + " has " + inWindow);
  }
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    assert.ok(gap === BURST_SPACING_MS || gap === BURST_HOLD_MS, "gap is 2.75 s or 75 s: " + gap);
  }
});

test("burst frame set: 4 evenly spread distinct frames (story arc across the loop), or all if fewer than 5", () => {
  assert.deepEqual(burstFrameIndices(10), [0, 3, 6, 9]);
  assert.deepEqual(burstFrameIndices(3), [0, 1, 2]);
  const five = burstFrameIndices(5);
  assert.equal(new Set(five).size, five.length);
  assert.equal(five.length, 4);
});

// ── Proof log ──────────────────────────────────────────────────────────────

test("proof text: header, pacing line, one line per event, no phone numbers in the sample", () => {
  const p: ProofSummary = {
    generatedAt: "2026-12-20T00:00:00.000Z", baileysVersion: "7.2.4", mode: "burst", burstFellBack: false, experimentRaw: false,
    pacing: { startIntervalMs: 15000, holdMs: 75000, burstSpacingMs: 2750, burstGroup: 2, maxAttemptsPer60s: 5, sessionMs: 600000 },
    result: { framesAccepted: 4, reason: "time-limit" },
    events: [
      { t: 0, ts: "2026-12-20T00:00:01.000Z", kind: "attempt", frame: 1, result: "accepted" },
      { t: 2750, ts: "2026-12-20T00:00:03.750Z", kind: "viewer", frame: 2, hash: "abcd1234", changed: true },
    ],
  };
  const text = proofText(p);
  assert.match(text, /baileys=7\.2\.4 mode=burst/);
  assert.match(text, /burstSpacing=2750 ms/);
  assert.match(text, /\+0\.0s .* attempt frame=1 result=accepted/);
  assert.match(text, /\+2\.8s .* viewer frame=2 hash=abcd1234 changed=true/);
  assert.doesNotMatch(text, /\d{10,}/, "no long digit runs (phone numbers)");
});

test("buildRawFormat rejects nothing silently: an unknown format name throws at the type level only (exhaustive switch)", () => {
  assert.equal(RAW_FORMAT_ORDER.length, 5);
});
