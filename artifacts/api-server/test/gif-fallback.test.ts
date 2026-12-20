import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { buildAnimatedWebp, extractFrameJpegs, frameIntervalMs, processGifDp } from "../src/lib/gif-dp.js";
import { friendlyError, startLinkAttempt, type LinkSocket } from "../src/lib/whatsapp.js";

const FIX = path.join(process.cwd(), "test", "fixtures");
const fx = (name: string) => path.join(FIX, name);
const tick = () => new Promise((r) => setTimeout(r, 5));

/** Fake socket: every profile-picture IQ is recorded; `accept(uploadNo, kind)` decides WhatsApp's answer. */
class RouteSock extends EventEmitter implements LinkSocket {
  ev = { on: (e: string, fn: (...a: any[]) => void) => this.on(e, fn) };
  user = { id: "923001234567:12@s.whatsapp.net" };
  authState = { creds: { registered: true, me: { id: "923001234567:3@s.whatsapp.net" } } };
  uploads: { kind: string; bytes: Buffer }[] = [];
  acks = 0;
  logoutCalls = 0;
  constructor(private accept: (uploadNo: number, kind: string) => boolean) {
    super();
  }
  async requestPairingCode() {
    return "ABCD1234";
  }
  async updateProfilePicture() {
    throw new Error("static updateProfilePicture path must not run in GIF mode");
  }
  async sendMessage() {
    return {};
  }
  async query(node: any) {
    if (node.attrs?.xmlns === "md") {
      this.acks++;
      return {};
    }
    const img: Buffer = node.content.find((c: any) => c.attrs.type === "image").content;
    const head = img.subarray(0, 4).toString("latin1");
    const kind = head === "GIF8" ? "gif" : head === "RIFF" ? "webp" : "jpeg";
    this.uploads.push({ kind, bytes: img });
    if (!this.accept(this.uploads.length, kind)) throw new Error("not-acceptable");
    return {};
  }
  async logout() {
    this.logoutCalls++;
    this.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
  }
  end() {}
}

async function runGif(accept: (uploadNo: number, kind: string) => boolean) {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const sent: { event: string; payload: any }[] = [];
  const io = { to: () => ({ emit: (event: string, payload?: unknown) => sent.push({ event, payload }) }) };
  const sleeps: number[] = [];
  let sock: RouteSock | undefined;
  const a = startLinkAttempt({
    socketId: "sock-ROUTE",
    mode: "qr",
    image: Buffer.alloc(0),
    gif,
    authDir: fs.mkdtempSync(path.join(os.tmpdir(), "gif-route-")),
    io,
    makeSocket: () => {
      sock = new RouteSock(accept);
      return sock as unknown as LinkSocket;
    },
    loadAuth: async () => ({ state: {}, saveCreds: async () => {} }),
    startBudgetMs: 5000,
    approvalBudgetMs: 5000,
    tickMs: 60_000,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    verifyStoredPicture: async () => ({ animated: null, format: "unknown", frames: 0 }),
  } as any);
  while (!sock) await tick();
  sock.emit("connection.update", { connection: "open" });
  const outcome = await a.done.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  return { sock: sock!, sent, sleeps, outcome, gif };
}

const successOf = (sent: { event: string; payload: any }[]) => sent.find((e) => e.event === "success")?.payload;

/** Dominant colour of a solid-colour test frame. */
async function colourOf(buf: Buffer): Promise<string> {
  const { channels } = await sharp(buf).stats();
  const [r, g, b] = channels.map((c) => c.mean);
  if (r! > 200 && g! > 200 && b! < 60) return "yellow";
  if (r! > 200 && g! < 60 && b! < 60) return "red";
  if (g! > 100 && r! < 60 && b! < 60) return "green";
  if (b! > 200 && r! < 60 && g! < 60) return "blue";
  if (r! > 200 && g! < 60 && b! > 200) return "magenta";
  return `mixed(${r},${g},${b})`;
}

test("ladder order: the animated GIF is tried first and, when accepted, nothing else is uploaded", async () => {
  const { sock, sent, outcome } = await runGif(() => true);
  assert.equal(outcome.ok, true);
  assert.deepEqual(sock.uploads.map((u) => u.kind), ["gif"]);
  assert.equal(successOf(sent).method, "gif");
  assert.equal(sock.acks, 1, "WhatsApp acknowledged remove-companion-device");
  assert.equal(sock.logoutCalls, 1, "auto-unlink after the accepted GIF");
});

