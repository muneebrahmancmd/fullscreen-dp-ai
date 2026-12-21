import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { encodeBinaryNode, S_WHATSAPP_NET as BAILEYS_S_WHATSAPP_NET } from "@whiskeysockets/baileys";
import { planRatio, RATIO_9_16, RATIO_9_20 } from "../src/lib/picture-ratio.js";
import {
  variantSequence, variantDims, renderVariant, inBand, pictureIq, S_WHATSAPP_NET,
  PICTURE_PACE_MS, PICTURE_QUERY_TIMEOUT_MS, MAX_PICTURE_ATTEMPTS,
} from "../src/lib/picture-variants.js";

const plan920 = planRatio(1080, 2400);
const plan916 = planRatio(1080, 1920);
const plan918 = planRatio(1080, 2160);

async function png(w: number, h: number, v = 120): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3, v);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

async function jpeg(w: number, h: number, v = 120): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3, v);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

test("pacing, query timeout and cap: 15 s ban-safe spacing, 20 s per query, at most 13 attempts", () => {
  assert.equal(PICTURE_PACE_MS, 15000);
  assert.equal(PICTURE_QUERY_TIMEOUT_MS, 20000);
  assert.equal(MAX_PICTURE_ATTEMPTS, 13);
  assert.ok(variantSequence(plan920).length <= MAX_PICTURE_ATTEMPTS);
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
  assert.ok(!encodeBinaryNode(bare as never).equals(encodeBinaryNode(baileysShape as never)), "bare host differs (the old bug)");
  assert.equal(pictureIq(img).attrs?.target, undefined, "no target attribute for self");
});

test("9:20 source ladder, exact first: E1 1080x2400 q92, E2 1080x2400 q85, then E3…E9 exact sizes at q92", () => {
  const seq = variantSequence(plan920);
  const exact = seq.filter((v) => v.kind === "exact").map((v) => [variantDims(v).width, variantDims(v).height, v.quality]);
  assert.deepEqual(exact, [
    [1080, 2400, 92], [1080, 2400, 85],
    [810, 1800, 92], [720, 1600, 92], [540, 1200, 92], [486, 1080, 92], [405, 900, 92], [360, 800, 92], [288, 640, 92],
  ]);
  assert.equal(seq[0]!.name, "E1 exact 1080x2400 q92");
  assert.equal(seq[1]!.name, "E2 exact 1080x2400 q85");
});

test("9:20 source: exact rungs come first, then 9:18, then the 9:16 405x720 q92 fallback, square LAST", () => {
  const names = variantSequence(plan920).map((v) => v.name);
  assert.deepEqual(names.slice(9), [
    "F1 ratio 9:18 720x1440 q92",
    "F2 ratio 9:18 540x1080 q92",
    "G1 ratio 9:16 405x720 q92",
    "S1 square-fallback 1080x1080 q92",
  ]);
  assert.equal(names.length, 13);
  assert.equal(variantSequence(plan920).at(-1)!.kind, "square", "square is last");
});

test("the 9:16 fallback is q92, never the old q50", () => {
  const seq = variantSequence(plan920);
  assert.equal(seq.find((v) => v.name.startsWith("G1"))!.quality, 92);
  assert.ok(seq.every((v) => v.quality >= 85), "every rung is q85 or better");
  assert.ok(seq.every((v) => v.quality !== 50), "no q50 rung in the ladder");
});

test("exact rungs have no fill: their canvas ratio is the source ratio", () => {
  for (const v of variantSequence(plan920).filter((x) => x.kind === "exact")) {
    assert.equal(v.targetRatio, plan920.targetRatio, `${v.name} uses the exact source ratio`);
  }
});

test("9:16 source: no 9:16 fallback (it would duplicate E1), 9:18 fallbacks kept, square last", () => {
  const names = variantSequence(plan916).map((v) => v.name.split(" ")[0]);
  assert.ok(!names.includes("G1"), "no duplicate 9:16 rung");
  assert.deepEqual(names.slice(-3), ["F1", "F2", "S1"], "9:18 rungs, then square last");
  assert.equal(names.length, 12);
  assert.ok(names.includes("F1") && names.includes("F2"));
});

