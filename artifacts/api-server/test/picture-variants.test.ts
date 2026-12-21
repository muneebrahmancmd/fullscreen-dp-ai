import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { encodeBinaryNode, S_WHATSAPP_NET as BAILEYS_S_WHATSAPP_NET } from "@whiskeysockets/baileys";
import {
  variantSequence, variantDims, renderVariant, pictureIq, estimateJpegQuality, S_WHATSAPP_NET, EXACT_RATIO,
  PICTURE_PACE_MS, PICTURE_QUERY_TIMEOUT_MS, MAX_PICTURE_ATTEMPTS,
} from "../src/lib/picture-variants.js";

const seq = variantSequence();

async function png(w: number, h: number, v = 120): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3, v);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

async function jpeg(w: number, h: number, v = 120, quality = 100): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3, v);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality }).toBuffer();
}

test("pacing, query timeout and cap: 15 s ban-safe spacing, 20 s per query, cap equals the 13-rung ladder", () => {
  assert.equal(PICTURE_PACE_MS, 15000);
  assert.equal(PICTURE_QUERY_TIMEOUT_MS, 20000);
  assert.equal(MAX_PICTURE_ATTEMPTS, 13);
  assert.equal(seq.length, 13, "no rung is cut off by the cap");
});

test("to-target is the Baileys S_WHATSAPP_NET constant (with @), not the bare host", () => {
  assert.equal(S_WHATSAPP_NET, BAILEYS_S_WHATSAPP_NET);
  assert.equal(S_WHATSAPP_NET, "@s.whatsapp.net");
});

test("stanza bytes equal Baileys updateProfilePicture (self); the bare host encodes differently", () => {
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const baileysShape = {
    tag: "iq",
    attrs: { to: BAILEYS_S_WHATSAPP_NET, type: "set", xmlns: "w:profile:picture" },
    content: [{ tag: "picture", attrs: { type: "image" }, content: img }],
  };
  assert.ok(encodeBinaryNode(pictureIq(img)).equals(encodeBinaryNode(baileysShape as never)), "same bytes");
  const bare = { ...baileysShape, attrs: { ...baileysShape.attrs, to: "s.whatsapp.net" } };
  assert.ok(!encodeBinaryNode(bare as never).equals(encodeBinaryNode(baileysShape as never)), "bare host differs");
  assert.equal(pictureIq(img).attrs?.target, undefined, "no target attribute for self");
});

test("ladder order: 2160x4800 q100 is the first rung, then 2160 q95, 1440 q100/q95, 1080 q100/q95, then the smaller sizes at q95", () => {
  const got = seq.map((v) => [v.width, v.height, v.quality]);
  assert.deepEqual(got.slice(0, 6), [
    [2160, 4800, 100], [2160, 4800, 95],
    [1440, 3200, 100], [1440, 3200, 95],
    [1080, 2400, 100], [1080, 2400, 95],
  ]);
  assert.deepEqual(got.slice(6), [
    [810, 1800, 95], [720, 1600, 95], [540, 1200, 95], [486, 1080, 95], [405, 900, 95], [360, 800, 95], [288, 640, 95],
  ]);
  assert.equal(seq[0]!.name, "E1 exact 2160x4800 9:20 q100");
});

test("no low rung before the high ones: every rung at or above 1080 comes before any smaller rung", () => {
  const firstSmall = seq.findIndex((v) => v.width < 1080);
  assert.ok(firstSmall === 6, "the 6 large rungs come first");
  assert.ok(seq.slice(0, firstSmall).every((v) => v.width >= 1080));
  assert.ok(seq.slice(firstSmall).every((v) => v.width < 1080));
});

test("every rung is EXACT 9:20: width / height = 0.45, so no crop and no ratio change", () => {
  for (const v of seq) {
    const d = variantDims(v);
    assert.equal(d.width / d.height, EXACT_RATIO, `${v.name} is exactly 9:20`);
    assert.equal(v.targetRatio, EXACT_RATIO);
  }
});

test("no 9:16, 9:18 or square rung exists anywhere in the ladder", () => {
  for (const v of seq) {
    assert.ok(!/9:16|9:18|square/i.test(v.name), `${v.name} is not a different ratio`);
    const d = variantDims(v);
    assert.notEqual(d.width, d.height, "not square");
  }
});

