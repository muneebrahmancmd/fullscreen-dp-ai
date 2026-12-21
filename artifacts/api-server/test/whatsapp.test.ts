import sharp from "sharp";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { normalizePhone } from "../src/lib/phone.js";
import { qrToDataUrl } from "../src/lib/qr.js";
import {
  startLinkAttempt,
  friendlyError,
  maskPhone,
  formatPairingCode,
  selfJid,
  backoffMs,
  statusCodeOf,
  acquireFlowSlot,
  activeFlowCount,
  WaFlowError,
  type LinkSocket,
} from "../src/lib/whatsapp.js";

test("normalizePhone accepts international formats", () => {
  assert.deepEqual(normalizePhone("+92 300 1234567"), { ok: true, phone: "923001234567" });
  assert.deepEqual(normalizePhone("92-300-1234567"), { ok: true, phone: "923001234567" });
  assert.deepEqual(normalizePhone("0092 300 1234567"), { ok: true, phone: "923001234567" });
  assert.deepEqual(normalizePhone("(+1) 202-555-0108"), { ok: true, phone: "12025550108" });
  assert.deepEqual(normalizePhone(" 923001234567 "), { ok: true, phone: "923001234567" });
});

test("normalizePhone rejects leading trunk 0 with a clear hint", () => {
  const r = normalizePhone("03001234567");
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /leading 0/);
});

test("normalizePhone rejects a Pakistani mobile missing country code", () => {
  const r = normalizePhone("3001234567");
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /try 923001234567/);
});

test("normalizePhone rejects empty, too short, too long, and junk input", () => {
  assert.equal(normalizePhone("").ok, false);
  assert.equal(normalizePhone("1234567").ok, false); // 7 digits
  assert.equal(normalizePhone("1234567890123456").ok, false); // 16 digits
  assert.equal(normalizePhone("92abc3001234567").ok, false);
});

// ── QR → data URL ───────────────────────────────────────────────────────────

test("qrToDataUrl returns a real PNG data URL", async () => {
  const url = await qrToDataUrl("2@ABCdef123,keyblob,ref==,xyz==");
  assert.ok(url.startsWith("data:image/png;base64,"), "data URL prefix");
  const bytes = Buffer.from(url.split(",")[1], "base64");
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
});

test("qrToDataUrl rejects an empty payload", async () => {
  await assert.rejects(qrToDataUrl(""));
});

// ── Fake Baileys socket + harness ───────────────────────────────────────────

class FakeSock extends EventEmitter implements LinkSocket {
  ev = { on: (e: string, fn: (...a: any[]) => void) => this.on(e, fn) };
  user = { id: "923001234567:12@s.whatsapp.net" };
  authState = { creds: { registered: false, me: { id: "923001234567:3@s.whatsapp.net" } } };
  pairCalls: string[] = [];
  pairCodes = ["ABCD1234", "EFGH5678"];
  picCalls: { jid: string; size: number; dims?: { width: number; height: number }; nodes: string[]; previewDims?: { width: number; height: number } }[] = [];
  queryCalls = 0;
  picFailures = 0;
  picRefusals = 0; // WhatsApp refuses the attempt
  picRefusalMsg = "not-acceptable";
  logoutCalls = 0;
  sent: string[] = [];
  ended = 0;
  async requestPairingCode(phone: string) {
    this.pairCalls.push(phone);
    return this.pairCodes[this.pairCalls.length - 1] ?? "ZZZZ9999";
  }
  // The raw stanza sent in production (sock.query): one picture node, plus a preview node when the variant has one.
  async query(node: { tag: string; attrs: Record<string, string>; content: { tag: string; attrs: Record<string, string>; content: Buffer }[] }) {
    if (node.attrs.xmlns === "md") return {}; // companion-device removal (unlink), not a picture attempt
    this.queryCalls++;
    if (node.attrs.xmlns !== "w:profile:picture" || node.attrs.to !== "@s.whatsapp.net") throw new Error("bad iq attrs"); // Baileys S_WHATSAPP_NET
    const img = node.content.find((c) => c.attrs.type === "image")!;
    const prev = node.content.find((c) => c.attrs.type === "preview");
    if (this.picRefusals > 0) {
      this.picRefusals--;
      throw new Error(this.picRefusalMsg);
    }
    if (this.picFailures > 0) {
      this.picFailures--;
      throw new Error("temporary upload failure");
    }
    const meta = await sharp(img.content).metadata();
    const pm = prev ? await sharp(prev.content).metadata() : undefined;
    this.picCalls.push({
      jid: this.authState.creds.me!.id.split(":")[0] + "@s.whatsapp.net",
      size: img.content.length,
      dims: { width: meta.width!, height: meta.height! },
      nodes: node.content.map((c) => c.attrs.type),
      previewDims: pm ? { width: pm.width!, height: pm.height! } : undefined,
    });
  }
  async sendMessage(jid: string, c: { text: string }) {
    this.sent.push(jid + ":" + c.text.slice(0, 10));
    return {};
  }
  async logout() {
    this.logoutCalls++;
    this.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
  }
  end() {
    this.ended++;
  }
}

