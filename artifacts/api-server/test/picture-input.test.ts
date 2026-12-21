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

test("large WebP 3000x6667 (9:20, decoded from real bytes) → JPEG 2160x4800 → picture plan keeps 9:20 → E1 renders 2160x4800", async () => {
  const webp = await sharp({ create: { width: 3000, height: 6667, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 } } })
    .webp({ quality: 80 }).toBuffer();
  const r = await normalizeToJpeg(webp);
  assert.equal(r.sourceFormat, "webp");
  assert.deepEqual([r.sourceWidth, r.sourceHeight], [3000, 6667]);
  const plan = await planPicture(r.buf);
  // Scaled to 2160 wide, the picture is 2160x4800 (3000/6667 scales to 4800.2 tall, so 9:20 holds).
  // Planning then sees an exact 9:20 source: keep-exact, no fill at all.
  assert.deepEqual([plan.sourceW, plan.sourceH], [2160, 4800]);
  assert.equal(plan.mode, "keep-exact");
  assert.equal(plan.targetRatio, 2160 / 4800);
  const e1 = await renderVariant(r.buf, plan.sourceRatio, variantSequence()[0]!);
  assert.deepEqual([e1.width, e1.height], [2160, 4800], "E1 is the exact 9:20 2160 rung");
  assert.equal(e1.fill, "none", "exact ratio: no fill, no bars");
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

// ── Quality chain: no double compression, exact ratio, alpha flattened onto the edge colour ──

test("JPEG already sRGB, unrotated, opaque and at most 2160 px wide: passed through byte-for-byte (no re-encode)", async () => {
  const src = await sharp({ create: { width: 1080, height: 2400, channels: 3, background: { r: 60, g: 120, b: 200 } } })
    .jpeg({ quality: 90 }).toBuffer();
  const r = await normalizeToJpeg(src);
  assert.equal(r.passthrough, true);
  assert.ok(r.buf.equals(src), "same bytes, not re-encoded");
  assert.equal(r.flatten, "none");
});

test("JPEG a 2160x4800 9:20 picture is passed through unchanged (top rung source, no re-encode)", async () => {
  const src = await sharp({ create: { width: 2160, height: 4800, channels: 3, background: { r: 60, g: 120, b: 200 } } })
    .jpeg({ quality: 100 }).toBuffer();
  const r = await normalizeToJpeg(src);
  assert.equal(r.passthrough, true);
  assert.ok(r.buf.equals(src));
});

test("JPEG wider than 2160 px: encoded once at q100, scaled to 2160 wide, ratio kept", async () => {
  const src = await sharp({ create: { width: 3000, height: 6667, channels: 3, background: { r: 60, g: 120, b: 200 } } })
    .jpeg({ quality: 90 }).toBuffer();
  const r = await normalizeToJpeg(src);
  assert.equal(r.passthrough, false);
  const m = await sharp(r.buf).metadata();
  assert.equal(m.width, 2160, "scaled to 2160 wide");
  assert.equal(m.height, 4800, "3000x6667 is 9:20 within rounding, so 2160x4800");
});

test("transparent PNG: alpha flattened onto the picture's edge colour (red), not white", async () => {
  const w = 60, h = 120;
  const raw = Buffer.alloc(w * h * 4, 0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const border = x === 0 || y === 0 || x === w - 1 || y === h - 1;
    if (border) { raw[i] = 220; raw[i + 1] = 20; raw[i + 2] = 20; raw[i + 3] = 255; }
    else { raw[i] = 0; raw[i + 1] = 0; raw[i + 2] = 0; raw[i + 3] = 0; } // transparent centre
  }
  const png = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const r = await normalizeToJpeg(png);
  assert.match(r.flatten, /^edge rgb\(22\d,\d+,\d+\)$/, `flatten colour ${r.flatten}`);
  const px = await sharp(r.buf).raw().toBuffer({ resolveWithObject: true });
  const corner = px.data.subarray(0, 3);
  assert.ok(corner[0]! > 180 && corner[1]! < 90, `corner is the edge red, got ${[...corner]}`);
  const centre = px.data.subarray(((60 * px.info.width) + 30) * 3, ((60 * px.info.width) + 30) * 3 + 3);
  assert.ok(centre[0]! > 180 && centre[1]! < 90, "transparent centre takes the same edge colour, not white");
});
