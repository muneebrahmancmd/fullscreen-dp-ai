import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// The browser helper is a plain script; load it the same way the page does (module.exports in Node).
const src = fs.readFileSync(fileURLToPath(new URL("../public/upload-prep.js", import.meta.url)), "utf8");
const holder: { exports: any } = { exports: {} };
new Function("module", "exports", src)(holder, holder.exports);
const UP = holder.exports as any;

test("size: a 9:20 poster (1080x2400) is not resized", () => {
  assert.deepEqual(UP.targetDimensions(1080, 2400), { width: 1080, height: 2400, scaled: false });
});

test("size: a large 9:20 poster is downscaled to 1080 wide with the ratio kept", () => {
  const d = UP.targetDimensions(3000, 6667, 1080); // ratio 0.45005
  assert.equal(d.width, 1080);
  assert.equal(d.scaled, true);
  assert.ok(Math.abs(d.width / d.height - 3000 / 6667) < 0.001, `ratio drift ${d.width / d.height}`);
});

test("size: a very large phone photo (4000x9000) is downscaled to 1080x2430, ratio within rounding", () => {
  const d = UP.targetDimensions(4000, 9000, 1080);
  assert.deepEqual([d.width, d.height], [1080, 2430]);
  assert.ok(Math.abs(d.width / d.height - 4000 / 9000) < 0.0005);
});

test("size: a picture already narrower than 1080 is never upscaled", () => {
  assert.deepEqual(UP.targetDimensions(720, 1600), { width: 720, height: 1600, scaled: false });
});

test("size: a picture with no size is refused with a code", () => {
  assert.throws(() => UP.targetDimensions(0, 100), (e: any) => e.code === "no-size");
});

test("compression: the first quality under the cap wins; later steps are not tried", async () => {
  // q1.00 is over the cap, q0.95 too, q0.9 too; q0.85 fits: that is the first quality under the cap.
  const bytes: Record<string, number> = { "1": 12_000_000, "0.95": 10_000_000, "0.9": 9_600_000, "0.85": 8_900_000 };
  const seen: number[] = [];
  const r = await UP.chooseEncoding(async (q: number) => { seen.push(q); return { bytes: bytes[String(q)] }; }, UP.PAYLOAD_CAP_BYTES, UP.QUALITY_STEPS);
  assert.equal(r.ok, true);
  assert.equal(r.quality, 0.85);
  assert.deepEqual(seen, [1, 0.95, 0.9, 0.85]);
});

test("compression: still over the cap at the lowest quality → not ok, every step recorded", async () => {
  const r = await UP.chooseEncoding(async () => ({ bytes: 10_000_000 }), UP.PAYLOAD_CAP_BYTES, UP.QUALITY_STEPS);
  assert.equal(r.ok, false);
  assert.equal(r.tries.length, UP.QUALITY_STEPS.length);
});

test("compression: the payload cap is 9 MB (under the 10 MB server limit) and the ladder starts at q1.00, then q0.95", () => {
  assert.equal(UP.PAYLOAD_CAP_BYTES, 9 * 1024 * 1024);
  assert.equal(UP.QUALITY_STEPS[0], 1);
  assert.equal(UP.QUALITY_STEPS[1], 0.95);
  assert.equal(UP.MAX_WIDTH, 2160, "no 1080 downscale: the browser keeps up to 2160 wide");
  assert.deepEqual(UP.QUALITY_STEPS, [...UP.QUALITY_STEPS].sort((a: number, b: number) => b - a), "strictly highest first");
});

test("retry: 5 tries with backoff 1 s, 2 s, 4 s, 8 s (capped)", () => {
  assert.equal(UP.START_TRIES, 5);
  assert.deepEqual([0, 1, 2, 3, 9].map((i) => UP.retryDelayMs(i)), [1000, 2000, 4000, 8000, 8000]);
});

test("classify: session expiry stops and asks to log in again", () => {
  const v = UP.classifyStartFailure({ status: 401, networkError: false });
  assert.equal(v.action, "stop");
  assert.equal(v.kind, "session-expired");
  assert.equal(v.message, "Session expired — log in again");
});

test("classify: 413 / payload-too-large stops with a clear size message, no retry", () => {
  const v = UP.classifyStartFailure({ status: 413, code: "payload-too-large", message: "File too large. The limit is 10 MB.", networkError: false });
  assert.equal(v.action, "stop");
  assert.equal(v.kind, "too-large");
  assert.match(v.message, /too large/);
});

test("classify: offline and server-unreachable are distinct and both retry", () => {
  const off = UP.classifyStartFailure({ networkError: true, online: false, message: "Failed to fetch" });
  const down = UP.classifyStartFailure({ networkError: true, online: true, message: "Failed to fetch" });
  assert.equal(off.kind, "offline");
  assert.equal(off.action, "retry");
  assert.equal(down.kind, "unreachable");
  assert.equal(down.action, "retry");
  assert.match(down.message, /Failed to fetch/, "the real network error is shown");
});

test("classify: 502/503/504 and 500 are server-down and retry", () => {
  for (const status of [500, 502, 503, 504]) {
    const v = UP.classifyStartFailure({ status, networkError: false, code: "server-error" });
    assert.equal(v.kind, "server-down", String(status));
    assert.equal(v.action, "retry");
  }
});

test("classify: a validation refusal (400 bad-phone) stops at once with the server text and code", () => {
  const v = UP.classifyStartFailure({ status: 400, code: "bad-phone", message: "Enter the full number", networkError: false });
  assert.equal(v.action, "stop");
  assert.equal(v.kind, "rejected");
  assert.match(v.message, /Enter the full number \(HTTP 400, bad-phone\)/);
});