function harness() {
  const sent: { event: string; payload: any; room: string }[] = [];
  const io = {
    to(room: string) {
      return {
        emit(event: string, payload?: unknown) {
          sent.push({ event, payload, room });
        },
      };
    },
  };
  const socks: FakeSock[] = [];
  const makeSocket = () => {
    const s = new FakeSock();
    socks.push(s);
    return s as unknown as LinkSocket;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-auth-"));
  const loadAuth = async () => ({ state: {}, saveCreds: async () => {} });
  const events = (name: string) => sent.filter((e) => e.event === name).map((e) => e.payload);
  return { sent, io, socks, makeSocket, dir, loadAuth, events };
}

// A real 9:16 JPEG (decodable, fit onto the exact 9:20 canvas with edge copy), so the picture ladder runs for real.
const PNG_OR_JPEG = await sharp({ create: { width: 900, height: 1600, channels: 3, background: { r: 20, g: 120, b: 200 } } }).jpeg().toBuffer();
const tick = () => new Promise((r) => setTimeout(r, 5));
/** Poll until a condition holds (QR rendering is async). */
async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
}

function baseOpts(h: ReturnType<typeof harness>, mode: "qr" | "pairing", extra: Record<string, unknown> = {}) {
  return {
    socketId: "sock-T",
    mode: mode as "qr" | "pairing",
    phone: mode === "pairing" ? "923001234567" : undefined,
    image: PNG_OR_JPEG,
    authDir: h.dir,
    io: h.io,
    makeSocket: h.makeSocket,
    loadAuth: h.loadAuth,
    startBudgetMs: 2000,
    approvalBudgetMs: 2000,
    tickMs: 60_000,
    pairRefreshMs: 60_000,
    sleep: async () => {},
    ...extra,
  } as any;
}

// ── QR mode ─────────────────────────────────────────────────────────────────

test("QR mode: qr event emits a PNG data URL to the owning socket only, and refreshes", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  try {
    await tick();
    h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@first,key,ref==" });
    await waitFor(() => h.events("qr").length >= 1);
    h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@second,key,ref==" });
    await waitFor(() => h.events("qr").length >= 2);
    const qrs = h.events("qr");
    assert.equal(qrs.length, 2, "each Baileys qr event produces a refreshed QR");
    for (const q of qrs) {
      assert.ok(q.dataUrl.startsWith("data:image/png;base64,"));
      assert.ok(q.expiresAt > Date.now());
    }
    assert.ok(h.sent.every((e) => e.room === "sock-T"), "events only go to the owning socket");
  } finally {
    a.cancel();
    await a.done.catch(() => {});
  }
});

test("QR mode: scan → isNewLogin → 515 restart → open → DP set (E1 2160x4800 exact 9:20, first attempt) → logout → success", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  const s1 = h.socks[0];
  s1.emit("connection.update", { connection: "connecting", qr: "2@ref,key==" });
  await tick();
  // Phone scanned: Baileys reports a new login and then asks for a restart with the same credentials.
  s1.authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  s1.emit("connection.update", { connection: "connecting", isNewLogin: true });
  s1.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } } });
  await tick();
  assert.equal(h.socks.length, 2, "restartRequired must create a new socket (reconnect)");
  const s2 = h.socks[1];
  s2.authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  s2.emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(s2.picCalls.length, 1);
  assert.equal(s2.picCalls[0].jid, "923001234567@s.whatsapp.net");
  assert.deepEqual(s2.picCalls[0].dims, { width: 2160, height: 4800 });
  assert.equal(s2.logoutCalls, 1, "device is unlinked after the picture is set");
  const steps = h.events("step").map((s: any) => `${s.index}:${s.status}`);
  assert.ok(steps.includes("4:done") && steps.includes("5:done"));
  assert.equal(h.events("success").length, 1);
  assert.equal(h.events("error").length, 0);
});

