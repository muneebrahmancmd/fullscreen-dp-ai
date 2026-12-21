import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { encodeBinaryNode, S_WHATSAPP_NET as BAILEYS_S_WHATSAPP_NET } from "@whiskeysockets/baileys";
import { planRatio, RATIO_9_16, RATIO_9_20 } from "../src/lib/picture-ratio.js";
import {
  variantSequence, variantDims, renderVariant, inBand, pictureIq, S_WHATSAPP_NET,
  PICTURE_PACE_MS, PICTURE_QUERY_TIMEOUT_MS, MAX_PICTURE_ATTEMPTS,
} from "../src/lib/picture-variants.js";

async function png(w: number, h: number): Promise<Buffer> {
  const raw = Buffer.alloc(w * h * 3, 120);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

test("pacing, query timeout and cap: 15 s ban-safe spacing, 20 s per query, at most 10 attempts", () => {
  assert.equal(PICTURE_PACE_MS, 15000);
  assert.equal(PICTURE_QUERY_TIMEOUT_MS, 20000);
  assert.equal(MAX_PICTURE_ATTEMPTS, 10);
  assert.ok(variantSequence().length <= MAX_PICTURE_ATTEMPTS);
});

test("to-target is the Baileys S_WHATSAPP_NET constant (with @), not the bare host", () => {
  assert.equal(S_WHATSAPP_NET, BAILEYS_S_WHATSAPP_NET);
  assert.equal(S_WHATSAPP_NET, "@s.whatsapp.net");
});

test("stanza bytes equal Baileys updateProfilePicture; the old bare host did not", () => {
  const img = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  // Baileys 7.2.4 chats.js updateProfilePicture (self): to S_WHATSAPP_NET, no target, one picture type=image node.
  const baileysShape = {
    tag: "iq",
    attrs: { to: BAILEYS_S_WHATSAPP_NET, type: "set", xmlns: "w:profile:picture" },
    content: [{ tag: "picture", attrs: { type: "image" }, content: img }],
  };
  assert.ok(encodeBinaryNode(pictureIq(img)).equals(encodeBinaryNode(baileysShape as never)), "same bytes");
  const bare = { ...baileysShape, attrs: { ...baileysShape.attrs, to: "s.whatsapp.net" } };
  assert.ok(!encodeBinaryNode(bare as never).equals(encodeBinaryNode(baileysShape as never)), "bare host encodes differently (the bug)");
});

test("own-LID target adds only a target attribute, with the same to", () => {
  const node = pictureIq(Buffer.from([1]), "123456@lid");
  assert.equal(node.attrs?.to, S_WHATSAPP_NET);
  assert.equal(node.attrs?.target, "123456@lid");
  assert.equal(pictureIq(Buffer.from([1])).attrs?.target, undefined);
});

test("ladder order: tall 9:16 family first (405x720 first), square diagnostics last with the Baileys native one at the very end", () => {
  const names = variantSequence().map((v) => v.name.split(" ")[0]);
  assert.deepEqual(names, ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D10", "D9"]);
  const seq = variantSequence();
  assert.equal(seq[0]!.name, "D1 tall 405x720 9:16");
  assert.deepEqual(variantDims(seq[0]!), { width: 405, height: 720 });
  assert.deepEqual(variantDims(seq[1]!), { width: 360, height: 640 });
  assert.equal(seq[seq.length - 1]!.kind, "native", "D9 is the very last resort");
  assert.match(seq[seq.length - 1]!.name, /square-fallback/);
  assert.equal(seq[seq.length - 2]!.kind, "square");
  assert.match(seq[seq.length - 2]!.name, /square-fallback/);
});

test("every tall variant stays inside the 9:16 … 9:20 band with its real output ratio", () => {
  for (const v of variantSequence().filter((x) => x.kind === "tall")) {
    const d = variantDims(v);
    assert.ok(inBand(d.width / d.height), `${v.name} ratio ${(d.width / d.height).toFixed(4)}`);
  }
  assert.deepEqual(variantDims(variantSequence().find((v) => v.name.startsWith("D5"))!), { width: 607, height: 1080 });
});

test("own-LID and jimp variants are the only ones that depend on credentials or the encoder", () => {
  const seq = variantSequence();
  assert.deepEqual(seq.filter((v) => v.target === "own-lid").map((v) => v.name.slice(0, 2)), ["D7"]);
  assert.deepEqual(seq.filter((v) => v.encoder === "jimp").map((v) => v.name.slice(0, 2)), ["D8"]);
});

test("D1 render from a 9:20 source: 405x720 JPEG baseline q50, edge-copy left/right, no crop", async () => {
  const src = await png(1080, 2400);
  const r = await renderVariant(src, 1080 / 2400, variantSequence()[0]!);
  const m = await sharp(r.buf).metadata();
  assert.equal(m.format, "jpeg");
  assert.equal(m.isProgressive, false, "baseline");
  assert.deepEqual([r.width, r.height], [405, 720]);
  assert.equal(r.fill, "extend-lr");
  assert.ok(inBand(r.ratio));
});

test("D8 jimp encoder really encodes: JPEG 720x1280", async () => {
  const d8 = variantSequence().find((v) => v.name.startsWith("D8"))!;
  const r = await renderVariant(await png(1080, 2400), 0.45, d8);
  const m = await sharp(r.buf).metadata();
  assert.equal(m.format, "jpeg");
  assert.equal(r.encoder, "jimp");
  assert.deepEqual([r.width, r.height], [720, 1280]);
});

test("D10 square diagnostic: 1080x1080 edge-copy from a tall source (no crop)", async () => {
  const d10 = variantSequence().find((v) => v.name.startsWith("D10"))!;
  const r = await renderVariant(await png(1080, 2400), 0.45, d10);
  assert.deepEqual([r.width, r.height], [1080, 1080]);
  assert.equal(r.fill, "extend-lr");
});

test("native (D9) is sent through Baileys, never rendered here", async () => {
  const d9 = variantSequence()[variantSequence().length - 1]!;
  assert.deepEqual(variantDims(d9), { width: 640, height: 640 });
  await assert.rejects(renderVariant(await png(10, 10), 1, d9), /native/);
});

test("a 9:22 source (narrower than the band) still gets its band-limited plan", () => {
  const plan = planRatio(900, 2200);
  assert.equal(plan.mode, "extend-horizontal");
  assert.equal(plan.targetRatio, RATIO_9_20);
  assert.ok(RATIO_9_16 > RATIO_9_20);
});