test("pass-through: only a browser decode failure on a file the server can take (≤10 MB) is sent unchanged", () => {
  const decodeFail = Object.assign(new Error("x"), { code: "decode-failed" });
  assert.equal(UP.canPassThrough(decodeFail, 4 * 1024 * 1024), true);
  assert.equal(UP.canPassThrough(decodeFail, 11 * 1024 * 1024), false, "too big for the server limit");
  assert.equal(UP.canPassThrough(Object.assign(new Error("y"), { code: "source-too-large" }), 1024), false);
  assert.equal(UP.canPassThrough(undefined, 1024), false);
  assert.equal(UP.SERVER_LIMIT_BYTES, 10 * 1024 * 1024);
});

test("sniff: the format is read from the bytes, not the name (WebP / JPEG / PNG / unknown)", () => {
  const webp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1");
  assert.equal(UP.sniffFormat(new Uint8Array(webp)), "webp");
  assert.equal(UP.sniffFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "jpeg");
  assert.equal(UP.sniffFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), "png");
  assert.equal(UP.sniffFormat(new Uint8Array([1, 2, 3])), "unknown");
});

test("WebP completeness: a file shorter than its RIFF length is cut off; a whole file is complete", () => {
  const fs2 = require("fs");
  const path2 = require("path");
  const dir = path2.join(__dirname2(), "..", "test", "fixtures");
  const whole = fs2.readFileSync(path2.join(dir, "poster-1080x2400.webp"));
  const cut = fs2.readFileSync(path2.join(dir, "corrupt-truncated.webp"));
  assert.equal(UP.webpIsComplete(new Uint8Array(whole.subarray(0, 12)), whole.length), true);
  assert.equal(UP.webpIsComplete(new Uint8Array(cut.subarray(0, 12)), cut.length), false);
  // A JPEG is not judged by this rule.
  assert.equal(UP.webpIsComplete(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]), 12), true);
});

function __dirname2(): string {
  return new URL(".", import.meta.url).pathname;
}

test("classify: an unreadable picture (400 unreadable-picture) stops with the server's clear message, no keep-picture note needed", () => {
  const v = UP.classifyStartFailure({ status: 400, code: "unreadable-picture", message: "This file could not be read as a picture. Use a JPEG, PNG or WebP picture.", networkError: false });
  assert.equal(v.action, "stop");
  assert.equal(v.kind, "unreadable");
  assert.match(v.message, /JPEG, PNG or WebP/);
});

// ── Android NotReadableError: the picked file is read once into memory; later reads never touch the device file.

function staleFile(bytes: Uint8Array, name: string, failAfter: number): any {
  let reads = 0;
  return {
    name, type: "image/jpeg", size: bytes.length,
    arrayBuffer: async () => {
      reads++;
      if (reads > failAfter) throw Object.assign(new Error("The requested file could not be read, possibly due to permission problems that have occurred after a reference to a file was acquired."), { name: "NotReadableError" });
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

test("stale file: first read succeeds, every later read fails → the cached copy still has the same bytes (Start can use it)", async () => {
  const fs2 = require("fs");
  const path2 = require("path");
  const jpg = fs2.readFileSync(path2.join(__dirname2(), "..", "test", "fixtures", "poster-1080x2400.webp"));
  const f = staleFile(new Uint8Array(jpg), "poster.jpg", 1);
  const cached = await UP.cachePicture(f);                 // read 1 at selection: ok
  assert.equal(cached.size, jpg.length);
  assert.equal(cached.via, "arrayBuffer");
  assert.equal(cached.format, "webp", "format read from the bytes, not the name");
  await assert.rejects(f.arrayBuffer(), (e: any) => e.name === "NotReadableError", "the device file is now unreadable");
  const again = new Uint8Array(await cached.blob.arrayBuffer());  // Start reads only the cached Blob
  assert.deepEqual(Buffer.from(again), jpg);
});

test("read fails at selection (no FileReader in Node): clear read-failed error with both reader errors named", async () => {
  const dead = { name: "p.jpg", size: 10, arrayBuffer: async () => { throw Object.assign(new Error("permission"), { name: "NotReadableError" }); } };
  await assert.rejects(UP.cachePicture(dead), (e: any) => e.code === "read-failed" && /arrayBuffer NotReadableError/.test(e.message));
});

test("size: a file over the 40 MB read limit is refused at selection, before any read", async () => {
  let read = false;
  const big = { name: "huge.jpg", size: 41 * 1024 * 1024, arrayBuffer: async () => { read = true; return new ArrayBuffer(1); } };
  await assert.rejects(UP.cachePicture(big), (e: any) => e.code === "source-too-large");
  assert.equal(read, false);
});

test("pass-through rules: any client prep failure within the 10 MB server limit is sent as-is (not source-too-large)", () => {
  assert.equal(UP.canPassThrough(Object.assign(new Error("e"), { code: "encode-failed" }), 3 * 1024 * 1024), true);
  assert.equal(UP.canPassThrough(Object.assign(new Error("r"), { code: "read-failed" }), 1024), true);
  assert.equal(UP.canPassThrough(Object.assign(new Error("d"), { code: "decode-failed" }), 10 * 1024 * 1024), true);
  assert.equal(UP.canPassThrough(Object.assign(new Error("d"), { code: "decode-failed" }), 10 * 1024 * 1024 + 1), false);
});
