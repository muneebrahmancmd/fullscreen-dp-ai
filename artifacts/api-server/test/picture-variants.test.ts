import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { planRatio, RATIO_9_16, RATIO_9_20 } from "../src/lib/picture-ratio.js";
import { variantSequence, variantDims, renderVariant, makePreview96, inBand, PICTURE_PACE_MS, MAX_PICTURE_ATTEMPTS } from "../src/lib/picture-variants.js";

async function png(w: number, h: number): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3, 120);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

test("pacing and caps: 15 s ban-safe spacing, at most 10 attempts", () => {
  assert.equal(PICTURE_PACE_MS, 15000);
  assert.equal(MAX_PICTURE_ATTEMPTS, 10);
});

test("order for a 9:16 source: A1 standard first, then the preview variant, then 720/540/405, B1, then fallbacks", () => {
  const names = variantSequence(planRatio(1080, 1920)).map((v) => v.name.slice(0, 2));
  assert.deepEqual(names, ["A1", "A2", "A3", "A4", "A5", "B1", "C1", "C3"]);
});

test("A1 is exactly the Baileys-standard profile picture: keep ratio, 1080 wide, q50 baseline, no preview", () => {
  const a1 = variantSequence(planRatio(1080, 2400))[0]!;
  assert.equal(a1.width, 1080);
  assert.equal(a1.quality, 50);
  assert.equal(a1.progressive, false);
  assert.equal(a1.preview, false);
  assert.equal(a1.multiple16, false);
  assert.equal(a1.kind, "keep");
  assert.deepEqual(variantDims(a1), { width: 1080, height: 2400 });
});

test("a 9:20 source gets the 9:18 and 9:16 ratio fallbacks at 720 and 540, all inside the band", () => {
  const seq = variantSequence(planRatio(1080, 2400));
  const fallbacks = seq.filter((v) => v.kind === "fallback");
  assert.deepEqual(fallbacks.map((v) => [v.width, Math.round(v.targetRatio * 100)]), [[720, 50], [720, 56], [540, 50], [540, 56]]);
  for (const v of seq) assert.ok(inBand(v.targetRatio), `${v.name} is inside 9:16..9:20`);
  assert.ok(seq.length <= MAX_PICTURE_ATTEMPTS);
});

test("a 9:22 source (narrower than the band) keeps 9:20 as its keep ratio", () => {
  const plan = planRatio(900, 2200);
  assert.equal(plan.mode, "extend-horizontal");
  assert.equal(plan.targetRatio, RATIO_9_20);
  assert.ok(variantSequence(plan).every((v) => inBand(v.targetRatio)));
});

test("preview variant: 96x96 square tile, JPEG", async () => {
  const tile = await makePreview96(await png(900, 2200));
  const m = await sharp(tile.buf).metadata();
  assert.equal(m.format, "jpeg");
  assert.deepEqual([tile.width, tile.height, m.width, m.height], [96, 96, 96, 96]);
});

test("A1 render: JPEG baseline, sRGB, 1080x2400 for a 9:20 source, no crop", async () => {
  const src = await png(1080, 2400);
  const plan = planRatio(1080, 2400);
  const r = await renderVariant(src, plan, variantSequence(plan)[0]!);
  const m = await sharp(r.buf).metadata();
  assert.equal(m.format, "jpeg");
  assert.equal(m.isProgressive, false, "baseline");
  assert.equal(m.space, "srgb");
  assert.deepEqual([r.width, r.height], [1080, 2400]);
  assert.equal(r.fill, "none", "same ratio: no edge fill needed");
});

test("ratio fallback 9:18 for a 9:20 source uses edge-copy left/right only (fit to height), output 720x1440", async () => {
  const src = await png(1080, 2400);
  const plan = planRatio(1080, 2400);
  const c1 = variantSequence(plan).find((v) => v.name.startsWith("C1"))!;
  const r = await renderVariant(src, plan, c1);
  assert.equal(r.fill, "extend-lr");
  assert.deepEqual([r.width, r.height], [720, 1440]);
  assert.ok(inBand(r.ratio));
});

test("multiple-of-16 variant rounds both sides to 16 and stays in band", async () => {
  const plan = planRatio(1080, 2400);
  const b1 = variantSequence(plan).find((v) => v.name.startsWith("B1"))!;
  const d = variantDims(b1);
  assert.equal(d.width % 16, 0);
  assert.equal(d.height % 16, 0);
  const r = await renderVariant(await png(1080, 2400), plan, b1);
  assert.ok(inBand(r.ratio), `ratio ${r.ratio}`);
  assert.equal(r.quality, 85);
});