test("9:18 source: no 9:18 rungs (they would duplicate the source); the 9:16 fallback stays", () => {
  const names = variantSequence(plan918).map((v) => v.name.split(" ")[0]);
  assert.ok(!names.includes("F1") && !names.includes("F2"));
  assert.ok(names.includes("G1"));
  assert.equal(names.at(-1), "S1");
});

test("every tall rung stays inside the 9:16 … 9:20 band; the square rung is the only exception", () => {
  for (const v of variantSequence(plan920).filter((x) => x.kind !== "square")) {
    const d = variantDims(v);
    assert.ok(inBand(d.width / d.height), `${v.name} ratio ${(d.width / d.height).toFixed(4)}`);
  }
});

test("only E1 may pass the browser bytes through unchanged", () => {
  const seq = variantSequence(plan920);
  assert.deepEqual(seq.filter((v) => v.passthroughIfSame).map((v) => v.name), ["E1 exact 1080x2400 q92"]);
});

test("E1 from a PNG (not already a JPEG): encoded at q92, fill none, not a passthrough", async () => {
  const e1 = variantSequence(plan920)[0]!;
  const r = await renderVariant(await png(1080, 2400), plan920.sourceRatio, e1);
  const m = await sharp(r.buf).metadata();
  assert.equal(m.format, "jpeg");
  assert.deepEqual([r.width, r.height], [1080, 2400]);
  assert.equal(r.quality, 92);
  assert.equal(r.fill, "none");
  assert.equal(r.passthrough, false);
});

test("E1 from an existing JPEG of the same size: the exact bytes are returned (passthrough, no re-encode)", async () => {
  const src = await jpeg(1080, 2400);
  const r = await renderVariant(src, plan920.sourceRatio, variantSequence(plan920)[0]!);
  assert.ok(r.buf.equals(src), "same bytes");
  assert.equal(r.passthrough, true);
  assert.equal(r.quality, "as-received");
  assert.equal(r.fill, "none");
});

test("E2 never passes through: it is an explicit q85 encode", async () => {
  const src = await jpeg(1080, 2400);
  const r = await renderVariant(src, plan920.sourceRatio, variantSequence(plan920)[1]!);
  assert.equal(r.passthrough, false);
  assert.equal(r.quality, 85);
  assert.deepEqual([r.width, r.height], [1080, 2400]);
});

test("E3 exact 810x1800 renders at the exact size with no fill", async () => {
  const e3 = variantSequence(plan920)[2]!;
  const r = await renderVariant(await png(1080, 2400), plan920.sourceRatio, e3);
  assert.deepEqual([r.width, r.height], [810, 1800]);
  assert.equal(r.fill, "none");
  assert.equal(r.quality, 92);
});

test("ratio-change rung (G1 9:16 from a 9:20 source) fills with EDGE COPY, never black or white", async () => {
  const g1 = variantSequence(plan920).find((v) => v.name.startsWith("G1"))!;
  const bright = await png(1080, 2400, 200); // a light grey picture
  const r = await renderVariant(bright, plan920.sourceRatio, g1);
  assert.equal(r.fill, "extend-lr");
  assert.deepEqual([r.width, r.height], [405, 720]);
  const px = await sharp(r.buf).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => px.data[(y * px.info.width + x) * 3]!;
  // Left and right strips are copies of the edge (≈200), not a bar.
  assert.ok(at(0, 360) > 150, `left strip ${at(0, 360)}`);
  assert.ok(at(px.info.width - 1, 360) > 150, `right strip ${at(px.info.width - 1, 360)}`);
  assert.ok(at(px.info.width >> 1, 360) > 150, "centre");
});

test("square S1 from a tall source: edge copy only, 1080x1080, no black", async () => {
  const s1 = variantSequence(plan920).at(-1)!;
  const r = await renderVariant(await png(1080, 2400, 200), plan920.sourceRatio, s1);
  assert.deepEqual([r.width, r.height], [1080, 1080]);
  assert.equal(r.fill, "extend-lr");
  const px = await sharp(r.buf).raw().toBuffer({ resolveWithObject: true });
  assert.ok(px.data[0]! > 150, "corner is an edge copy");
});

test("inBand: 9:16 and 9:20 are inside, 9:22 and 1:1 are outside", () => {
  assert.equal(inBand(RATIO_9_16), true);
  assert.equal(inBand(RATIO_9_20), true);
  assert.equal(inBand(9 / 22), false);
  assert.equal(inBand(1), false);
});
