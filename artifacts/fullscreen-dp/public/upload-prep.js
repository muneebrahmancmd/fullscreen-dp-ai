// Client-side picture preparation and Start retry rules (no framework, no build step).
// Loaded by index.html as a plain script. Node tests load the same file (module.exports).
//
// Why: a multi-MB poster sent as-is failed with "Failed to fetch" on the live site before the server
// logged anything. We downscale to at most 1080 px wide (ratio kept exactly, only a rounding difference),
// encode JPEG, and step the quality down until the payload is under 2 MB.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.UploadPrep = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  var MAX_WIDTH = 2160; // top rung: 2160x4800 (9:20). Only ever downscales.
  var PAYLOAD_CAP_BYTES = 9 * 1024 * 1024; // under the 10 MB server limit, so a high-quality file is not forced down
  var SOURCE_LIMIT_BYTES = 40 * 1024 * 1024; // refuse to decode absurdly large files
  var SERVER_LIMIT_BYTES = 10 * 1024 * 1024; // the server's picture limit: a file this small may be sent as-is
  // Highest quality first: q1.00, then q0.95. A lower step is used only when the payload is over the cap.
  // Average colour of the opaque border pixels; white only when the border is fully transparent.
  function edgeColourOf(imageData) {
    var d = imageData.data, w = imageData.width, h = imageData.height;
    var r = 0, g = 0, b = 0, n = 0;
    function take(x, y) {
      var i = (y * w + x) * 4;
      if (d[i + 3] < 128) return;
      r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
    }
    for (var x = 0; x < w; x++) { take(x, 0); take(x, h - 1); }
    for (var y = 0; y < h; y++) { take(0, y); take(w - 1, y); }
    if (!n) return { r: 255, g: 255, b: 255 };
    return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
  }
  var QUALITY_STEPS = [1.0, 0.95, 0.9, 0.85, 0.75, 0.65, 0.55];
  var START_TRIES = 5;
  var BACKOFF_MS = [1000, 2000, 4000, 8000];

  function coded(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
  }

  // Target canvas size. Only ever downscales. Height is derived from the width, so the ratio is kept.
  function targetDimensions(w, h, maxWidth) {
    var limit = maxWidth || MAX_WIDTH;
    if (!(w > 0 && h > 0)) throw coded("no-size", "This picture has no size. Choose another file.");
    if (w <= limit) return { width: w, height: h, scaled: false };
    return { width: limit, height: Math.max(1, Math.round((h * limit) / w)), scaled: true };
  }

  // Try quality steps in order; return the first encoding under the cap. encode(q) → Promise<{ bytes }>.
  async function chooseEncoding(encode, capBytes, steps) {
    var tries = [];
    for (var i = 0; i < steps.length; i++) {
      var q = steps[i];
      var r = await encode(q);
      tries.push({ quality: q, bytes: r.bytes });
      if (r.bytes <= capBytes) return { ok: true, quality: q, result: r, tries: tries };
    }
    return { ok: false, quality: null, result: null, tries: tries };
  }

  // Delay before try n+1 (attemptIndex 0 = after the first try).
  function retryDelayMs(attemptIndex) {
    return BACKOFF_MS[Math.min(Math.max(0, attemptIndex), BACKOFF_MS.length - 1)];
  }

  // Decide what one failed /api/start try means.
  // failure: { networkError, status, code, message, online }
  function classifyStartFailure(f) {
    if (f.code === "session-expired" || f.status === 401) {
      return { action: "stop", kind: "session-expired", message: "Session expired — log in again" };
    }
    if (f.code === "unreadable-picture") {
      return { action: "stop", kind: "unreadable", message: f.message || "This file could not be read as a picture. Use a JPEG, PNG or WebP picture." };
    }
    if (f.status === 413 || f.code === "payload-too-large") {
      return { action: "stop", kind: "too-large", message: f.message || "The picture is too large. Choose a smaller picture." };
    }
    if (f.networkError) {
      if (f.online === false) return { action: "retry", kind: "offline", message: "You are offline. Connect to the internet." };
      return { action: "retry", kind: "unreachable", message: "The server did not answer (" + (f.message || "network error") + ")." };
    }
    if (f.status >= 500 || f.status === 408 || f.status === 429) {
      return { action: "retry", kind: "server-down", message: "The server is restarting or busy (HTTP " + f.status + (f.code ? ", " + f.code : "") + ")." };
    }
    return { action: "stop", kind: "rejected", message: (f.message || "The server refused the request.") + " (HTTP " + f.status + (f.code ? ", " + f.code : "") + ")" };
  }

  // Magic bytes, not names. Returns "webp" | "jpeg" | "png" | "unknown".
  function sniffFormat(head) {
    var b = head;
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
    if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
    return "unknown";
  }

  // A WebP declares its length in the RIFF header. A shorter file is cut off: Chrome still decodes it
  // (filling the missing part), so this check is what catches it. head: first 12+ bytes; totalSize: file size.
  function webpIsComplete(head, totalSize) {
    if (sniffFormat(head) !== "webp") return true;
    var riff = (head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24)) >>> 0;
    return totalSize >= riff + 8;
  }

  // A file the browser cannot decode may still be sent unchanged when the server can convert it
  // (the server decodes the real bytes with sharp: JPEG, PNG, WebP). Only decode failures qualify.
  function canPassThrough(err, size) {
    return !!err && err.code !== "source-too-large" && size <= SERVER_LIMIT_BYTES;
  }

  // Read the picked file into page memory ONCE, at selection. Android Chrome can revoke the file
  // reference after selection (NotReadableError), so nothing after this reads the device file again.
  // arrayBuffer() first, FileReader second. Throws code "read-failed" with both error names.
  function readWithFileReader(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(fr.error || new Error("FileReader error")); };
      fr.readAsArrayBuffer(file);
    });
  }
  async function readFileBytes(file) {
    var errs = [];
    if (file && typeof file.arrayBuffer === "function") {
      try { return { buffer: await file.arrayBuffer(), via: "arrayBuffer" }; }
      catch (e) { errs.push("arrayBuffer " + (e && e.name || "Error") + ": " + (e && e.message || "")); }
    }
    if (typeof FileReader !== "undefined") {
      try { return { buffer: await readWithFileReader(file), via: "FileReader" }; }
      catch (e) { errs.push("FileReader " + (e && e.name || "Error") + ": " + (e && e.message || "")); }
    }
    throw coded("read-failed", "The picture could not be read from the phone (" + (errs.join("; ") || "no reader") + ").");
  }
  // Copy the picked file into an owned Blob. Returns { blob, name, size, via, format }.
  async function cachePicture(file) {
    if (!file) throw coded("read-failed", "No picture was selected.");
    if (file.size > SOURCE_LIMIT_BYTES) {
      throw coded("source-too-large", "This file is too large to read (" + (file.size / 1048576).toFixed(1) + " MB). Choose a smaller picture.");
    }
    var r = await readFileBytes(file);
    if (r.buffer.byteLength > SOURCE_LIMIT_BYTES) {
      throw coded("source-too-large", "This file is too large to read (" + (r.buffer.byteLength / 1048576).toFixed(1) + " MB). Choose a smaller picture.");
    }
    var head = new Uint8Array(r.buffer, 0, Math.min(12, r.buffer.byteLength));
    var format = sniffFormat(head);
    var mime = format === "webp" ? "image/webp" : format === "jpeg" ? "image/jpeg" : format === "png" ? "image/png" : (file.type || "application/octet-stream");
    var blob = new Blob([r.buffer], { type: mime });
    return { blob: blob, name: file.name || "picture", size: blob.size, via: r.via, format: format };
  }

  // Decode by the bytes, never by name or MIME type. Order: createImageBitmap (with EXIF orientation),
  // createImageBitmap without options, then an <img> element (older browsers). Returns a drawable source.
  async function decodeFile(file) {
    if (typeof createImageBitmap === "function") {
      try {
        var bm = await createImageBitmap(file);
        return { source: bm, width: bm.width, height: bm.height, close: function () { bm.close && bm.close(); } };
      } catch (e1) {
        try {
          var bm2 = await createImageBitmap(file, { imageOrientation: "from-image" });
          return { source: bm2, width: bm2.width, height: bm2.height, close: function () { bm2.close && bm2.close(); } };
        } catch (e2) { /* fall through to <img> */ }
      }
    }
    return new Promise(function (resolve, reject) {
      if (typeof Image === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
        return reject(coded("decode-failed", "This browser cannot decode the picture in the page (no image element fallback)."));
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, close: function () { URL.revokeObjectURL(url); } });
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(coded("decode-failed", "This browser could not decode the picture in the page (JPEG, PNG or WebP)."));
      };
      img.src = url;
    });
  }

  // Browser only: downscale, encode JPEG under the payload cap. Reports progress 0..100.
  async function prepareImage(file, opts) {
    var onProgress = (opts && opts.onProgress) || function () {};
    if (file.size > SOURCE_LIMIT_BYTES) {
      throw coded("source-too-large", "This file is too large to read (" + (file.size / 1048576).toFixed(1) + " MB). Choose a smaller picture.");
    }
    onProgress(5);
    var headBytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    var bitmap;
    try {
      if (!webpIsComplete(headBytes, file.size)) {
        throw coded("decode-failed", "The WebP file is incomplete (cut off). The server will check it.");
      }
      bitmap = await decodeFile(file);
    } catch (err) {
      if (opts && opts.allowPassthrough && canPassThrough(err, file.size)) {
        // The browser could not decode it, but it is small enough for the server to convert: send it unchanged.
        onProgress(100);
        return { passthrough: true, blob: file, bytes: file.size, width: 0, height: 0, sourceWidth: 0, sourceHeight: 0, sourceRatio: 0, outputRatio: 0, scaled: false, quality: null, tries: [], reason: (err.code || "error") + ": " + err.message };
      }
      if (err && err.code !== "source-too-large" && file.size > SERVER_LIMIT_BYTES) {
        throw coded("too-large-for-server", "The picture is " + (file.size / 1048576).toFixed(1) + " MB; the server takes up to 10 MB. Choose a smaller picture.");
      }
      throw err;
    }
    var srcW = bitmap.width, srcH = bitmap.height;
    if (!(srcW > 0 && srcH > 0)) throw coded("decode-failed", "The browser decoded the picture with no size.");
    var dims = targetDimensions(srcW, srcH, MAX_WIDTH);
    onProgress(20);
    var canvas = document.createElement("canvas");
    canvas.width = dims.width;
    canvas.height = dims.height;
    var ctx = canvas.getContext("2d", { alpha: false });
    // Flatten transparency onto the picture's own edge colour (never a white or black frame).
    var flat = document.createElement("canvas");
    flat.width = dims.width;
    flat.height = dims.height;
    var flatCtx = flat.getContext("2d", { willReadFrequently: true });
    flatCtx.imageSmoothingEnabled = true;
    flatCtx.imageSmoothingQuality = "high";
    flatCtx.drawImage(bitmap.source, 0, 0, dims.width, dims.height);
    bitmap.close();
    var edge = edgeColourOf(flatCtx.getImageData(0, 0, dims.width, dims.height));
    ctx.fillStyle = "rgb(" + edge.r + "," + edge.g + "," + edge.b + ")";
    ctx.fillRect(0, 0, dims.width, dims.height);
    ctx.drawImage(flat, 0, 0);

    var encode = function (q) {
      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (blob) {
          if (!blob) return reject(coded("encode-failed", "The picture could not be encoded. Try another file."));
          resolve({ bytes: blob.size, blob: blob, quality: q });
        }, "image/jpeg", q);
      });
    };
    var step = 0;
    var enc = await chooseEncoding(function (q) {
      step++;
      onProgress(Math.min(90, 20 + step * 15));
      return encode(q);
    }, PAYLOAD_CAP_BYTES, QUALITY_STEPS);
    if (!enc.ok) {
      // Still over the 2 MB target at the lowest quality: send the smallest result if the server can take it.
      var last = enc.tries[enc.tries.length - 1];
      if (last.bytes > SERVER_LIMIT_BYTES) {
        throw coded("too-large-for-server", "The picture is still " + (last.bytes / 1048576).toFixed(1) + " MB after compression (server limit 10 MB). Choose a smaller picture.");
      }
      var lastRes = await encode(last.quality);
      enc = { ok: true, quality: last.quality, result: lastRes, tries: enc.tries };
    }
    onProgress(100);
    return {
      passthrough: false,
      blob: enc.result.blob,
      width: dims.width,
      height: dims.height,
      sourceWidth: srcW,
      sourceHeight: srcH,
      sourceRatio: srcW / srcH,
      outputRatio: dims.width / dims.height,
      scaled: dims.scaled,
      quality: enc.quality,
      bytes: enc.result.blob.size,
      tries: enc.tries,
    };
  }

  return {
    MAX_WIDTH: MAX_WIDTH,
    PAYLOAD_CAP_BYTES: PAYLOAD_CAP_BYTES,
    SOURCE_LIMIT_BYTES: SOURCE_LIMIT_BYTES,
    SERVER_LIMIT_BYTES: SERVER_LIMIT_BYTES,
    canPassThrough: canPassThrough,
    readFileBytes: readFileBytes,
    cachePicture: cachePicture,
    sniffFormat: sniffFormat,
    webpIsComplete: webpIsComplete,
    QUALITY_STEPS: QUALITY_STEPS,
    START_TRIES: START_TRIES,
    targetDimensions: targetDimensions,
    chooseEncoding: chooseEncoding,
    retryDelayMs: retryDelayMs,
    classifyStartFailure: classifyStartFailure,
    prepareImage: prepareImage,
  };
});
