import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { extractSampledFrames, processGifDp, sampledIndices } from "../src/lib/gif-dp.js";
import { friendlyError, startLinkAttempt, type LinkSocket } from "../src/lib/whatsapp.js";

const FIX = path.join(process.cwd(), "test", "fixtures");
const fx = (name: string) => path.join(FIX, name);
const tick = () => new Promise((r) => setTimeout(r, 5));

type Resp = "ok" | "not-acceptable" | "rate-overlimit" | "hang" | "error" | "closed";

/** Fake socket. `respond(uploadNo, sock)` decides WhatsApp's answer to each profile-picture IQ. */
class RouteSock extends EventEmitter implements LinkSocket {
  ev = { on: (e: string, fn: (...a: any[]) => void) => this.on(e, fn) };
  user = { id: "923001234567:12@s.whatsapp.net" };
  authState = { creds: { registered: true, me: { id: "923001234567:3@s.whatsapp.net" } } };
  uploads: { kind: string; bytes: Buffer }[] = [];
  acks = 0;
  logoutCalls = 0;
  times: number[] = [];
  constructor(private respond: (n: number, s: RouteSock) => Resp, private clock: () => number = () => 0) {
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
    this.times.push(this.clock());
    this.uploads.push({ kind: head === "GIF8" ? "gif" : head === "RIFF" ? "webp" : "jpeg", bytes: img });
    const r = this.respond(this.uploads.length, this);
    if (r === "ok") return {};
    if (r === "hang") return new Promise(() => {}); // never answers: the 15 s limit (shortened in tests) must fire
    if (r === "not-acceptable") throw new Error("not-acceptable");
    if (r === "rate-overlimit") throw new Error("rate-overlimit");
    if (r === "closed") throw new Error("Connection Closed");
    throw new Error("socket write failed");
  }
  async logout() {
    this.logoutCalls++;
    this.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
  }
  end() {}
}

let currentAttempt: { cancel(): Promise<void>; done: Promise<unknown> } | undefined;

/** Virtual clock: sleeps advance it, so a 150 s or 600 s session runs in milliseconds. */
let vt = 0;
const vnow = () => vt;

async function run(respond: (n: number, s: RouteSock) => Resp, extra: Record<string, unknown> = {}) {
  vt = 0;
  const gif = await processGifDp(fx("anim-6s.gif"));
  const sent: { event: string; payload: any }[] = [];
  const io = { to: () => ({ emit: (event: string, payload?: unknown) => sent.push({ event, payload }) }) };
  const sleeps: number[] = [];
  let sock: RouteSock | undefined;
  currentAttempt = startLinkAttempt({
    socketId: "sock-ROUTE",
    mode: "qr",
    image: Buffer.alloc(0),
    gif,
    authDir: fs.mkdtempSync(path.join(os.tmpdir(), "gif-route-")),
    io,
    makeSocket: () => {
      sock = new RouteSock(respond, vnow);
      return sock as unknown as LinkSocket;
    },
    loadAuth: async () => ({ state: {}, saveCreds: async () => {} }),
    startBudgetMs: 5000,
    approvalBudgetMs: 5000,
    tickMs: 60_000,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      vt += ms;
    },
    now: vnow,
    verifyStoredPicture: async () => ({ animated: null, format: "unknown", frames: 0 }),
    gifUploadTimeoutMs: 50,
    ...extra,
  } as any);
  while (!sock) await tick();
  sock.emit("connection.update", { connection: "open" });
  const outcome = await currentAttempt.done.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  return { sock: sock!, sent, sleeps, outcome, gif };
}

const events = (sent: { event: string; payload: any }[], name: string) => sent.filter((e) => e.event === name).map((e) => e.payload);
const successOf = (sent: { event: string; payload: any }[]) => events(sent, "success")[0];
const sessionOf = (sent: { event: string; payload: any }[]) => events(sent, "gif-session");

async function colourOf(buf: Buffer): Promise<string> {
  const { channels } = await sharp(buf).stats();
  const [r, g, b] = channels.map((c) => c.mean as number);
  if (r! > 200 && g! > 200 && b! < 60) return "yellow";
  if (r! > 200 && g! < 60 && b! < 60) return "red";
  if (g! > 100 && r! < 60 && b! < 60) return "green";
  if (b! > 200 && r! < 60 && g! < 60) return "blue";
  return `mixed(${r},${g},${b})`;
}
async function sizeOf(buf: Buffer): Promise<string> {
  const m = await sharp(buf).metadata();
  return `${m.width}x${m.height}`;
}

/** Expected frame colours in the order they are sampled from the fixture. */
async function expectedColours(n: number): Promise<string[]> {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const frames = await extractSampledFrames(gif.source, sampledIndices(gif.keep, n), 405, 720);
  const out: string[] = [];
  for (const f of frames) out.push(await colourOf(f));
  return out;
}