test("not-acceptable on the GIF triggers animated WebP, which is accepted", async () => {
  const { sock, sent, outcome } = await runGif((_, kind) => kind !== "gif");
  assert.equal(outcome.ok, true);
  assert.deepEqual(sock.uploads.map((u) => u.kind), ["gif", "webp"]);
  const webp = await sharp(sock.uploads[1]!.bytes, { animated: true }).metadata();
  assert.equal(webp.pages, 4, "animated WebP keeps the 4 kept frames");
  assert.equal(successOf(sent).method, "animated-webp");
  assert.equal(sock.logoutCalls, 1);
});

test("WebP refused at both sizes → frame cycling: 4 frames in GIF order, one pass, back to frame 1, then unlink", async () => {
  const { sock, sent, sleeps, outcome } = await runGif((_, kind) => kind === "jpeg");
  assert.equal(outcome.ok, true);
  assert.deepEqual(sock.uploads.map((u) => u.kind), ["gif", "webp", "webp", "jpeg", "jpeg", "jpeg", "jpeg", "jpeg"]);
  const frames = sock.uploads.slice(3);
  const colours: string[] = [];
  for (const f of frames) colours.push(await colourOf(f.bytes));
  assert.deepEqual(colours, ["red", "green", "blue", "yellow", "red"], "frames in GIF order, then frame 1 again");
  const m = await sharp(frames[0]!.bytes).metadata();
  assert.equal(`${m.width}x${m.height}`, "1080x1920", "HD 9:16 frames");
  assert.equal(sleeps.filter((ms) => ms === 1000).length, 4, "one interval per frame change (GIF delay 1000 ms)");
  const s = successOf(sent);
  assert.equal(s.method, "frame-cycle");
  assert.equal(s.frames, 4);
  assert.equal(sock.acks, 1);
  assert.equal(sock.logoutCalls, 1, "auto-unlink after frame cycling");
});

test("frame cycling falls to the 405x720 size when 1080x1920 is refused on the first frame", async () => {
  // upload 1 GIF, 2-3 WebP, 4 JPEG 1080 frame 1 (refused), 5-8 JPEG 405 frames, 9 frame 1 again
  const { sock, outcome } = await runGif((n, kind) => kind === "jpeg" && n !== 4);
  assert.equal(outcome.ok, true);
  const first405 = await sharp(sock.uploads[4]!.bytes).metadata();
  assert.equal(`${first405.width}x${first405.height}`, "405x720");
  assert.equal(sock.uploads.length, 9);
});

test("every animated route refused → static fallback: one best frame, reported as static", async () => {
  // upload 6 is the static frame at 1080x1920; everything before it is refused
  const { sock, sent, outcome } = await runGif((n) => n === 6);
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 6);
  const m = await sharp(sock.uploads[5]!.bytes).metadata();
  assert.equal(`${m.width}x${m.height}`, "1080x1920");
  const s = successOf(sent);
  assert.equal(s.method, "static-fallback");
  assert.equal(s.static, true, "static is said out loud, never silent");
  assert.equal(sock.logoutCalls, 1, "auto-unlink after static fallback");
  assert.equal(sock.acks, 1);
});

test("every route refused → clear error, no raw not-acceptable, device still unlinked", async () => {
  const { sock, sent, outcome } = await runGif(() => false);
  assert.equal(outcome.ok, false);
  const err = (outcome as { err: unknown }).err;
  assert.equal((err as { kind?: string }).kind, "profile_failed");
  const msg = friendlyError(err);
  assert.equal(/not-acceptable/.test(msg), false, "the raw WhatsApp code is not shown to the user");
  assert.ok(msg.includes("did not accept any GIF-based picture"));
  assert.equal(sent.some((e) => e.event === "success"), false);
  assert.equal(sock.logoutCalls, 1, "auto-unlink on total failure");
});

test("frame extraction: one JPEG per kept frame, GIF order, 9:16", async () => {
  const gif = await processGifDp(fx("anim-6s.gif"));
  assert.equal(gif.keep, 4);
  assert.equal(gif.keptDelays.length, 4);
  const frames = await extractFrameJpegs(gif.source, gif.keep, 1080, 1920);
  assert.equal(frames.length, 4);
  const colours: string[] = [];
  for (const f of frames) colours.push(await colourOf(f));
  assert.deepEqual(colours, ["red", "green", "blue", "yellow"]);
  const webp = await buildAnimatedWebp(gif.source, gif.keep, gif.keptDelays, 540, 960);
  assert.equal((await sharp(webp, { animated: true }).metadata()).pages, 4);
});

test("frame interval is the GIF delay clamped to 700–1000 ms", () => {
  assert.equal(frameIntervalMs(500), 700);
  assert.equal(frameIntervalMs(850), 850);
  assert.equal(frameIntervalMs(1000), 1000);
  assert.equal(frameIntervalMs(2500), 1000);
});
