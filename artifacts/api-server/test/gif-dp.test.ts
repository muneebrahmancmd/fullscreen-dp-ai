import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  GIF_MAX_BYTES,
  GifDpError,
  isGifBuffer,
  normaliseDelays,
  planFrames,
  processGifDp,
} from "../src/lib/gif-dp.js";
import { friendlyError, startLinkAttempt, type LinkSocket } from "../src/lib/whatsapp.js";

const FIX = path.join(process.cwd(), "test", "fixtures");
const fx = (name: string) => path.join(FIX, name);

// ── GIF processing (real sharp, real fixtures) ─────────────────────────────

test("isGifBuffer recognises GIF87a/GIF89a and rejects PNG", () => {
  assert.equal(isGifBuffer(fs.readFileSync(fx("anim-6s.gif"))), true);
  assert.equal(isGifBuffer(fs.readFileSync(fx("still.gif"))), true);
  assert.equal(isGifBuffer(fs.readFileSync(fx("still.png"))), false);
  assert.equal(isGifBuffer(Buffer.from("GIF8")), false);
});

test("normaliseDelays maps 0–19 ms (and missing values) to 100 ms like browsers do", () => {
  assert.deepEqual(normaliseDelays([0, 50, 10], 4), [100, 50, 100, 100]);
  assert.deepEqual(normaliseDelays(undefined, 2), [100, 100]);
});

test("planFrames keeps frames without exceeding the max and never returns zero frames", () => {
  // 100 + 1000 + 1000 + 1000 = 3100; adding the next 1000 would be 4100 > 4000
  assert.deepEqual(planFrames([100, 1000, 1000, 1000, 1000, 1000], 4000), { keep: 4, totalMs: 3100 });
  assert.deepEqual(planFrames([500, 500], 4000), { keep: 2, totalMs: 1000 });
  // a single frame longer than the max still produces one frame
  assert.deepEqual(planFrames([5000], 4000), { keep: 1, totalMs: 5000 });
});

test("processGifDp: 6 s source → 3–4 s, 9:16 (360x640), animated, frame order preserved", async () => {
  const r = await processGifDp(fx("anim-6s.gif"));
  assert.ok(r.durationMs >= 3000 && r.durationMs <= 4000, `duration ${r.durationMs}`);
  assert.equal(r.frames, 4);
  assert.equal(r.durationMs, 4000);
  assert.equal(r.sourceFrames, 6);
  assert.equal(r.sourceDurationMs, 6000);
  assert.equal(r.width, 360);
  assert.equal(r.height, 640);
  assert.ok(r.gif.length <= GIF_MAX_BYTES, "under the size cap");
  assert.ok(r.warnings.some((w) => /Trimmed from 6 frames/.test(w)), "trim is reported");

  const m = await sharp(r.gif, { animated: true }).metadata();
  assert.equal(m.format, "gif");
  assert.equal(m.pages, 4, "output really is multi-frame");
  assert.equal(m.pageHeight, 640);

  // Colours of frames 0..3 of the source are red, green, blue, yellow — in that order.
  const expected = [
    [255, 0, 0],
    [0, 128, 0],
    [0, 0, 255],
    [255, 255, 0],
  ];
  for (let p = 0; p < 4; p++) {
    const { data } = await sharp(r.gif, { animated: true, page: p })
      .extract({ left: 180, top: 320, width: 1, height: 1 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const got = [...data.subarray(0, 3)];
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(got[c]! - expected[p]![c]!) <= 40, `frame ${p} channel ${c}: got ${got}`);
    }
  }
});

test("processGifDp: preview is a 96x96 JPEG of the first frame", async () => {
  const r = await processGifDp(fx("anim-6s.gif"));
  assert.equal(r.preview[0], 0xff);
  assert.equal(r.preview[1], 0xd8);
  const m = await sharp(r.preview).metadata();
  assert.equal(m.width, 96);
  assert.equal(m.height, 96);
});

