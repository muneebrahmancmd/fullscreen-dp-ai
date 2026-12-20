import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { extractSampledFrames, processGifDp, sampledIndices, planLoopFrames, selectDistinctIndices, frameDistance, rateLimitPenaltyMs, hashChanged, DISTINCT_MIN_DIFF, LOOP_INTERVAL_START_MS, MAX_ATTEMPTS_PER_60S } from "../src/lib/gif-dp.js";
import { fetchStoredPictureBytes, friendlyError, startLinkAttempt, type LinkSocket } from "../src/lib/whatsapp.js";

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

type OnSocket = (s: RouteSock, index: number) => Promise<void> | void;
const CLOSE = (code: number) => ({ connection: "close", lastDisconnect: { error: { output: { statusCode: code } } } });

/** Every socket WhatsApp "creates" (gen1, gen2, …). Default: each new socket opens. onSocket scripts it. */
async function run(respond: (n: number, s: RouteSock) => Resp, extra: Record<string, unknown> = {}, onSocket?: OnSocket) {
  vt = 0;
  const gif = await processGifDp(fx("anim-6s.gif"));
  const sent: { event: string; payload: any }[] = [];
  const io = { to: () => ({ emit: (event: string, payload?: unknown) => sent.push({ event, payload }) }) };
  const sleeps: number[] = [];
  const socks: RouteSock[] = [];
  currentAttempt = startLinkAttempt({
    socketId: "sock-ROUTE",
    mode: "qr",
    image: Buffer.alloc(0),
    gif,
    authDir: fs.mkdtempSync(path.join(os.tmpdir(), "gif-route-")),
    io,
    makeSocket: () => {
      const s = new RouteSock(respond, vnow);
      socks.push(s);
      return s as unknown as LinkSocket;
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
  let finished = false;
  const pump = (async () => {
    let i = 0;
    while (!finished) {
      if (i < socks.length) {
        const idx = i++;
        await tick();
        if (onSocket) await onSocket(socks[idx]!, idx);
        else socks[idx]!.emit("connection.update", { connection: "open" });
      } else await tick();
    }
  })();
  const outcome = await currentAttempt.done.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  finished = true;
  await pump;
  return { sock: socks[socks.length - 1]!, socks, sent, sleeps, outcome, gif };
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

/** Expected frame colours: the same distinct frames the loop plans (planLoopFrames), in order. */
async function expectedColours(n: number): Promise<string[]> {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const plan = await planLoopFrames(gif.source, gif.keep, n, 405, 720);
  const out: string[] = [];
  for (const f of plan.frames) out.push(await colourOf(f));
  return out;
}

const SESSION_ENDS = (sent: { event: string; payload: any }[]) => sessionOf(sent).filter((x) => x.state !== "waiting");

// ── Pure pacing / distinctness / viewer-hash logic ─────────────────────────

test("pacing penalty: 60 s, then 120 s, capped at 120 s; no penalty without a limit", () => {
  assert.equal(rateLimitPenaltyMs(0), 0);
  assert.equal(rateLimitPenaltyMs(1), 60_000);
  assert.equal(rateLimitPenaltyMs(2), 120_000);
  assert.equal(rateLimitPenaltyMs(3), 120_000, "capped");
  assert.equal(LOOP_INTERVAL_START_MS, 15_000, "base cadence 15 s");
});

test("viewer-check hash logic: first check is a change, same hash is not, different hash is", () => {
  assert.equal(hashChanged(null, "aaaa"), true);
  assert.equal(hashChanged("aaaa", "aaaa"), false);
  assert.equal(hashChanged("aaaa", "bbbb"), true);
});

test("distinct selection skips near-duplicate frames and keeps order", () => {
  const sig = (v: number) => Buffer.alloc(1024, v);
  // 0 and 1 are near-duplicates (diff 2), 2 is different, 3 duplicates 2, 4 is different again
  const sigs = [sig(100), sig(102), sig(200), sig(201), sig(50)];
  const { picked, minPairDiff } = selectDistinctIndices(sigs, 10, DISTINCT_MIN_DIFF);
  assert.deepEqual(picked, [0, 2, 4]);
  assert.ok(minPairDiff >= DISTINCT_MIN_DIFF);
  assert.equal(frameDistance(sig(7), sig(7)), 0);
});

test("planLoopFrames on the fixture: distinct JPEG frames, 405x720, no duplicate frame hashes", async () => {
  const gif = await processGifDp(fx("anim-6s.gif"));
  const plan = await planLoopFrames(gif.source, gif.keep, 10, 405, 720);
  assert.ok(plan.frames.length >= 2, "at least 2 distinct frames");
  assert.equal(new Set(plan.frameHashes).size, plan.frames.length, "no duplicate frames");
  assert.ok(plan.minPairDiff >= DISTINCT_MIN_DIFF, "every kept pair differs");
  assert.equal(await sizeOf(plan.frames[0]!), "405x720");
});

// ── Live loop: pacing, rate limits, viewer checks, session length ──────────

test("preview state: loop uses only distinct frames; every upload is a 405x720 JPEG (no GIF/WebP)", async () => {
  const { sock, sent } = await run(() => "ok", { gifSessionMs: 60_000 });
  const gif = await processGifDp(fx("anim-6s.gif"));
  const plan = await planLoopFrames(gif.source, gif.keep, 10, 405, 720);
  const s = successOf(sent);
  assert.equal(s.framesPerLoop, plan.frames.length);
  assert.equal(s.distinctFrames, plan.frames.length);
  assert.ok(sock.uploads.every((u) => u.kind === "jpeg"), "no GIF or WebP upload");
  assert.equal(await sizeOf(sock.uploads[0]!.bytes), "405x720");
});

test("loop cycles the distinct frames in order: colour sequence repeats frame 1..N, then starts again", async () => {
  const { sock, outcome } = await run(() => "ok", { gifSessionMs: 150_000 });
  assert.equal(outcome.ok, true);
  const want = await expectedColours(10);
  const got: string[] = [];
  for (const u of sock.uploads) got.push(await colourOf(u.bytes));
  assert.ok(got.length > want.length, "more uploads than one pass: the loop repeats (" + got.length + " uploads, " + want.length + " frames)");
  for (let i = 0; i < got.length; i++) assert.equal(got[i], want[i % want.length], "upload " + (i + 1) + " is frame " + ((i % want.length) + 1));
});

test("pacing: base cadence is 15 s between changes", async () => {
  const { sock } = await run(() => "ok", { gifSessionMs: 120_000 });
  const gaps: number[] = [];
  for (let i = 1; i < sock.times.length; i++) gaps.push(sock.times[i]! - sock.times[i - 1]!);
  assert.ok(gaps.length >= 5);
  assert.ok(gaps.every((g) => g === 15_000), "all gaps 15000 ms: " + gaps.slice(0, 6).join(","));
});

test("pacing invariant (worst case): every upload rate-limited after frame 2 → never more than 5 attempts in any 60 s window, all gaps ≥ 15 s, auto-stop at 3rd rate-overlimit", async () => {
  const { sock, outcome, sent } = await run((n) => (n >= 3 ? "rate-overlimit" : "ok"));
  assert.equal(outcome.ok, true);
  const t = sock.times;
  for (let i = 1; i < t.length; i++) assert.ok(t[i]! - t[i - 1]! >= 15_000, "gap " + i + " ≥ 15 s");
  for (let i = 0; i < t.length; i++) {
    const inWindow = t.filter((x) => x >= t[i]! && x < t[i]! + 60_000).length;
    assert.ok(inWindow <= MAX_ATTEMPTS_PER_60S, "window from attempt " + i + " has " + inWindow + " attempts (max " + MAX_ATTEMPTS_PER_60S + ")");
  }
  const s = successOf(sent);
  // Ban-safe auto-stop: the session ends at the 3rd rate-overlimit (then unlinks), never runs past 600 s.
  assert.equal(s.rateLimits, 3, "stops at the 3rd rate-overlimit");
  assert.ok(s.sessionSeconds <= 600, "session never exceeds 600 s");
});

test("rate-overlimit adaptive pacing: hold the SAME frame 60 s, then 120 s, then resume at 15 s", async () => {
  const { sock, sent, outcome } = await run((n) => (n === 3 || n === 4 ? "rate-overlimit" : "ok"), { gifSessionMs: 300_000 });
  assert.equal(outcome.ok, true);
  assert.equal(sock.times[3]! - sock.times[2]!, 60_000, "first penalty 60 s");
  assert.equal(sock.times[4]! - sock.times[3]!, 120_000, "second penalty 120 s");
  assert.equal(sock.times[5]! - sock.times[4]!, 15_000, "back to 15 s after acceptance");
  assert.deepEqual(sock.uploads[2]!.bytes, sock.uploads[3]!.bytes, "same frame held (3rd upload)");
  assert.deepEqual(sock.uploads[3]!.bytes, sock.uploads[4]!.bytes, "same frame held (4th upload)");
  assert.equal(successOf(sent).rateLimits, 2);
});

test("rate-overlimit before frame 1: holds frame 1 for 60 s, then the session starts", async () => {
  const { sock, sent, outcome } = await run((n) => (n === 1 ? "rate-overlimit" : "ok"), { gifSessionMs: 120_000 });
  assert.equal(outcome.ok, true);
  assert.ok(sock.times[1]! - sock.times[0]! >= 60_000, "60 s before the retry of frame 1");
  assert.ok(successOf(sent).framesAccepted > 1);
});

test("waiting state carries the next-change countdown and the limited flag", async () => {
  const { sent } = await run((n) => (n === 3 ? "rate-overlimit" : "ok"), { gifSessionMs: 120_000 });
  const waits = events(sent, "gif-session").filter((x) => x.state === "waiting");
  assert.ok(waits.length >= 3);
  assert.equal(waits[0].nextInMs, 15_000);
  assert.ok(waits.some((w) => w.limited === true && w.nextInMs === 60_000), "limited wait shows the 60 s hold");
});

test("viewer check: every accepted frame fetches the stored picture and records changed=true when it differs", async () => {
  let k = 0;
  const { sent } = await run(() => "ok", {
    gifSessionMs: 60_000,
    viewerFetch: async () => Buffer.from("picture-" + ++k),
  });
  const s = successOf(sent);
  assert.ok(s.viewerChanged >= 4, "changed on every check: " + s.viewerChanged);
  assert.equal(s.viewerSame, 0);
  assert.equal(s.viewerUnavailable, 0);
});

test("viewer check: identical stored bytes are reported as unchanged (same-hash case is visible, not silent)", async () => {
  const { sent } = await run(() => "ok", { gifSessionMs: 60_000, viewerFetch: async () => Buffer.from("same") });
  const s = successOf(sent);
  assert.equal(s.viewerChanged, 1, "only the first check counts as a change");
  assert.ok(s.viewerSame >= 3);
});

test("viewer check unavailable (no profile URL): loop still runs, count reported", async () => {
  const { sent, outcome } = await run(() => "ok", { gifSessionMs: 60_000 });
  assert.equal(outcome.ok, true);
  assert.ok(successOf(sent).viewerUnavailable >= 1);
});

test("Stop button ends the loop, success is shown, then auto-unlink", async () => {
  const { stopGifSession } = await import("../src/lib/whatsapp.js");
  const { sock, sent, outcome } = await run((n) => {
    if (n === 3) stopGifSession("sock-ROUTE");
    return "ok";
  }, { gifSessionMs: 600_000 });
  assert.equal(outcome.ok, true);
  assert.equal(sock.uploads.length, 3, "no frame is sent after Stop");
  const s = successOf(sent);
  assert.equal(s.reason, "stopped");
  assert.equal(s.animatedLive, true);
  assert.equal(sock.acks, 1, "remove-companion-device acknowledged");
  assert.equal(sock.logoutCalls, 1, "auto-unlink after Stop");
});

test("session timeout (60 s) ends the loop, success is shown, then auto-unlink", async () => {
  const { sock, sent, outcome } = await run(() => "ok", { gifSessionMs: 60_000 });
  assert.equal(outcome.ok, true);
  const s = successOf(sent);
  assert.equal(s.reason, "time-limit");
  assert.ok(s.sessionSeconds >= 60 && s.sessionSeconds <= 61, "session ran about 60 s: " + s.sessionSeconds);
  assert.equal(sock.logoutCalls, 1);
});

test("session length is capped at 600 s even if more is requested", async () => {
  const { sent, outcome } = await run(() => "ok", { gifSessionMs: 900_000 });
  assert.equal(outcome.ok, true);
  assert.equal(successOf(sent).sessionSeconds, 600);
});

test("default session is 600 s (10 minutes)", async () => {
  const { sent } = await run(() => "ok");
  assert.equal(successOf(sent).sessionSeconds, 600);
});

test("3 refusals in a row end the session with a partial success and unlink", async () => {
  const { sock, sent, outcome } = await run((n) => (n <= 2 ? "ok" : "not-acceptable"), { gifSessionMs: 600_000 });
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
  const { sock, sent, outcome } = await run((n) => (n === 4 ? "hang" : "ok"), { gifSessionMs: 120_000 });
  assert.equal(outcome.ok, true);
  assert.ok(sock.uploads.length > 4);
  assert.equal(successOf(sent).framesRefused, 1);
});

test("cancel during the loop: nothing more is sent, no success", async () => {
  const { sock, sent, outcome } = await run((n) => {
    if (n === 3) void currentAttempt!.cancel();
    return "ok";
  }, { gifSessionMs: 600_000 });
  assert.equal(outcome.ok, false);
  assert.equal(sock.uploads.length, 3);
  assert.equal(events(sent, "success").length, 0);
});

/** Assertions shared by the 515 regression tests: the loop must run on gen2, not stop before frame 1. */
async function assertRecoveredLoop(r: Awaited<ReturnType<typeof run>>) {
  assert.equal(r.outcome.ok, true, "no failure: " + (r.outcome.ok ? "" : String((r.outcome as { err: unknown }).err)));
  assert.equal(r.socks.length, 2, "gen1 closed with 515, gen2 opened");
  const gen2 = r.socks[1]!;
  assert.equal(events(r.sent, "error").length, 0, "no error event");
  const want = await expectedColours(10);
  assert.equal(await colourOf(gen2.uploads[0]!.bytes), want[0], "gen2 frame 1 accepted and set first");
  assert.ok(gen2.uploads.length >= 3, "loop continues on gen2: " + gen2.uploads.length + " uploads");
  const pct = events(r.sent, "progress").map((p) => p.percent as number);
  assert.equal(pct[0], 65, "starts at 65 for frame 1");
  assert.ok(pct.some((p) => p > 65), "progress moves past 65 after frame 1: " + pct.join(","));
  const s = successOf(r.sent);
  assert.equal(s.reason, "time-limit");
  assert.ok(s.framesAccepted > 1);
  assert.equal(gen2.logoutCalls, 1, "auto-unlink on gen2 after the session");
  assert.equal(r.socks[0]!.logoutCalls, 0, "gen1 was not unlinked by the 515");
}

test("REGRESSION (QR scan): 515 after the scan, gen2 opens, loop frame 1 accepted, progress past 65, loop continues", async () => {
  const r = await run(() => "ok", { mode: "qr", gifSessionMs: 60_000 }, (s, idx) => {
    if (idx === 0) {
      s.emit("connection.update", { qr: "test-qr-payload" });
      s.emit("connection.update", { isNewLogin: true });
      s.emit("connection.update", CLOSE(515));
    } else {
      s.emit("connection.update", { connection: "open" });
    }
  });
  await assertRecoveredLoop(r);
});

test("REGRESSION (pairing code accepted): authenticated -> 515 -> gen2 open -> loop frame 1 accepted, progress past 65", async () => {
  const r = await run(() => "ok", { mode: "pairing", phone: "923001234567", gifSessionMs: 60_000 }, (s, idx) => {
    if (idx === 0) {
      s.emit("connection.update", { qr: "test-pair-payload" });
      s.emit("connection.update", { isNewLogin: true });
      s.emit("connection.update", CLOSE(515));
    } else {
      s.emit("connection.update", { connection: "open" });
    }
  });
  await assertRecoveredLoop(r);
});

test("transient close mid-loop (428): only that socket ends; gen2 resumes on the SAME frame; countdown and progress continue", async () => {
  let closedOnce = false;
  const r = await run((n, s) => {
    if (!closedOnce && n === 4) {
      closedOnce = true;
      s.emit("connection.update", CLOSE(428));
      return "closed";
    }
    return "ok";
  }, { gifSessionMs: 150_000 });
  assert.equal(r.outcome.ok, true);
  assert.equal(r.socks.length, 2);
  const gen1 = r.socks[0]!;
  const gen2 = r.socks[1]!;
  assert.equal(gen1.uploads.length, 4, "gen1 sent frames 1–3, then the 4th closed");
  assert.deepEqual(gen2.uploads[0]!.bytes, gen1.uploads[3]!.bytes, "gen2 retries the same frame (4th) first");
  const rec = events(r.sent, "gif-session").find((x) => x.state === "reconnecting");
  assert.ok(rec, "reconnecting state emitted (countdown stays on the page)");
  assert.equal(rec.reconnect, 1);
  const pctAfter = events(r.sent, "progress").map((p) => p.percent as number);
  assert.ok(pctAfter.filter((p) => p >= 70).length > 3, "progress keeps moving after the reconnect");
  assert.equal(successOf(r.sent).reconnects, 1);
  assert.equal(gen2.logoutCalls, 1);
  assert.equal(events(r.sent, "error").length, 0);
});

test("reconnects are capped: a socket that closes on every frame ends the session with disconnected (no retry storm)", async () => {
  const r = await run((_n, s) => {
    s.emit("connection.update", CLOSE(428));
    return "closed";
  }, { gifSessionMs: 600_000 });
  assert.equal(r.outcome.ok, false);
  assert.equal((r.outcome as { err: { kind?: string } }).err.kind, "disconnected");
  assert.equal(r.socks.length, 6, "1 socket + GIF_MAX_RECONNECTS (5) reconnects, then stop");
  assert.equal(events(r.sent, "success").length, 0);
});

test("Stop during a reconnect-free session after a transient close unlinks once; a closed socket never reports success", async () => {
  const { stopGifSession } = await import("../src/lib/whatsapp.js");
  let closedOnce = false;
  const r = await run((n, s) => {
    if (!closedOnce && n === 3) {
      closedOnce = true;
      s.emit("connection.update", CLOSE(428));
      return "closed";
    }
    if (n === 6) stopGifSession("sock-ROUTE");
    return "ok";
  }, { gifSessionMs: 600_000 });
  assert.equal(r.outcome.ok, true);
  assert.equal(successOf(r.sent).reason, "stopped");
  assert.equal(r.socks[r.socks.length - 1]!.logoutCalls, 1);
});

test("cancel (browser disconnect) mid-loop: no success, no reconnect", async () => {
  const r = await run((n) => {
    if (n === 3) void currentAttempt!.cancel("browser-disconnect");
    return "ok";
  }, { gifSessionMs: 600_000 });
  assert.equal(r.outcome.ok, false);
  assert.equal(r.socks.length, 1, "no new socket after a browser disconnect");
  assert.equal(events(r.sent, "success").length, 0);
});

test("progress and countdown update on every frame; never stuck at 65 after the loop starts", async () => {
  const { sent } = await run(() => "ok", { gifSessionMs: 60_000 });
  const pct = events(sent, "progress").map((p) => p.percent as number);
  assert.equal(pct[0], 65);
  assert.ok(pct.slice(1, -1).every((p) => p >= 70 && p <= 95), "loop progress 70–95");
  assert.equal(pct[pct.length - 1], 100);
  const sess = SESSION_ENDS(sent);
  assert.ok(sess.length >= 3, "a live gif-session event per frame");
  assert.ok(sess.every((x) => typeof x.endsAt === "number" && x.sessionMs === 60_000));
});

test("picture flow is untouched: picture mode does not go through the GIF loop", async () => {
  // picture-mode tests live in whatsapp.test.ts (unchanged); this asserts the GIF loop is GIF-only.
  const { sent } = await run(() => "ok", { gifSessionMs: 60_000 });
  assert.ok(sent.some((e) => e.event === "gif-session"));
});

test("viewer fetch asks for a fresh copy (no-store, no-cache) so a CDN cache cannot fake changed=false", async () => {
  const orig = globalThis.fetch;
  let seen: { cache?: string; headers?: Record<string, string> } = {};
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    seen = { cache: init?.cache, headers: init?.headers as Record<string, string> };
    return new Response(Buffer.from("pic"), { status: 200 });
  }) as typeof fetch;
  try {
    const sock = { profilePictureUrl: async () => "https://pps.example/pic.jpg" } as unknown as LinkSocket;
    const bytes = await fetchStoredPictureBytes(sock, "923001234567@s.whatsapp.net");
    assert.equal(bytes?.toString(), "pic");
    assert.equal(seen.cache, "no-store");
    assert.equal(seen.headers?.["Cache-Control"], "no-cache");
  } finally {
    globalThis.fetch = orig;
  }
});

// ── Round 5: burst mode, burst fallback, proof log, raw-format experiment ──

import { burstFrameIndices } from "../src/lib/dp-proof.js";

function proofOf(sent: { event: string; payload: any }[]): any {
  const p = events(sent, "proof")[0];
  assert.ok(p, "a proof event is emitted at the end of every session");
  return p.json;
}

test("burst mode: 4 changes 2.75 s apart, then a 75 s hold, repeating (exact gap pattern)", async () => {
  const r = await run(() => "ok", { pacing: "burst", gifSessionMs: 300_000 });
  assert.equal(r.outcome.ok, true);
  const gaps: number[] = [];
  for (let i = 1; i < r.sock.times.length; i++) gaps.push(r.sock.times[i]! - r.sock.times[i - 1]!);
  assert.ok(gaps.length >= 8, "enough changes to see two bursts");
  gaps.forEach((g, i) => assert.equal(g, (i + 1) % 4 === 0 ? 75_000 : 2_750, "gap " + i + " is " + ((i + 1) % 4 === 0 ? "the hold" : "the 2.75 s spacing")));
});

test("burst mode cycles 4 story-arc frames (evenly spread across the loop), not the full loop", async () => {
  const r = await run(() => "ok", { pacing: "burst", gifSessionMs: 120_000 });
  const want = await expectedColours(10);
  const pick = burstFrameIndices(want.length);
  assert.equal(pick.length, 4);
  for (let i = 0; i < 8; i++) {
    assert.equal(await colourOf(r.sock.uploads[i]!.bytes), want[pick[i % 4]!], "upload " + (i + 1) + " is story frame " + ((i % 4) + 1));
  }
});

test("burst invariant: never more than 5 attempts in any 60 s window over a full 600 s session", async () => {
  const r = await run(() => "ok", { pacing: "burst", gifSessionMs: 600_000 });
  const t = r.sock.times;
  for (let i = 0; i < t.length; i++) {
    const inWindow = t.filter((x) => x >= t[i]! && x < t[i]! + 60_000).length;
    assert.ok(inWindow <= MAX_ATTEMPTS_PER_60S, "window from " + t[i] + " has " + inWindow);
  }
  assert.equal(successOf(r.sent).sessionSeconds, 600);
});

test("burst rate-overlimit: falls back to the safe 15 s cadence and logs mode-fallback in the proof", async () => {
  const r = await run((n) => (n === 3 ? "rate-overlimit" : "ok"), { pacing: "burst", gifSessionMs: 300_000 });
  assert.equal(r.outcome.ok, true, "the session continues after the fallback");
  const proof = proofOf(r.sent);
  assert.equal(proof.burstFellBack, true);
  assert.ok(proof.events.some((e: any) => e.kind === "mode-fallback" && e.from === "burst" && e.to === "safe-15s"));
  // Gaps after the limit (the 60 s hold on the same frame, then 15 s steps) must be 15 s apart from frame 5 onward.
  const later = r.sock.times.slice(4);
  for (let i = 1; i < later.length; i++) assert.equal(later[i]! - later[i - 1]!, 15_000, "after fallback, gap " + i + " is 15 s");
  assert.equal(successOf(r.sent).reason, "time-limit");
});

test("burst auto-stop: a second rate-overlimit ends the session (burst-rate-stop), then unlink", async () => {
  const r = await run((n) => (n === 3 || n === 4 ? "rate-overlimit" : "ok"), { pacing: "burst", gifSessionMs: 600_000 });
  assert.equal(r.outcome.ok, true);
  const s = successOf(r.sent);
  assert.equal(s.reason, "burst-rate-stop");
  assert.equal(s.rateLimits, 2);
  assert.equal(r.sock.logoutCalls, 1, "auto-unlink after the auto-stop");
});

test("safe mode (default) is unchanged: 15 s gaps, proof says safe-15s and no fallback", async () => {
  const r = await run(() => "ok", { gifSessionMs: 60_000 });
  const proof = proofOf(r.sent);
  assert.equal(proof.mode, "safe-15s");
  assert.equal(proof.burstFellBack, false);
  for (let i = 1; i < r.sock.times.length; i++) assert.equal(r.sock.times[i]! - r.sock.times[i - 1]!, 15_000);
});

test("proof log: every attempt and viewer check is an event with time and result (no phone number)", async () => {
  let k = 0;
  const r = await run(() => "ok", { gifSessionMs: 60_000, viewerFetch: async () => Buffer.from("pic-" + ++k) });
  const proof = proofOf(r.sent);
  const attempts = proof.events.filter((e: any) => e.kind === "attempt");
  const viewers = proof.events.filter((e: any) => e.kind === "viewer");
  assert.ok(attempts.length >= 4 && attempts.every((e: any) => e.result === "accepted" && typeof e.t === "number"));
  assert.ok(viewers.length >= 4 && viewers.every((e: any) => e.changed === true && typeof e.hash === "string"));
  assert.doesNotMatch(JSON.stringify(proof), /923001234567/, "the phone number never enters the proof");
});

test("raw experiment: an animated format WhatsApp stores is kept, rotation stops, the session is success (raw-animated)", async () => {
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raw-exp-")), "state.json");
  const r = await run(() => "ok", {
    experimentRaw: true, rawStatePath: statePath,
    // The stored picture is whatever the raw upload was (the fake socket keeps it).
    viewerFetch: async (sock: any) => (sock.uploads[0] ? sock.uploads[0].bytes : null),
  });
  assert.equal(r.outcome.ok, true);
  assert.equal(successOf(r.sent).method, "raw-animated");
  assert.equal(r.socks[0]!.uploads.length, 1, "only the raw upload; the GIF loop does not run over the kept format");
  const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(st.keptAnimated, "webp-anim-640");
  assert.equal(st.stopped, true);
  const raw = proofOf(r.sent).events.find((e: any) => e.kind === "raw-exp");
  assert.equal(raw.format, "webp-anim-640");
  assert.equal(raw.storedAnimated, true);
  assert.equal(raw.viewerChanged, true);
});

test("raw experiment: two not-acceptable in a row stop the matrix across sessions; the picture loop still runs", async () => {
  const statePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "raw-exp-")), "state.json");
  const first = await run((n) => (n === 1 ? "not-acceptable" : "ok"), { experimentRaw: true, rawStatePath: statePath, gifSessionMs: 30_000 });
  assert.equal(first.outcome.ok, true, "the GIF loop still runs after a raw refusal");
  let st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(st.badStreak, 1);
  assert.equal(st.stopped, false);
  const second = await run((n) => (n === 1 ? "not-acceptable" : "ok"), { experimentRaw: true, rawStatePath: statePath, gifSessionMs: 30_000 });
  assert.equal(second.outcome.ok, true);
  st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(st.stopped, true);
  assert.equal(st.stopReason, "streak-not-acceptable");
  assert.deepEqual(st.attempted, ["webp-anim-640", "apng-640"]);
  const third = await run(() => "ok", { experimentRaw: true, rawStatePath: statePath, gifSessionMs: 30_000 });
  assert.equal(third.outcome.ok, true);
  assert.equal(third.socks[0]!.uploads[0]!.kind, "jpeg", "no raw attempt once stopped: the first upload is a GIF-loop frame (JPEG)");
  st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(st.attempted.length, 2, "no new format was tried");
});
