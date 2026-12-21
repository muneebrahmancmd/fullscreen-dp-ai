// Picture attempt sequence for one linked session.
//
// Diagnosis (live log, 12:03 PKT): all 10 variants were refused with not-acceptable, including 540x960.
// Stanza diff against Baileys 7.2.4 (updateProfilePicture, encoded with Baileys' own encoder):
//   ours    to="s.whatsapp.net"  -> encoded as a RAW STRING token (no "@", jidDecode returns undefined)
//   baileys to="@s.whatsapp.net" -> encoded as a JID node (S_WHATSAPP_NET)
// Everything else in the iq is byte-identical. So every attempt was sent to a malformed target,
// and the picture size was never the cause. pictureIq() below sends the Baileys constant.
//
// Ladder (most likely first; the tall 9:16 family leads, the square diagnostic comes last):
//   D1 405x720 9:16, D2 360x640 9:16, D3 320x640 9:18, D4 288x640 9:20, D5 607x1080 9:16,
//   D6 720x1280 9:16, D7 720x1280 9:16 with target = own LID, D8 720x1280 jimp encoder,
//   D10 square 1080 edge-extend, D9 square 640 via Baileys updateProfilePicture (LAST RESORT, cover crop).
// Tall variants stay inside the 9:16 … 9:20 band. Edge-copy only, never a crop or blur (except D9).

import sharp from "sharp";
import { Jimp } from "jimp";
import type { BinaryNode } from "@whiskeysockets/baileys";
import { RATIO_9_16, RATIO_9_20 } from "./picture-ratio.js";

/** Ban-safe spacing between picture attempts in one session (15 s; 5 s would be 12/min, above the 4/min target). */
export const PICTURE_PACE_MS = 15_000;
/** Hard cap on attempts in one session. */
export const MAX_PICTURE_ATTEMPTS = 10;
/** A single picture query may take at most this long before it counts as rejected. */
export const PICTURE_QUERY_TIMEOUT_MS = 20_000;

/**
 * Same value as Baileys' S_WHATSAPP_NET (WABinary/jid-utils.js). The "@" matters: without it the
 * encoder writes the target as a plain string, not as a server JID. Locked by a test against Baileys.
 */
export const S_WHATSAPP_NET = "@s.whatsapp.net";

export type Encoder = "sharp" | "jimp";
export type TargetMode = "none" | "own-lid";
/** tall = edge-copy fill; square = 1:1 edge-copy (diagnostic); native = Baileys' own 640x640 cover crop. */
export type VariantKind = "tall" | "square" | "native";

export interface PictureVariant {
  name: string;
  width: number;
  /** Explicit canvas height. When absent the height is width / targetRatio. */
  height?: number;
  /** Canvas aspect (width / height). Tall variants must stay inside 9:16 … 9:20. */
  targetRatio: number;
  quality: number;
  encoder: Encoder;
  target: TargetMode;
  kind: VariantKind;
}

export interface RenderedVariant {
  buf: Buffer;
  width: number;
  height: number;
  ratio: number;
  quality: number;
  encoder: Encoder;
  fill: "none" | "extend-lr" | "extend-tb" | "baileys-cover";
}

/** Ordered attempt list for one session. Same list for every source; the render adapts to the source. */
export function variantSequence(): PictureVariant[] {
  const v = (name: string, width: number, targetRatio: number, o: Partial<PictureVariant> = {}): PictureVariant => ({
    name, width, targetRatio, quality: 50, encoder: "sharp", target: "none", kind: "tall", ...o,
  });
  const list: PictureVariant[] = [
    v("D1 tall 405x720 9:16", 405, RATIO_9_16),
    v("D2 tall 360x640 9:16", 360, RATIO_9_16),
    v("D3 tall 320x640 9:18", 320, 9 / 18),
    v("D4 tall 288x640 9:20", 288, RATIO_9_20),
    v("D5 tall 607x1080 9:16 (height 1080)", 607, RATIO_9_16, { height: 1080 }),
    v("D6 tall 720x1280 9:16", 720, RATIO_9_16),
    v("D7 tall 720x1280 9:16 target=own-LID", 720, RATIO_9_16, { target: "own-lid" }),
    v("D8 tall 720x1280 9:16 jimp encoder", 720, RATIO_9_16, { encoder: "jimp" }),
    v("D10 square-fallback 1080x1080 edge-extend", 1080, 1, { kind: "square" }),
    v("D9 square-fallback 640x640 Baileys native (LAST RESORT, cover crop)", 640, 1, { kind: "native" }),
  ];
  return list.slice(0, MAX_PICTURE_ATTEMPTS);
}

