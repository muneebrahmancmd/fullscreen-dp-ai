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
  constructor(private respond: (n: number, s: RouteSock) => Resp) {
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

let currentAttempt: { cancel(): Promise<void> } | undefined;

async function run(respond: (n: number, s: RouteSock) => Resp, extra: Record<string, unknown> = {}) {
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
      sock = new RouteSock(respond);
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

// ── Sampling and frame extraction (pure / real sharp) ──────────────────────

test("sampledIndices: at most 4 frames, evenly spread, first and last included", () => {
  assert.deepEqual(sampledIndices(40, 4), [0, 13, 26, 39]);
  assert.deepEqual(sampledIndices(4, 4), [0, 1, 2, 3]);
  assert.deepEqual(sampledIndices(2, 4), [0, 1]);
  assert.deepEqual(sampledIndices(1, 4), [0]);
  assert.deepEqual(sampledIndices(6, 4), [0, 2, 3, 5]);
  assert.equal(sampledIndices(100, 4).length, 4);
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

// ── Ladder behaviour ───────────────────────────────────────────────────────

test("live-refused routes are skipped: only JPEG frames are sent, 405x720, max 4, then auto-unlink", async () => {
  const { sock, sent, outcome, sleeps } = await run(() => "ok");
  assert.equal(outcome.ok, true);
  assert.deepEqual(sock.uploads.map((u) => u.kind), ["jpeg", "jpeg", "jpeg", "jpeg"], "no GIF or WebP upload");
  assert.equal(await sizeOf(sock.uploads[0]!.bytes), "405x720");
  const s = successOf(sent);
  assert.equal(s.method, "frame-cycle");
  assert.equal(s.framesAccepted, 4);
  assert.equal(s.framesTotal, 4);
  assert.equal(s.partial, false);
  assert.equal(sleeps.filter((ms) => ms === 2000).length, 3, "at least 2000 ms between DP changes");
  assert.equal(sock.acks, 1, "WhatsApp acknowledged remove-companion-device");
  assert.equal(sock.logoutCalls, 1, "auto-unlink after success");
});

test("frames are uploaded in GIF order and the picture rests on the last frame (no 5th DP change)", async () => {
  const { sock } = await run(() => "ok");
  const colours: string[] = [];
  for (const u of sock.uploads) colours.push(await colourOf(u.bytes));
  assert.deepEqual(colours, ["red", "green", "blue", "yellow"]);
});

test("rate-overlimit after accepted frames = SUCCESS (partial), not a failure; no rapid retry; unlink", async () => {
  const { sock, sent, outcome } = await run((n) => (n <= 2 ? "ok" : "rate-overlimit"));
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 3, "frame 3 is not retried and no static upload follows");
  const s = successOf(sent);
  assert.equal(s.method, "frame-cycle");
  assert.equal(s.partial, true);
  assert.equal(s.framesAccepted, 2);
  assert.equal(s.framesTotal, 4);
  assert.equal(sock.logoutCalls, 1, "auto-unlink after partial success");
});

test("rate-overlimit with 0 accepted: back off once (10 s), then static fallback", async () => {
  const { sock, sent, sleeps, outcome } = await run((n) => (n === 1 ? "rate-overlimit" : "ok"));
  assert.equal(outcome.ok, true);
  assert.equal(sleeps.includes(10_000), true, "one 10 s backoff");
  assert.equal(sock.uploads.length, 2);
  assert.equal(await sizeOf(sock.uploads[1]!.bytes), "405x720");
  const s = successOf(sent);
  assert.equal(s.method, "static-fallback");
  assert.equal(s.static, true, "static is said out loud");
  assert.equal(sock.logoutCalls, 1);
});

test("rate-overlimit again on the static try: clear failure, no further uploads, still unlinked", async () => {
  const { sock, sent, outcome } = await run(() => "rate-overlimit");
  assert.equal(outcome.ok, false);
  assert.equal(sock.uploads.length, 2, "one frame try, one static try, nothing more");
  assert.equal(events(sent, "success").length, 0);
  assert.equal(sock.logoutCalls, 1);
});

test("a hung upload times out and the ladder moves on (no hang)", async () => {
  const { sock, sent, outcome } = await run((n) => (n === 1 ? "hang" : "ok"));
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 2, "timed-out frame 1 → static fallback");
  assert.equal(successOf(sent).method, "static-fallback");
  assert.equal(sock.logoutCalls, 1);
});

test("transient upload error is retried with backoff, then the next frame is sent", async () => {
  const { sock, sent, sleeps, outcome } = await run((n) => (n === 1 ? "error" : "ok"));
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 5, "frame 1 retried once");
  assert.equal(sleeps.includes(1200), true, "retry backoff");
  assert.equal(successOf(sent).framesAccepted, 4);
});

test("progress is emitted on every attempt: 65, 70, 75, 80, 85, 90, 100 (never stuck)", async () => {
  const { sent } = await run(() => "ok");
  const pct = events(sent, "progress").map((p) => p.percent);
  assert.deepEqual(pct, [65, 70, 75, 80, 85, 90, 100]);
  for (const p of events(sent, "progress")) assert.ok(typeof p.message === "string" && p.message.length > 0);
});

test("cancel during the ladder: no further uploads, no success, no fallback", async () => {
  const { sock, sent, outcome } = await run((n) => {
    if (n === 1) void currentAttempt!.cancel();
    return "ok";
  });
  assert.equal(outcome.ok, false);
  assert.equal(sock.uploads.length, 1, "nothing is sent after cancel");
  assert.equal(events(sent, "success").length, 0);
});

test("socket closes during the ladder: stop at once, no retries on the closed socket, no static fallback", async () => {
  const { sock, sent, outcome } = await run((n, s) => {
    if (n === 1) {
      s.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 428 } } } });
      return "closed";
    }
    return "ok";
  });
  assert.equal(outcome.ok, false);
  assert.equal(sock.uploads.length, 1, "no retry, no static try after the socket closed");
  assert.equal(events(sent, "success").length, 0);
  assert.equal((outcome as { err: { kind?: string } }).err.kind, "disconnected");
});

test("ladder budget reached before any frame: falls through to the static frame, no hang", async () => {
  const { sock, outcome } = await run(() => "ok", { gifLadderBudgetMs: 0 });
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 1);
});

test("every route refused: clear message without the raw code, device still unlinked", async () => {
  const { sock, sent, outcome } = await run(() => "not-acceptable");
  assert.equal(outcome.ok, false);
  const err = (outcome as { err: unknown }).err;
  assert.equal((err as { kind?: string }).kind, "profile_failed");
  const msg = friendlyError(err);
  assert.equal(/not-acceptable/.test(msg), false, "the raw WhatsApp code is not shown to the user");
  assert.ok(msg.includes("did not accept any GIF-based picture"));
  assert.equal(events(sent, "success").length, 0);
  assert.equal(sock.logoutCalls, 1);
});