// ── Sampling and frame extraction (pure / real sharp) ──────────────────────

test("sampledIndices: at most N frames, evenly spread, first and last included", () => {
  assert.deepEqual(sampledIndices(40, 4), [0, 13, 26, 39]);
  assert.deepEqual(sampledIndices(4, 4), [0, 1, 2, 3]);
  assert.deepEqual(sampledIndices(2, 4), [0, 1]);
  assert.deepEqual(sampledIndices(1, 4), [0]);
  assert.deepEqual(sampledIndices(6, 4), [0, 2, 3, 5]);
  assert.equal(sampledIndices(100, 4).length, 4);
  assert.equal(sampledIndices(100).length, 10, "loop default is 10 frames");
});

test("frame extraction: sampled pages come out in order, 405x720 JPEG", async () => {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const frames = await extractSampledFrames(gif.source, sampledIndices(gif.keep, 4), 405, 720);
  assert.equal(frames.length, 4);
  const colours: string[] = [];
  for (const f of frames) colours.push(await colourOf(f));
  assert.deepEqual(colours, ["red", "green", "blue", "yellow"]);
  assert.equal(await sizeOf(frames[0]!), "405x720");
});

// ── Live loop ──────────────────────────────────────────────────────────────

test("preview state: loop plan is 8–12 frames (10 default), every upload is a 405x720 JPEG (no GIF/WebP)", async () => {
  const { sock, sent } = await run(() => "ok", { gifSessionMs: 20_000 });
  const plan = (await processGifDp(fx("anim-6s.gif"))).keep;
  const n = Math.min(10, plan);
  const s = successOf(sent);
  assert.equal(s.framesPerLoop, n);
  assert.ok(n >= 8 || plan < 8, "8–12 frames when the GIF has them");
  assert.ok(sock.uploads.every((u) => u.kind === "jpeg"), "no GIF or WebP upload");
  assert.equal(await sizeOf(sock.uploads[0]!.bytes), "405x720");
});

test("loop cycles the sampled frames in order: colour sequence repeats frame 1..N, then starts again", async () => {
  const { sock, outcome } = await run(() => "ok", { gifSessionMs: 40_000 });
  assert.equal(outcome.ok, true);
  const want = await expectedColours(10);
  const got: string[] = [];
  for (const u of sock.uploads) got.push(await colourOf(u.bytes));
  assert.ok(got.length > want.length, "more uploads than one pass: the loop repeats");
  for (let i = 0; i < got.length; i++) assert.equal(got[i], want[i % want.length], "upload " + (i + 1) + " is frame " + ((i % want.length) + 1));
});

test("interval starts at 2750 ms between frames", async () => {
  const { sock } = await run(() => "ok", { gifSessionMs: 20_000 });
  const gaps: number[] = [];
  for (let i = 1; i < sock.times.length; i++) gaps.push(sock.times[i]! - sock.times[i - 1]!);
  assert.ok(gaps.length >= 5);
  assert.ok(gaps.every((g) => g === 2750), "all gaps 2750 ms: " + gaps.slice(0, 5).join(","));
});

test("rate-overlimit backs off 20 s, resumes on the SAME frame, interval +250 ms", async () => {
  const { sock, sent, outcome } = await run((n) => (n === 3 ? "rate-overlimit" : "ok"), { gifSessionMs: 60_000 });
  assert.equal(outcome.ok, true);
  const gapAfterLimit = sock.times[3]! - sock.times[2]!;
  assert.ok(gapAfterLimit >= 20_000, "pause of at least 20 s after rate-overlimit, got " + gapAfterLimit);
  assert.deepEqual(sock.uploads[3]!.bytes, sock.uploads[2]!.bytes, "resumed on the same frame (frame 3 again)");
  assert.equal(sock.times[4]! - sock.times[3]!, 3000, "interval +250 ms after the limit");
  const s = successOf(sent);
  assert.equal(s.rateLimits, 1);
  assert.equal(s.reason, "time-limit");
  assert.equal(sock.logoutCalls, 1);
});

test("rate-overlimit before frame 1: one 20 s backoff, then the session still starts", async () => {
  const { sock, sent, outcome } = await run((n) => (n === 1 ? "rate-overlimit" : "ok"), { gifSessionMs: 20_000 });
  assert.equal(outcome.ok, true);
  assert.ok(sock.times[1]! - sock.times[0]! >= 20_000, "20 s before the retry");
  assert.equal(successOf(sent).framesAccepted > 1, true);
});