test("loggedOut (401) before approval clears auth and fails with a Try-again error", async () => {
  const h = harness();
  fs.writeFileSync(path.join(h.dir, "creds.json"), "{}");
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "auth_failure");
  assert.equal(fs.existsSync(h.dir), false, "auth dir cleared on loggedOut");
});

test("network close (428) before pairing retries with backoff, then opens", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 428 } } } });
  await tick();
  assert.equal(h.socks.length, 2, "a new socket is created after a network close");
  h.socks[1].authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  h.socks[1].emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(h.events("success").length, 1);
});

test("badSession (500) clears auth and restarts once; a second 500 fails", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 500 } } } });
  await tick();
  assert.equal(h.socks.length, 2);
  h.socks[1].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 500 } } } });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "auth_failure");
});

test("replaced (440) fails immediately with a clear message", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 440 } } } });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "disconnected" && /replaced/.test((e as Error).message));
});

test("profile picture upload retries transient failures, then succeeds", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  h.socks[0].picFailures = 2;
  h.socks[0].emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(h.socks[0].picCalls.length, 1);
  assert.equal(h.events("success").length, 1);
});

test("profile picture failing 3 times unlinks and reports profile_failed", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  h.socks[0].picFailures = 99; // every rung fails (the ladder is 12 long for this source)
  h.socks[0].emit("connection.update", { connection: "open" });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "profile_failed");
  assert.equal(h.socks[0].logoutCalls, 1, "device still unlinked on failure");
});

// ── Pairing mode ────────────────────────────────────────────────────────────

test("pairing mode: requests a code once the server is ready, emits XXXX-XXXX with expiry", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "pairing"));
  await tick();
  h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await tick();
  assert.deepEqual(h.socks[0].pairCalls, ["923001234567"], "digits-only number with country code");
  const codes = h.events("paircode");
  assert.equal(codes.length, 1);
  assert.equal(codes[0].code, "ABCD-1234");
  assert.ok(codes[0].expiresAt > Date.now());
  assert.equal(h.events("qr").length, 0, "pairing mode does not render QR");
  a.cancel();
  await a.done.catch(() => {});
});

test("pairing mode: a second code is requested when the first expires", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "pairing", { pairRefreshMs: 25 }));
  await tick();
  h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await new Promise((r) => setTimeout(r, 80));
  const codes = h.events("paircode").map((c: any) => c.code);
  assert.ok(codes.length >= 2, "refresh issues a new code");
  assert.equal(codes[0], "ABCD-1234");
  assert.equal(codes[1], "EFGH-5678");
  a.cancel();
  await a.done.catch(() => {});
});

test("pairing mode: a new attempt after a previous one asks WhatsApp for its own fresh code, never the old one", async () => {
  const h = harness();
  const first = startLinkAttempt(baseOpts(h, "pairing"));
  await tick();
  h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await tick();
  assert.equal(h.events("paircode")[0].code, "ABCD-1234");
  first.cancel();
  await first.done.catch(() => {});

  // Second attempt on a new socket: WhatsApp issues a different code for it.
  const second = startLinkAttempt(baseOpts(h, "pairing"));
  await tick();
  h.socks[1].pairCodes = ["WXYZ9999"];
  h.socks[1].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await tick();
  assert.equal(h.socks[1].pairCalls.length, 1, "the new attempt requests its own code");
  const codes = h.events("paircode").map((c: any) => c.code);
  assert.deepEqual(codes, ["ABCD-1234", "WXYZ-9999"], "the second attempt shows the new code, not the first one");
  second.cancel();
  await second.done.catch(() => {});
});

test("pairing mode: a rejected code request fails with a clear pairing_failed error", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "pairing"));
  await tick();
  h.socks[0].requestPairingCode = async () => {
    throw new Error("rate-limit");
  };
  h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "pairing_failed");
});

test("pairing mode: after pairing, restartRequired reconnects and finishes like QR mode", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "pairing"));
  await tick();
  const s1 = h.socks[0];
  s1.emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await tick();
  s1.authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  s1.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } } });
  await tick();
  h.socks[1].authState.creds.registered = false; // QR: registered stays false, creds.me is identity
  h.socks[1].emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(h.events("success").length, 1);
  assert.equal(h.socks[1].picCalls.length, 1);
});

