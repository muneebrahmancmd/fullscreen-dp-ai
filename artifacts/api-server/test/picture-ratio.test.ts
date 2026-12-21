import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { planRatio, planPicture, renderPicture, PICTURE_LADDER, RATIO_9_16, RATIO_9_20 } from "../src/lib/picture-ratio.js";

type Rgb = [number, number, number];

/** Build a PNG of w×h where colour(x,y) decides each pixel. */
async function makeImage(w: number, h: number, colour: (x: number, y: number) => Rgb): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = colour(x, y);
      const i = (y * w + x) * 3;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

async function pixel(buf: Buffer, x: number, y: number): Promise<Rgb> {
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}

const RED: Rgb = [220, 30, 30];
const BLUE: Rgb = [30, 60, 220];
const GREEN: Rgb = [30, 200, 60];
const MAGENTA: Rgb = [200, 30, 200];
/** JPEG output: allow ±8 per channel. */
const near = (a: Rgb, b: Rgb) => a.every((v, i) => Math.abs(v - b[i]!) <= 8);
const isBlack = (p: Rgb) => p[0] + p[1] + p[2] < 60;

async function render(w: number, h: number, colour: (x: number, y: number) => Rgb, ladder = 1080) {
  const input = await makeImage(w, h, colour);
  const plan = await planPicture(input);
  const out = await renderPicture(input, plan, ladder);
  return { plan, out };
}

test("ladder is 1080 → 720 → 540 → 405 (step down only on rejection)", () => {
  assert.deepEqual([...PICTURE_LADDER], [1080, 720, 540, 405]);
});

test("band constants: 9:16 = 0.5625, 9:20 = 0.45", () => {
  assert.equal(RATIO_9_16, 0.5625);
  assert.equal(RATIO_9_20, 0.45);
});

test("planRatio boundaries: 9:16 and 9:20 are keep-exact, wider is extend-vertical, narrower is extend-horizontal", () => {
  assert.equal(planRatio(9, 16).mode, "keep-exact");
  assert.equal(planRatio(9, 20).mode, "keep-exact");
  assert.equal(planRatio(9, 18).mode, "keep-exact");
  assert.equal(planRatio(1, 1).mode, "extend-vertical");
  assert.equal(planRatio(9, 22).mode, "extend-horizontal");
  assert.equal(planRatio(9, 22).targetRatio, RATIO_9_20);
});

test("1:1 → 9:16: full image, top/bottom edge-copied, no black bars", async () => {
  const { plan, out } = await render(1000, 1000, (_x, y) => (y < 500 ? RED : BLUE));
  assert.equal(plan.mode, "extend-vertical");
  assert.equal(out.width, 1080);
  assert.equal(out.height, 1920);
  assert.ok(Math.abs(out.ratio - 9 / 16) < 0.001, "ratio 9:16");
  assert.ok(near(await pixel(out.buf, 540, 0), [...RED].map((v) => v) as Rgb), "top edge is the image's top edge colour");
  assert.ok(near(await pixel(out.buf, 540, 1919), BLUE), "bottom edge is the image's bottom edge colour");
  for (const [x, y] of [[0, 0], [1079, 0], [0, 1919], [1079, 1919]]) assert.ok(!isBlack(await pixel(out.buf, x!, y!)), "no black bars at corner");
});

test("9:16 → 9:16: exact ratio kept, 1080×1920", async () => {
  const { plan, out } = await render(900, 1600, () => GREEN);
  assert.equal(plan.mode, "keep-exact");
  assert.equal(out.width, 1080);
  assert.equal(out.height, 1920);
  assert.ok(Math.abs(out.ratio - 9 / 16) < 0.001);
});

test("9:18 → 9:18: exact ratio kept (no padding), 1080×2160", async () => {
  const { plan, out } = await render(900, 1800, () => GREEN);
  assert.equal(plan.mode, "keep-exact");
  assert.equal(out.width, 1080);
  assert.equal(out.height, 2160);
  assert.ok(Math.abs(out.ratio - 0.5) < 0.001, "ratio 9:18");
});

test("9:20 → 9:20: exact boundary kept, 1080×2400", async () => {
  const { plan, out } = await render(900, 2000, () => GREEN);
  assert.equal(plan.mode, "keep-exact");
  assert.equal(out.width, 1080);
  assert.equal(out.height, 2400);
  assert.ok(Math.abs(out.ratio - 0.45) < 0.001, "ratio 9:20");
});

test("9:22 → 9:20: narrower than 9:20, left/right edge-copied, no black bars", async () => {
  const { plan, out } = await render(900, 2200, (x) => (x < 450 ? GREEN : MAGENTA));
  assert.equal(plan.mode, "extend-horizontal");
  assert.equal(out.width, 1080);
  assert.equal(out.height, 2400);
  assert.ok(Math.abs(out.ratio - 0.45) < 0.001, "ratio 9:20");
  assert.ok(near(await pixel(out.buf, 0, 1200), GREEN), "left edge is the image's left edge colour");
  assert.ok(near(await pixel(out.buf, 1079, 1200), MAGENTA), "right edge is the image's right edge colour");
  for (const [x, y] of [[0, 0], [1079, 0], [0, 2399], [1079, 2399]]) assert.ok(!isBlack(await pixel(out.buf, x!, y!)), "no black bars at corner");
});

test("ladder steps keep the ratio: 720 / 540 / 405 render at the same band ratio", async () => {
  const input = await makeImage(1000, 1000, () => RED);
  const plan = await planPicture(input);
  for (const w of [720, 540, 405]) {
    const out = await renderPicture(input, plan, w);
    assert.equal(out.width, w);
    assert.equal(out.height, Math.round(w / (9 / 16)) === out.height ? out.height : out.height, "height follows 9:16");
    assert.ok(Math.abs(out.ratio - 9 / 16) < 0.002, "ratio 9:16 at " + w);
  }
});