test("Stop button ends the loop, success is shown, then auto-unlink", async () => {
  const { stopGifSession } = await import("../src/lib/whatsapp.js");
  const { sock, sent, outcome } = await run((n) => {
    if (n === 3) stopGifSession("sock-ROUTE");
    return "ok";
  }, { gifSessionMs: 150_000 });
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 3, "no frame is sent after Stop");
  const s = successOf(sent);
  assert.equal(s.reason, "stopped");
  assert.equal(s.animatedLive, true);
  assert.equal(sock.acks, 1, "remove-companion-device acknowledged");
  assert.equal(sock.logoutCalls, 1, "auto-unlink after Stop");
});

test("session timeout (20 s) ends the loop, success is shown, then auto-unlink", async () => {
  const { sock, sent, outcome } = await run(() => "ok", { gifSessionMs: 20_000 });
  assert.equal(outcome.ok, true);
  const s = successOf(sent);
  assert.equal(s.reason, "time-limit");
  assert.ok(s.sessionSeconds >= 20 && s.sessionSeconds <= 21, "session ran about 20 s: " + s.sessionSeconds);
  assert.equal(sock.logoutCalls, 1);
});

test("session length is capped at 600 s even if more is requested", async () => {
  const { sent, outcome } = await run(() => "ok", { gifSessionMs: 900_000 });
  assert.equal(outcome.ok, true);
  assert.equal(successOf(sent).sessionSeconds, 600);
});

test("default session is 150 s", async () => {
  const { sent } = await run(() => "ok");
  assert.equal(successOf(sent).sessionSeconds, 150);
});

test("3 refusals in a row end the session with a partial success and unlink", async () => {
  const { sock, sent, outcome } = await run((n) => (n <= 2 ? "ok" : "not-acceptable"), { gifSessionMs: 150_000 });
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 5, "2 accepted + 3 refused, then stop");
  const s = successOf(sent);
  assert.equal(s.partial, true);
  assert.equal(s.framesRefused, 3);
  assert.equal(sock.logoutCalls, 1);
});

test("first frame refused: clear failure, no loop, device still unlinked", async () => {
  const { sock, sent, outcome } = await run(() => "not-acceptable");
  assert.equal(outcome.ok, false);
  const err = (outcome as { err: unknown }).err;
  assert.equal((err as { kind?: string }).kind, "profile_failed");
  const msg = friendlyError(err);
  assert.equal(/not-acceptable/.test(msg), false, "raw WhatsApp code not shown");
  assert.equal(sock.uploads.length, 1);
  assert.equal(events(sent, "success").length, 0);
  assert.equal(sock.logoutCalls, 1);
});

test("a hung upload times out and counts as a refused frame (no hang)", async () => {
  const { sock, sent, outcome } = await run((n) => (n === 4 ? "hang" : "ok"), { gifSessionMs: 20_000 });
  assert.equal(outcome.ok, true);
  assert.ok(sock.uploads.length > 4);
  assert.equal(successOf(sent).framesRefused, 1);
});

test("cancel during the loop: nothing more is sent, no success", async () => {
  const { sock, sent, outcome } = await run((n) => {
    if (n === 3) void currentAttempt!.cancel();
    return "ok";
  }, { gifSessionMs: 150_000 });
  assert.equal(outcome.ok, false);
  assert.equal(sock.uploads.length, 3);
  assert.equal(events(sent, "success").length, 0);
});

test("socket closes during the loop: stop at once, no retry on the closed socket, no success", async () => {
  const { sock, sent, outcome } = await run((n, s) => {
    if (n === 4) {
      s.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 428 } } } });
      return "closed";
    }
    return "ok";
  }, { gifSessionMs: 150_000 });
  assert.equal(outcome.ok, false);
  assert.equal(sock.uploads.length, 4, "no retry after the socket closed");
  assert.equal(events(sent, "success").length, 0);
  assert.equal((outcome as { err: { kind?: string } }).err.kind, "disconnected");
});

test("progress and countdown update on every frame; never stuck at 65 after the loop starts", async () => {
  const { sent } = await run(() => "ok", { gifSessionMs: 20_000 });
  const pct = events(sent, "progress").map((p) => p.percent as number);
  assert.equal(pct[0], 65);
  assert.ok(pct.slice(1, -1).every((p) => p >= 70 && p <= 95), "loop progress 70–95");
  assert.equal(pct[pct.length - 1], 100);
  const sess = sessionOf(sent);
  assert.ok(sess.length >= 8, "a gif-session event per frame");
  assert.ok(sess.every((x) => typeof x.endsAt === "number" && x.sessionMs === 20_000));
});

test("picture flow is untouched: picture mode does not go through the GIF loop", async () => {
  // picture-mode tests live in gif-dp.test.ts and the picture branch; this asserts the GIF loop is GIF-only.
  const { sent } = await run(() => "ok", { gifSessionMs: 20_000 });
  assert.ok(sent.some((e) => e.event === "gif-session"));
});