test("processGifDp: a wide source is letterboxed (black bars), never cropped", async () => {
  const r = await processGifDp(fx("wide-2s.gif"));
  assert.equal(r.width, 360);
  assert.equal(r.height, 640);
  // top-left corner is letterbox black; centre keeps the source colour (red on frame 0)
  const { data } = await sharp(r.gif, { animated: true, page: 0 }).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.subarray(0, 3)], [0, 0, 0]);
  const c = await sharp(r.gif, { animated: true, page: 0 }).extract({ left: 180, top: 320, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(c.data[0]! > 200 && c.data[2]! < 60, "centre is the red source frame");
});

test("processGifDp: a 2 s source is processed with a warning (target is 3–4 s)", async () => {
  const r = await processGifDp(fx("anim-2s.gif"));
  assert.equal(r.frames, 2);
  assert.ok(r.warnings.some((w) => /only 2\.0 s/.test(w)));
});

test("processGifDp: single-frame GIF is rejected with a clear message", async () => {
  await assert.rejects(processGifDp(fx("still.gif")), (e: unknown) => e instanceof GifDpError && /only one frame/.test((e as Error).message));
});

test("processGifDp: a PNG in GIF mode is rejected (not a GIF)", async () => {
  await assert.rejects(processGifDp(fx("still.png")), (e: unknown) => e instanceof GifDpError && /not a GIF/.test((e as Error).message));
});

test("friendlyError passes GIF validation messages through with a Try-again hint", () => {
  const msg = friendlyError(new GifDpError("This GIF has only one frame."));
  assert.match(msg, /only one frame/);
  assert.match(msg, /Try again/);
});

// ── GIF upload branch of the link flow (fake Baileys socket) ───────────────

class GifSock extends EventEmitter implements LinkSocket {
  ev = { on: (e: string, fn: (...a: any[]) => void) => this.on(e, fn) };
  user = { id: "923001234567:12@s.whatsapp.net" };
  authState = { creds: { registered: false } };
  queries: any[] = [];
  /** remove-companion-device acks (auto-unlink), kept apart from profile uploads */
  acks: any[] = [];
  queryError: Error | null = null;
  logoutCalls = 0;
  picCalls = 0;
  async requestPairingCode() {
    return "ABCD1234";
  }
  async updateProfilePicture() {
    this.picCalls++;
  }
  async sendMessage() {
    return {};
  }
  async query(node: Record<string, unknown>) {
    if ((node as any).attrs?.xmlns === "md") {
      this.acks.push(node);
      return {};
    }
    this.queries.push(node);
    if (this.queryError) throw this.queryError;
    return {};
  }
  async logout() {
    this.logoutCalls++;
    this.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
  }
  end() {}
}

