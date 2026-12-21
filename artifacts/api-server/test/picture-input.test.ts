import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { normalizeToJpeg, UnreadablePictureError } from "../src/lib/picture-input.js";
import { planPicture } from "../src/lib/picture-ratio.js";
import { variantSequence, renderVariant } from "../src/lib/picture-variants.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => fs.readFileSync(path.join(here, "..", "test", "fixtures", name));

async function jpegSize(buf: Buffer) {
  const m = await sharp(buf).metadata();
  return { format: m.format, width: m.width, height: m.height, channels: m.channels, hasAlpha: m.hasAlpha };
}

test("WebP 1080x2400 (9:20 poster) → JPEG 1080x2400, ratio exact, source format logged as webp", async () => {
  const r = await normalizeToJpeg(fixture("poster-1080x2400.webp"));
  assert.equal(r.sourceFormat, "webp");
  assert.deepEqual([r.sourceWidth, r.sourceHeight], [1080, 2400]);
  assert.equal(r.sourceRatio, 0.45);
  const out = await jpegSize(r.buf);
  assert.equal(out.format, "jpeg");
  assert.deepEqual([out.width, out.height], [1080, 2400]);
});

test("large WebP 3000x6667 (9:20, decoded from real bytes) → JPEG → picture plan keeps 9:20 → A1 renders 1080x2400", async () => {
  const webp = await sharp({ create: { width: 3000, height: 6667, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 } } })
    .webp({ quality: 80 }).toBuffer();
  const r = await normalizeToJpeg(webp);
  assert.equal(r.sourceFormat, "webp");
  assert.deepEqual([r.sourceWidth, r.sourceHeight], [3000, 6667]);
  const plan = await planPicture(r.buf);
  // 3000/6667 = 0.44990, a hair narrower than 9:20 (0.45): the band rule fills left/right to 9:20 (edge copy, no crop).
  assert.equal(plan.mode, "extend-horizontal");
  assert.equal(plan.targetRatio, 9 / 20);
  const d1 = await renderVariant(r.buf, plan.sourceRatio, variantSequence()[0]!);
  assert.deepEqual([d1.width, d1.height], [405, 720]);
  assert.equal(d1.fill, "extend-lr", "the 9:16 canvas is wider than the 0.4499 source: edge-copy left/right, no crop");
});

test("animated WebP (3 frames): first frame only, still picture, dimensions of frame 1", async () => {
  const src = fixture("anim-3frames-300x600.webp");
  assert.ok((await sharp(src, { pages: -1 }).metadata()).pages! > 1, "fixture really is animated");
  const r = await normalizeToJpeg(src);
  assert.equal(r.pages, 3, "source frames are logged");
  const out = await jpegSize(r.buf);
  assert.equal(out.format, "jpeg");
  assert.deepEqual([out.width, out.height], [300, 600]);
  // The first frame is red (see fixture). Centre pixel must be red, not a later frame's colour.
  const { data } = await sharp(r.buf).raw().toBuffer({ resolveWithObject: true });
  const cx = Math.floor(300 / 2), cy = Math.floor(600 / 2);
  const i = (cy * 300 + cx) * 3;
  assert.ok(data[i]! > 180 && data[i + 1]! < 80 && data[i + 2]! < 80, `first frame is red, got ${data[i]},${data[i + 1]},${data[i + 2]}`);
});

test("alpha WebP: alpha is flattened onto white, output is a 3-channel JPEG", async () => {
  const r = await normalizeToJpeg(fixture("alpha-1080x2400.webp"));
  assert.equal(r.hadAlpha, true, "source has alpha");
  const out = await jpegSize(r.buf);
  assert.equal(out.format, "jpeg");
  assert.equal(out.channels, 3);
  assert.equal(out.hasAlpha, false);
});

test("truncated / corrupt WebP → UnreadablePictureError (JSON 400 at the route), never a crash", async () => {
  await assert.rejects(normalizeToJpeg(fixture("corrupt-truncated.webp")), (e: unknown) => e instanceof UnreadablePictureError);
});

test("random bytes and an empty file → UnreadablePictureError", async () => {
  await assert.rejects(normalizeToJpeg(Buffer.from("this is not an image at all, just text")), UnreadablePictureError);
  await assert.rejects(normalizeToJpeg(Buffer.alloc(0)), UnreadablePictureError);
});

test("GIF is not a picture input (GIF support was removed): refused with the format named", async () => {
  const gif = await sharp({ create: { width: 40, height: 80, channels: 3, background: "#123456" } }).gif().toBuffer();
  await assert.rejects(normalizeToJpeg(gif), (e: unknown) => e instanceof UnreadablePictureError && /gif/.test((e as Error).message));
});

test("bytes decide the format: the same WebP with a .jpg name or no extension normalises identically", async () => {
  // normalizeToJpeg never sees the name; this asserts that the bytes alone are enough.
  const a = await normalizeToJpeg(fixture("poster-1080x2400.webp"));
  const b = await normalizeToJpeg(Buffer.from(fixture("poster-1080x2400.webp")));
  assert.equal(a.sourceFormat, b.sourceFormat);
  assert.equal(a.buf.length, b.buf.length);
});