// ── Budgets ─────────────────────────────────────────────────────────────────

test("start budget fires when no QR / code arrives", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr", { startBudgetMs: 30 }));
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "start_timeout");
});

test("approval budget fires when the user never approves after the QR is shown", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr", { approvalBudgetMs: 30 }));
  await tick();
  h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "timeout");
});

test("cancel rejects with cancelled and ends the socket", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  a.cancel();
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "cancelled");
  assert.ok(h.socks[0].ended >= 1);
});

// ── Helpers ─────────────────────────────────────────────────────────────────

test("cancel after pairing auto-unlinks the companion device (logout, not just end)", async () => { const h = harness(); const a = startLinkAttempt(baseOpts(h, "qr")); await tick(); h.socks[0].emit("connection.update", { isNewLogin: true }); const rejection = assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "cancelled"); await a.cancel(); await rejection; assert.equal(h.socks[0].logoutCalls, 1, "cancel after pairing must call sock.logout() so no manual unlink is needed"); }); test("approval timeout after pairing auto-unlinks the companion device", async () => { const h = harness(); const a = startLinkAttempt(baseOpts(h, "qr", { approvalBudgetMs: 30 })); await tick(); h.socks[0].emit("connection.update", { connection: "connecting", qr: "2@ref,k==" }); h.socks[0].emit("connection.update", { isNewLogin: true }); await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "timeout"); assert.equal(h.socks[0].logoutCalls, 1, "timeout after pairing must call sock.logout()"); }); test("auto-unlink retries sock.logout() once if the first attempt fails", async () => { const h = harness(); const a = startLinkAttempt(baseOpts(h, "qr")); await tick(); let calls = 0; h.socks[0].logout = async () => { calls++; h.socks[0].logoutCalls++; if (calls === 1) throw new Error("logout query failed"); h.socks[0].emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 401 } } } }); }; h.socks[0].emit("connection.update", { connection: "open" }); await a.done; assert.equal(h.socks[0].logoutCalls, 2, "logout is retried once before giving up"); });
  test("phone/code/JID helpers", () => { assert.equal(formatPairingCode("abcd1234"), "ABCD-1234");
  assert.equal(selfJid("923001234567:12@s.whatsapp.net"), "923001234567@s.whatsapp.net");
  assert.equal(maskPhone("923001234567"), "•••4567");
  assert.equal(backoffMs(1), 1000);
  assert.equal(backoffMs(3), 4000);
  assert.equal(backoffMs(20), 15000);
  assert.equal(statusCodeOf({ output: { statusCode: 515 } }), 515);
  assert.equal(statusCodeOf(new Error("x")), undefined);
});

test("every WaFlowError kind maps to a human message with a Try-again hint", () => {
  const kinds = ["start_timeout", "timeout", "auth_failure", "disconnected", "refused", "pairing_failed", "profile_failed"] as const;
  for (const k of kinds) {
    const msg = friendlyError(new WaFlowError(k, "detail"));
    assert.ok(msg.length > 20, k);
    assert.ok(!msg.includes("undefined"), k);
  }
  assert.match(friendlyError(new Error("boom")), /Could not connect/);
});

test("concurrency cap queues the extra flow until a slot is released", async () => {
  const releases: Array<() => void> = [];
  let queued = false;
  const cap = Number(process.env["WA_MAX_CONCURRENT"] ?? 3) || 3;
  for (let i = 0; i < cap; i++) releases.push(await acquireFlowSlot());
  assert.equal(activeFlowCount(), cap);
  const pending = acquireFlowSlot(() => (queued = true));
  assert.equal(queued, true);
  releases[0]();
  const r = await pending;
  r();
  releases.slice(1).forEach((f) => f());
  assert.equal(activeFlowCount(), 0);
});

// ── Picture variants in one linked session: order, preview node, ratio fallback, pacing, caps, auto-unlink ──

test("variants: E1 (exact 2160x4800 9:20, one picture node, to=@s.whatsapp.net) is tried first and accepted", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false;
  h.socks[0].emit("connection.update", { connection: "open" });
  await a.done;
  const c = h.socks[0].picCalls;
  assert.equal(c.length, 1, "one accepted upload");
  assert.equal(h.socks[0].queryCalls, 1, "accepted on the first attempt");
  assert.deepEqual(c[0].nodes, ["image"], "E1 sends exactly one picture node (Baileys standard)");
  assert.deepEqual(c[0].dims, { width: 2160, height: 4800 });
  assert.equal(h.socks[0].logoutCalls, 1, "device unlinked after success");
});