function gifHarness() {
  const sent: { event: string; payload: any }[] = [];
  const io = {
    to() {
      return {
        emit(event: string, payload?: unknown) {
          sent.push({ event, payload });
        },
      };
    },
  };
  const socks: GifSock[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gif-auth-"));
  return {
    sent,
    socks,
    dir,
    io,
    opts(gif: Awaited<ReturnType<typeof processGifDp>>, extra: Record<string, unknown> = {}) {
      return {
        socketId: "sock-GIF",
        mode: "qr" as const,
        image: Buffer.alloc(0),
        gif,
        authDir: dir,
        io,
        makeSocket: () => {
          const s = new GifSock();
          socks.push(s);
          return s as unknown as LinkSocket;
        },
        loadAuth: async () => ({ state: {}, saveCreds: async () => {} }),
        startBudgetMs: 5000,
        approvalBudgetMs: 5000,
        tickMs: 60_000,
        sleep: async () => {},
        ...extra,
      } as any;
    },
    events: (name: string) => sent.filter((e) => e.event === name).map((e) => e.payload),
  };
}

test("GIF flow: uploads the animated GIF via the profile IQ (picture + preview), verifies, unlinks, reports animated", async () => {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const h = gifHarness();
  const a = startLinkAttempt(
    h.opts(gif, {
      verifyStoredPicture: async () => ({ animated: true, format: "gif", frames: 4 }),
    }),
  );
  await new Promise((r) => setTimeout(r, 5));
  const s = h.socks[0]!;
  s.authState.creds.registered = true;
  s.emit("connection.update", { connection: "open" });
  await a.done;

  assert.equal(s.queries.length, 1);
  const q = s.queries[0];
  assert.equal(q.attrs.xmlns, "w:profile:picture");
  assert.equal(q.attrs.type, "set");
  const [pic, prev] = q.content;
  assert.equal(pic.attrs.type, "image");
  assert.ok(Buffer.compare(pic.content, gif.gif) === 0, "the animated GIF bytes are sent unchanged");
  assert.equal(prev.attrs.type, "preview");
  assert.ok(Buffer.compare(prev.content, gif.preview) === 0);
  assert.equal(s.picCalls, 0, "GIF mode does not use the static updateProfilePicture path");
  assert.equal(s.acks.length, 1, "WhatsApp acknowledged remove-companion-device before logout");
  assert.equal(s.logoutCalls, 1, "device unlinked after success");

  const ok = h.events("success");
  assert.equal(ok.length, 1);
  assert.deepEqual(ok[0], { dpType: "gif", method: "gif", methodLabel: "animated GIF", animated: true, storedFormat: "gif", frames: 4, static: false });
});

test("GIF flow: if WhatsApp stores only a still frame, success says so (animated: false)", async () => {
  const gif = await processGifDp(fx("anim-2s.gif"));
  const h = gifHarness();
  const a = startLinkAttempt(
    h.opts(gif, { verifyStoredPicture: async () => ({ animated: false, format: "jpeg", frames: 1 }) }),
  );
  await new Promise((r) => setTimeout(r, 5));
  h.socks[0]!.authState.creds.registered = true;
  h.socks[0]!.emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(h.events("success")[0].animated, false);
  assert.equal(h.events("success")[0].storedFormat, "jpeg");
});

test("GIF flow: WhatsApp refusing every route fails clearly (ladder walked, no raw code) and still unlinks", async () => {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const h = gifHarness();
  const a = startLinkAttempt(h.opts(gif));
  await new Promise((r) => setTimeout(r, 5));
  const s = h.socks[0]!;
  s.authState.creds.registered = true;
  s.queryError = new Error("not-acceptable");
  s.emit("connection.update", { connection: "open" });
  await assert.rejects(a.done, (e: unknown) => (e as { kind?: string }).kind === "profile_failed" && /did not accept any GIF-based picture/.test((e as Error).message));
  // gif(1) + webp 540/360 (2) + frame cycle 1080/405 first frame (2) + static 1080/405 (2): each refused once, never retried
  assert.equal(s.queries.length, 7, "each route tried once; not-acceptable is not retried with the same bytes");
  assert.equal(s.logoutCalls, 1, "device unlinked on failure");
});

test("GIF flow: transient upload failure is retried", async () => {
  const gif = await processGifDp(fx("anim-2s.gif"));
  const h = gifHarness();
  const a = startLinkAttempt(h.opts(gif, { verifyStoredPicture: async () => ({ animated: null, format: "unknown", frames: 0 }) }));
  await new Promise((r) => setTimeout(r, 5));
  const s = h.socks[0]!;
  s.authState.creds.registered = true;
  let calls = 0;
  s.query = async (node: Record<string, unknown>) => {
    if ((node as any).attrs?.xmlns === "md") {
      s.acks.push(node);
      return {};
    }
    calls++;
    if (calls < 2) throw new Error("timed out");
    s.queries.push(node);
    return {};
  };
  s.emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(calls, 2);
  assert.equal(h.events("success")[0].animated, null);
});