export function variantDims(v: PictureVariant): { width: number; height: number } {
  if (v.kind === "native") return { width: 640, height: 640 };
  if (v.height) return { width: v.width, height: v.height };
  return { width: v.width, height: Math.round(v.width / v.targetRatio) };
}

/**
 * The iq node for a picture upload. Same shape as Baileys' updateProfilePicture:
 * to = S_WHATSAPP_NET, type set, xmlns w:profile:picture, one picture type=image node,
 * and a target attribute only when the target is not our own phone JID.
 */
export function pictureIq(image: Buffer, target?: string): BinaryNode {
  return {
    tag: "iq",
    attrs: { to: S_WHATSAPP_NET, type: "set", xmlns: "w:profile:picture", ...(target ? { target } : {}) },
    content: [{ tag: "picture", attrs: { type: "image" }, content: image }],
  };
}

/** Render one variant (not used for native). Edge-copy fill only; the image is never cropped or blurred. */
export async function renderVariant(input: Buffer, sourceRatio: number, v: PictureVariant): Promise<RenderedVariant> {
  if (v.kind === "native") throw new Error("native variant is sent through Baileys, not rendered here");
  const { width: cw, height: ch } = variantDims(v);
  const base = sharp(input).rotate();
  let working: Buffer;
  let fill: RenderedVariant["fill"] = "none";

  if (Math.abs(v.targetRatio - sourceRatio) < 1e-6) {
    working = await base.resize(cw, ch, { fit: "fill", kernel: "lanczos3" }).toBuffer();
  } else if (v.targetRatio > sourceRatio) {
    // Canvas is wider than the source: fit to height, extend left/right with edge pixels.
    fill = "extend-lr";
    const fitted = await base.resize({ height: ch, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dx = Math.max(0, cw - fitted.info.width);
    working = await sharp(fitted.data).extend({
      left: Math.floor(dx / 2), right: dx - Math.floor(dx / 2), top: 0, bottom: 0, extendWith: "copy",
    }).toBuffer();
  } else {
    // Canvas is taller than the source: fit to width, extend top/bottom with edge pixels.
    fill = "extend-tb";
    const fitted = await base.resize({ width: cw, kernel: "lanczos3" }).toBuffer({ resolveWithObject: true });
    const dy = Math.max(0, ch - fitted.info.height);
    working = await sharp(fitted.data).extend({
      top: Math.floor(dy / 2), bottom: dy - Math.floor(dy / 2), left: 0, right: 0, extendWith: "copy",
    }).toBuffer();
  }

  // Exact final size (rounding only), sRGB, metadata stripped, then the variant's JPEG encoder.
  const sized = await sharp(working).resize(cw, ch, { fit: "fill", kernel: "lanczos3" }).toColourspace("srgb").toBuffer();
  let buf: Buffer;
  if (v.encoder === "jimp") {
    const png = await sharp(sized).png().toBuffer();
    const img = await Jimp.read(png);
    buf = Buffer.from(await img.getBuffer("image/jpeg", { quality: v.quality }));
  } else {
    buf = await sharp(sized).jpeg({ quality: v.quality, progressive: false, chromaSubsampling: "4:2:0" }).toBuffer();
  }
  return { buf, width: cw, height: ch, ratio: cw / ch, quality: v.quality, encoder: v.encoder, fill };
}

/** True when a band ratio is inside 9:16 … 9:20 (small tolerance for rounding). */
export function inBand(ratio: number): boolean {
  return ratio >= RATIO_9_20 - 0.005 && ratio <= RATIO_9_16 + 0.005;
}