test("no q50 or low quality rung: every rung is q95 or better, and the smaller rungs are q95", () => {
  assert.ok(seq.every((v) => v.quality >= 95), "every rung is q95 or q100");
  assert.ok(seq.every((v) => v.quality !== 50));
  assert.ok(seq.slice(6).every((v) => v.quality === 95));
});

test("only rung 1 may pass the input bytes through unchanged", () => {
  assert.deepEqual(seq.filter((v) => v.passthroughIfSame).map((v) => v.name), ["E1 exact 2160x4800 9:20 q100"]);
});

test("E1 from a PNG (not a JPEG): encoded at q100, exact 2160x4800, fill none, not a passthrough", async () => {
  const r = await renderVariant(await png(2160, 4800), 0.45, seq[0]!);
  const m = await sharp(r.buf).metadata();
  assert.equal(m.format, "jpeg");
  assert.deepEqual([r.width, r.height], [2160, 4800]);
  assert.equal(r.quality, 100);
  assert.equal(r.qualityNote, "requested");
  assert.equal(r.fill, "none");
  assert.equal(r.passthrough, false);
});

test("E1 from an existing 2160x4800 JPEG: the exact bytes are sent (passthrough, no re-encode)", async () => {
  const src = await jpeg(2160, 4800, 120, 100);
  const r = await renderVariant(src, 0.45, seq[0]!);
  assert.ok(r.buf.equals(src), "same bytes");
  assert.equal(r.passthrough, true);
  assert.equal(r.fill, "none");
  assert.equal(r.qualityNote, "estimated");
  assert.ok(r.quality >= 98, `estimated quality ${r.quality} of a q100 JPEG`);
});

test("E2 never passes through: it is an explicit q95 encode of the same size", async () => {
  const src = await jpeg(2160, 4800, 120, 100);
  const r = await renderVariant(src, 0.45, seq[1]!);
  assert.equal(r.passthrough, false);
  assert.equal(r.quality, 95);
  assert.deepEqual([r.width, r.height], [2160, 4800]);
});

test("quality estimate: an encode at q100, q95, q80 reads back close to what was asked", async () => {
  const raw = Buffer.alloc(300 * 600 * 3, 90);
  for (const q of [100, 95, 80]) {
    const b = await sharp(raw, { raw: { width: 300, height: 600, channels: 3 } }).jpeg({ quality: q }).toBuffer();
    const est = estimateJpegQuality(b);
    assert.ok(est !== null && Math.abs(est - q) <= 2, `q${q} estimated as ${est}`);
  }
  assert.equal(estimateJpegQuality(Buffer.from("not a jpeg")), null);
});

test("a square source on the 9:20 canvas: picture fits inside (not cropped); top and bottom are edge copies, no bars", async () => {
  // Square source: top half red, bottom half blue. Fit to the 2160 width, padded top and bottom.
  const w = 1000, h = 1000;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3;
    if (y < h / 2) { raw[i] = 220; raw[i + 1] = 20; raw[i + 2] = 20; } else { raw[i] = 20; raw[i + 1] = 20; raw[i + 2] = 220; }
  }
  const src = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const r = await renderVariant(src, 1, seq[0]!);
  assert.equal(r.fill, "extend-tb");
  assert.deepEqual([r.width, r.height], [2160, 4800]);
  const px = await sharp(r.buf).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [px.data[(y * px.info.width + x) * 3]!, px.data[(y * px.info.width + x) * 3 + 2]!];
  // at() returns [red, blue]
  assert.ok(at(1080, 2)[0]! > 180, "top padding is the red edge copy");
  assert.ok(at(1080, 4797)[1]! > 180, "bottom padding is the blue edge copy");
  assert.ok(at(1080, 1500)[0]! > 150, "the red half of the picture is still there (not cut off)");
  assert.ok(at(1080, 3300)[1]! > 150, "the blue half of the picture is still there (not cut off)");
});

test("a 9:20 source needs no fill: the 1080x2400 rung is exact with fill none", async () => {
  const r = await renderVariant(await png(1080, 2400, 200), 0.45, seq[4]!);
  assert.equal(r.fill, "none");
  assert.equal(r.upscaled, false, "source is the rung size");
  assert.deepEqual([r.width, r.height], [1080, 2400]);
});

test("a rung larger than the source is marked upscaled (no detail is added)", async () => {
  const r = await renderVariant(await png(1080, 2400, 200), 0.45, seq[0]!);
  assert.equal(r.upscaled, true);
  assert.deepEqual([r.width, r.height], [2160, 4800]);
});
