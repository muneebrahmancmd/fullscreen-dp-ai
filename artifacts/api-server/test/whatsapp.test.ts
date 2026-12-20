import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { normalizePhone } from "../src/lib/phone.js";
import { qrToDataUrl } from "../src/lib/qr.js";
import {
  attachFlowListeners,
  chromiumArgs,
  friendlyError,
  isInfraError,
  killFlowBrowsers,
  WaFlowError,
  PAIR_CODE_TTL_MS,
  QR_TTL_MS,
} from "../src/lib/whatsapp.js";

// ── Phone normalization ─────────────────────────────────────────────────────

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

// ── Event wiring with a mock whatsapp-web.js client ─────────────────────────

function fakeIo() {
  const sent: { event: string; payload: unknown; room: string }[] = [];
  return {
    sent,
    io: {
      to(room: string) {
        return {
          emit(event: string, payload?: unknown) {
            sent.push({ event, payload, room });
          },
        };
      },
    },
  };
}

test("QR mode: qr event emits a data URL to the owning socket only", async () => {
  const client = new EventEmitter();
  const { io, sent } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-A",
    mode: "qr",
    start: async () => {
      client.emit("qr", "2@QRPAYLOAD1,key,ref,sig");
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  const qrEvt = sent.find((e) => e.event === "qr");
  assert.ok(qrEvt, "qr event emitted");
  assert.equal(qrEvt!.room, "sock-A");
  const payload = qrEvt!.payload as { dataUrl: string; expiresAt: number };
  assert.ok(payload.dataUrl.startsWith("data:image/png;base64,"));
  assert.ok(payload.expiresAt > Date.now() && payload.expiresAt <= Date.now() + QR_TTL_MS + 50);

  client.emit("authenticated");
  client.emit("ready");
  await done;
  const steps = sent.filter((e) => e.event === "step").map((e) => e.payload);
  assert.deepEqual(steps, [
    { index: 0, status: "done" },
    { index: 1, status: "done" },
  ]);
});

test("pairing mode: code event is formatted XXXX-XXXX with expiry", async () => {
  const client = new EventEmitter();
  const { io, sent } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-B",
    mode: "pairing",
    start: async () => {
      client.emit("code", "ABCDEFGH");
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  const evt = sent.find((e) => e.event === "paircode");
  assert.ok(evt, "paircode emitted");
  const payload = evt!.payload as { code: string; expiresAt: number };
  assert.equal(payload.code, "ABCD-EFGH");
  assert.ok(payload.expiresAt <= Date.now() + PAIR_CODE_TTL_MS + 50);
  assert.equal(sent.some((e) => e.event === "qr"), false, "no QR in pairing mode");
  client.emit("ready");
  await done;
});

test("auth_failure rejects with a WaFlowError and a Try-again message", async () => {
  const client = new EventEmitter();
  const { io } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-C",
    mode: "qr",
    start: async () => {
      client.emit("auth_failure", "INVALID_SESSION");
    },
  });
  await assert.rejects(done, (err: unknown) => {
    assert.ok(err instanceof WaFlowError);
    assert.equal((err as WaFlowError).kind, "auth_failure");
    assert.match(friendlyError(err), /Try again/);
    return true;
  });
});

test("disconnected before ready rejects (no silent hang)", async () => {
  const client = new EventEmitter();
  const { io } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-D",
    mode: "pairing",
    start: async () => {
      client.emit("disconnected", "auth timeout");
    },
  });
  await assert.rejects(done, (err: unknown) => (err as WaFlowError).kind === "disconnected");
});

test("initialize() rejection surfaces as a failure", async () => {
  const client = new EventEmitter();
  const { io } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-E",
    mode: "qr",
    start: async () => {
      throw new Error("Failed to launch the browser process");
    },
  });
  await assert.rejects(done, /Failed to launch/);
});

test("start budget fires when WhatsApp Web never reaches a QR/code", async () => {
  const client = new EventEmitter();
  const { io } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-F",
    mode: "qr",
    startBudgetMs: 30,
    approvalBudgetMs: 30,
    tickMs: 1000,
    probe: async () => "page url=about:blank",
    start: async () => {},
  });
  await assert.rejects(done, (err: unknown) => (err as WaFlowError).kind === "start_timeout");
});

test("approval budget fires when the user never approves after the QR is shown", async () => {
  const client = new EventEmitter();
  const { io } = fakeIo();
  const done = attachFlowListeners(client, {
    io,
    socketId: "sock-G",
    mode: "qr",
    startBudgetMs: 5000,
    approvalBudgetMs: 30,
    tickMs: 1000,
    start: async () => {
      client.emit("authenticated");
    },
  });
  await assert.rejects(done, (err: unknown) => (err as WaFlowError).kind === "timeout");
});

test("browser crash is classified as retryable; auth/timeout are not", () => {
  assert.equal(isInfraError(new Error("Protocol error: Target closed")), true);
  assert.equal(isInfraError(new Error("Failed to launch the browser process")), true);
  assert.equal(isInfraError(new WaFlowError("timeout", "approval timeout")), false);
  assert.equal(isInfraError(new WaFlowError("auth_failure", "INVALID")), false);
});

test("chromium lite profile adds memory-saving flags; default does not", () => {
  const normal = chromiumArgs(false);
  const lite = chromiumArgs(true);
  assert.ok(normal.includes("--no-sandbox"));
  assert.ok(normal.includes("--disable-dev-shm-usage"));
  assert.equal(normal.includes("--no-zygote"), false);
  assert.ok(lite.includes("--no-zygote"));
  assert.ok(lite.some((a) => a.startsWith("--js-flags=--max-old-space-size")));
});

test("killFlowBrowsers kills only the exact session's processes (no prefix collisions)", async (t) => {
  if (process.platform !== "linux") return t.skip("linux /proc only");
  const mk = (id: string) =>
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", `/tmp/fdp-test/session-${id}`], {
      stdio: "ignore",
    });
  const longer = mk("fdp-abcd");
  const exact = mk("fdp-abc");
  await new Promise((r) => setTimeout(r, 300));
  try {
    // "fdp-abc" must NOT match the "fdp-abcd" process (and vice versa)
    assert.equal(killFlowBrowsers("fdp-abc"), 1);
    assert.equal(killFlowBrowsers("fdp-zzz"), 0);
    assert.equal(killFlowBrowsers("fdp-abcd"), 1);
  } finally {
    longer.kill();
    exact.kill();
  }
});
