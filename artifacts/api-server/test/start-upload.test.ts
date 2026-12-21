import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import express from "express";

// DATA_DIR must be set before the route module loads (it creates its uploads folder at import time).
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "start-upload-"));
process.env["DATA_DIR"] = dataDir;
const { uploadImage } = await import("../src/routes/api.js");
const { MAX_UPLOAD_BYTES } = await import("../src/lib/start-errors.js");

function serve(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  app.post("/t", uploadImage, (req, res) => {
    res.json({ ok: true, bytes: req.file?.size ?? 0, mode: req.body?.mode ?? null });
  });
  // Same JSON error handler shape as the real /api mount.
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (err?.type === "entity.too.large") return res.status(413).json({ code: "payload-too-large", error: "too large" });
    res.status(500).json({ code: "server-error" });
  });
  const srv = http.createServer(app);
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => {
    const port = (srv.address() as any).port;
    resolve({ url: `http://127.0.0.1:${port}/t`, close: () => new Promise<void>((r) => srv.close(() => r())) });
  }));
}

test("upload: a picture within the limit reaches the handler with its bytes", async () => {
  const s = await serve();
  try {
    const fd = new FormData();
    fd.append("image", new Blob([new Uint8Array(4096)], { type: "image/jpeg" }), "picture.jpg");
    fd.append("mode", "qr");
    const r = await fetch(s.url, { method: "POST", body: fd });
    const body = await r.json() as any;
    assert.equal(r.status, 200);
    assert.equal(body.bytes, 4096);
    assert.equal(body.mode, "qr");
  } finally {
    await s.close();
  }
});

test("upload: a body over the 10 MB picture limit gets a JSON 413 payload-too-large (not a dropped connection)", async () => {
  const s = await serve();
  try {
    const fd = new FormData();
    fd.append("image", new Blob([new Uint8Array(MAX_UPLOAD_BYTES + 1024)], { type: "image/jpeg" }), "big.jpg");
    const r = await fetch(s.url, { method: "POST", body: fd });
    const body = await r.json() as any;
    assert.equal(r.status, 413);
    assert.equal(body.code, "payload-too-large");
    assert.match(body.error, /File too large/);
    assert.equal(body.limitBytes, MAX_UPLOAD_BYTES);
  } finally {
    await s.close();
  }
});

test("upload: a declared Content-Length far over the limit is refused with JSON 413 before the body is read", async () => {
  const s = await serve();
  const url = new URL(s.url);
  try {
    const status = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(50 * 1024 * 1024) } }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      });
      req.on("error", reject);
      req.end("--x--\r\n");
    });
    assert.equal(status.status, 413);
    const body = JSON.parse(status.body);
    assert.equal(body.code, "payload-too-large");
    assert.equal(body.bytes, 50 * 1024 * 1024);
  } finally {
    await s.close();
  }
});

test("upload: a WebP with a .jpg name and application/octet-stream type is accepted (bytes decide, not the name)", async () => {
  const sharp = (await import("sharp")).default;
  const webp = await sharp({ create: { width: 1080, height: 2400, channels: 3, background: "#336699" } }).webp({ quality: 80 }).toBuffer();
  const s = await serve();
  try {
    const fd = new FormData();
    fd.append("image", new Blob([new Uint8Array(webp)], { type: "application/octet-stream" }), "poster.jpg");
    const r = await fetch(s.url, { method: "POST", body: fd });
    const body = await r.json() as any;
    assert.equal(r.status, 200);
    assert.equal(body.bytes, webp.length);
  } finally {
    await s.close();
  }
});