test("variants: E1 refused → E2 (exact 2160x4800 at q95, one picture node) accepted", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false;
  h.socks[0].picRefusals = 1;
  h.socks[0].emit("connection.update", { connection: "open" });
  await a.done;
  const c = h.socks[0].picCalls;
  assert.equal(c.length, 1);
  assert.equal(h.socks[0].queryCalls, 2, "second attempt is E2");
  assert.deepEqual(c[0].nodes, ["image"], "no preview node in the ladder");
  assert.deepEqual(c[0].dims, { width: 2160, height: 4800 }, "same exact size, lower quality (q95)");
  assert.equal(h.socks[0].logoutCalls, 1);
});

test("variants: refused E1–E4 (four attempts) → E5 exact 1080x2400 accepted", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false;
  h.socks[0].picRefusals = 4;
  h.socks[0].emit("connection.update", { connection: "open" });
  await a.done;
  const c = h.socks[0].picCalls;
  assert.equal(c.length, 1);
  assert.equal(h.socks[0].queryCalls, 5, "four refused, fifth accepted");
  assert.deepEqual(c[0].dims, { width: 1080, height: 2400 }, "E5: exact 9:20 at 1080 wide (q100)");
  assert.equal(h.socks[0].logoutCalls, 1);
});

test("variants: refused at every variant → profile_failed after the capped list, device unlinked", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false;
  h.socks[0].picRefusals = 99;
  h.socks[0].emit("connection.update", { connection: "open" });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "profile_failed");
  assert.equal(h.socks[0].picCalls.length, 0, "nothing accepted");
  assert.equal(h.socks[0].queryCalls, 13, "all 13 rungs of the exact 9:20 ladder tried, none skipped");
  assert.equal(h.socks[0].logoutCalls, 1, "device unlinked on failure");
});

test("variants: 15 s ban-safe pacing between attempts, never before the first", async () => {
  const h = harness();
  const waits: number[] = [];
  const a = startLinkAttempt(baseOpts(h, "qr", { sleep: async (ms: number) => { waits.push(ms); } }));
  await tick();
  h.socks[0].authState.creds.registered = false;
  h.socks[0].picRefusals = 99;
  h.socks[0].emit("connection.update", { connection: "open" });
  await assert.rejects(a.done);
  // Each gap between two sends is a 15 s countdown made of 1 s steps (one progress event per second).
  const gaps = h.socks[0].queryCalls - 1; // 13 sends: 12 gaps
  assert.equal(waits.filter((ms) => ms === 1000).length, 15 * gaps, "15 one-second steps per gap");
  assert.ok(!waits.includes(0), "no zero-length pacing");
  assert.equal(h.socks[0].queryCalls, 13);
});

test("variants: rate-overlimit stops the picture attempts at once (no retry inside the penalty) and unlinks", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "qr"));
  await tick();
  h.socks[0].authState.creds.registered = false;
  h.socks[0].picRefusals = 99;
  h.socks[0].picRefusalMsg = "rate-overlimit";
  h.socks[0].emit("connection.update", { connection: "open" });
  await assert.rejects(a.done, (e: unknown) => (e as WaFlowError).kind === "profile_failed");
  assert.equal(h.socks[0].queryCalls, 1, "stopped after the first rate-overlimit");
  assert.equal(h.socks[0].logoutCalls, 1, "device unlinked");
});

test("pairing mode: after pairing, the device is auto-unlinked once the picture is set", async () => {
  const h = harness();
  const a = startLinkAttempt(baseOpts(h, "pairing"));
  await tick();
  const s1 = h.socks[0];
  s1.emit("connection.update", { connection: "connecting", qr: "2@ref,k==" });
  await tick();
  s1.authState.creds.registered = false;
  s1.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 515 } } } });
  await tick();
  const s2 = h.socks[1];
  s2.authState.creds.registered = false;
  s2.emit("connection.update", { connection: "open" });
  await a.done;
  assert.equal(s2.picCalls.length, 1, "picture set once");
  assert.equal(s2.logoutCalls, 1, "pairing device auto-unlinked after success");
  assert.equal(h.events("success").length, 1);
});
