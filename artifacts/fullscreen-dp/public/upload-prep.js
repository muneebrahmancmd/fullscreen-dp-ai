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
  var MAX_WIDTH = 1080;
  var PAYLOAD_CAP_BYTES = 2 * 1024 * 1024;
  var SOURCE_LIMIT_BYTES = 40 * 1024 * 1024; // refuse to decode absurdly large files
  var QUALITY_STEPS = [0.85, 0.75, 0.65, 0.55];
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

  // Decode a picture file to a bitmap; honour EXIF orientation when the browser supports it.
  async function decodeFile(file) {
    if (typeof createImageBitmap !== "function") throw coded("decode-failed", "This browser cannot read the picture. Use a JPEG or PNG.");
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch (e1) {
      try {
        return await createImageBitmap(file);
      } catch (e2) {
        throw coded("decode-failed", "This file could not be read as a picture. Choose a JPEG or PNG.");
      }
    }
  }

  // Browser only: downscale, encode JPEG under the payload cap. Reports progress 0..100.
  async function prepareImage(file, opts) {
    var onProgress = (opts && opts.onProgress) || function () {};
    if (file.size > SOURCE_LIMIT_BYTES) {
      throw coded("source-too-large", "This file is too large to read (" + (file.size / 1048576).toFixed(1) + " MB). Choose a smaller picture.");
    }
    onProgress(5);
    var bitmap = await decodeFile(file);
    var srcW = bitmap.width, srcH = bitmap.height;
    var dims = targetDimensions(srcW, srcH, MAX_WIDTH);
    onProgress(20);
    var canvas = document.createElement("canvas");
    canvas.width = dims.width;
    canvas.height = dims.height;
    var ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, dims.width, dims.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, dims.width, dims.height);
    if (bitmap.close) bitmap.close();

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
      var last = enc.tries[enc.tries.length - 1];
      throw coded("payload-too-large", "The picture is still " + (last.bytes / 1048576).toFixed(1) + " MB after compression (limit 2 MB). Choose a simpler or smaller picture.");
    }
    onProgress(100);
    return {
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
    QUALITY_STEPS: QUALITY_STEPS,
    START_TRIES: START_TRIES,
    targetDimensions: targetDimensions,
    chooseEncoding: chooseEncoding,
    retryDelayMs: retryDelayMs,
    classifyStartFailure: classifyStartFailure,
    prepareImage: prepareImage,
  };
});
