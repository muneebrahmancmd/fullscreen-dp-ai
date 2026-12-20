import { Client, LocalAuth, MessageMedia } from "whatsapp-web.js";
import sharp from "sharp";
import path from "path";
import fs from "fs";
import { execSync } from "child_process";
import type { Server as SocketIOServer } from "socket.io";
import { logger } from "./logger.js";
import { getDataDir } from "./db.js";
import { qrToDataUrl } from "./qr.js";

/**
 * WhatsApp linking flow (one Chromium client per Socket.IO connection).
 *
 * Socket.IO events emitted to the owning socket only:
 *   step      { index: 0..5, status: "active" | "done" }
 *   qr        { dataUrl, expiresAt }          QR mode; refreshed on every library `qr` event
 *   paircode  { code, expiresAt }             Pairing mode; refreshed when the library rotates the code
 *   status    { message }                     informational (e.g. automatic retry)
 *   success   {}                              profile picture set, client unlinked
 *   error     { message }                     human-readable, terminal for this attempt
 */

export type PairMode = "qr" | "pairing";

export const PAIR_CODE_TTL_MS = 120_000; // library rotates the code at this interval
export const QR_TTL_MS = 20_000; // WhatsApp rotates QR codes roughly every 20 s
export const CONNECT_TIMEOUT_MS = 240_000; // total time the user has to approve on their phone

type Emitter = {
  to(id: string): { emit(event: string, payload?: unknown): void };
};

// ── Chromium ────────────────────────────────────────────────────────────────

function getChromiumPath(): string {
  const fromEnv = process.env["CHROMIUM_PATH"];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable"]) {
    if (fs.existsSync(p)) return p;
  }
  for (const cmd of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    try {
      const p = execSync(`command -v ${cmd}`, { encoding: "utf8" }).trim();
      if (p) return p;
    } catch {
      // not on PATH, try next
    }
  }
  throw new Error("Chromium is not installed on this server (set CHROMIUM_PATH or install the chromium package).");
}

/** Flags for a 0.5–1 GB container. `lite` is the retry profile after a browser crash. */
export function chromiumArgs(lite: boolean): string[] {
  const features = ["Translate", "OptimizationHints", "MediaRouter"];
  const args = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--disable-software-rasterizer",
    "--disable-accelerated-2d-canvas",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-background-networking",
    "--metrics-recording-only",
    "--mute-audio",
    "--window-size=1280,800",
  ];
  if (lite) {
    args.push("--no-zygote", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=192");
    features.push("site-per-process", "BackForwardCache");
  }
  args.push(`--disable-features=${features.join(",")}`);
  return args;
}

// ── Auth storage (under DATA_DIR so it is writable in the container) ─────────

function authRoot(): string {
  const dir = path.join(getDataDir(), "wwebjs_auth");
  fs.mkdirSync(dir, { recursive: true });
  fs.accessSync(dir, fs.constants.W_OK);
  return dir;
}

function clientIdFor(socketId: string): string {
  return `fdp-${socketId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}`;
}

function removeSessionDir(clientId: string): void {
  try {
    fs.rmSync(path.join(authRoot(), `session-${clientId}`), { recursive: true, force: true });
  } catch (err) {
    logger.warn({ err: String(err) }, "[whatsapp] could not remove session dir");
  }
}

// ── Error classification ───────────────────────────────────────────────────

export class WaFlowError extends Error {
  constructor(public readonly kind: "auth_failure" | "disconnected" | "timeout", message: string) {
    super(message);
  }
}

const INFRA_ERROR_RE =
  /Target closed|Session closed|Protocol error|Browser was not found|Failed to launch|crashed|Navigation failed|detached Frame|Execution context was destroyed|Connection closed/i;

export function isInfraError(err: unknown): boolean {
  if (err instanceof WaFlowError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return INFRA_ERROR_RE.test(msg);
}

export function friendlyError(err: unknown): string {
  if (err instanceof WaFlowError) {
    switch (err.kind) {
      case "auth_failure":
        return "WhatsApp rejected the link. Click Try again. If it keeps failing, remove any old 'Fullscreen DP' device in WhatsApp → Linked Devices first.";
      case "timeout":
        return "Timed out waiting for approval on your phone (about 4 minutes). Click Try again and approve it right after it appears.";
      case "disconnected":
        return `WhatsApp closed the link (${err.message}). Click Try again.`;
    }
  }
  if (isInfraError(err)) {
    return "The server browser crashed while contacting WhatsApp (low memory). Please wait a minute and click Try again.";
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `Could not connect to WhatsApp: ${msg}. Click Try again.`;
}

// ── Event wiring (pure w.r.t. the client, so it is unit-testable with a fake emitter) ──

export interface FlowListenerDeps {
  io: Emitter;
  socketId: string;
  mode: PairMode;
  timeoutMs?: number;
  /** Starts the client (client.initialize). Its rejection fails the flow. */
  start: () => Promise<unknown>;
}

interface ListenableClient {
  on(event: string, fn: (...args: any[]) => void): unknown;
  off?(event: string, fn: (...args: any[]) => void): unknown;
}

/**
 * Attach the state machine for one linking attempt. Resolves on `ready`,
 * rejects with WaFlowError / Error otherwise. Every outcome reaches the
 * browser via the caller; this function never swallows a failure silently.
 */
export function attachFlowListeners(client: ListenableClient, deps: FlowListenerDeps): Promise<void> {
  const { io, socketId, mode } = deps;
  const timeoutMs = deps.timeoutMs ?? CONNECT_TIMEOUT_MS;

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      fail(new WaFlowError("timeout", "approval timeout"));
    }, timeoutMs);

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const fail = (err: unknown) => settle(() => reject(err));

    if (mode === "qr") {
      client.on("qr", (qr: string) => {
        if (settled) return;
        qrToDataUrl(qr)
          .then((dataUrl) => {
            if (settled) return;
            io.to(socketId).emit("qr", { dataUrl, expiresAt: Date.now() + QR_TTL_MS });
            logger.info({ socketId }, "[whatsapp] qr emitted");
          })
          .catch((err) => logger.error({ err: String(err), socketId }, "[whatsapp] qr render failed"));
      });
    } else {
      client.on("code", (code: string) => {
        if (settled) return;
        const formatted = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        io.to(socketId).emit("paircode", { code: formatted, expiresAt: Date.now() + PAIR_CODE_TTL_MS });
        logger.info({ socketId }, "[whatsapp] pairing code emitted");
      });
    }

    client.on("authenticated", () => {
      if (settled) return;
      io.to(socketId).emit("step", { index: 0, status: "done" });
      io.to(socketId).emit("step", { index: 1, status: "done" });
      logger.info({ socketId }, "[whatsapp] authenticated");
    });

    client.on("ready", () => settle(() => resolve()));

    client.on("auth_failure", (msg: string) => {
      logger.warn({ socketId, msg }, "[whatsapp] auth_failure");
      fail(new WaFlowError("auth_failure", String(msg ?? "auth failure")));
    });

    client.on("disconnected", (reason: string) => {
      logger.warn({ socketId, reason }, "[whatsapp] disconnected before ready");
      fail(new WaFlowError("disconnected", String(reason ?? "unknown reason")));
    });

    deps.start().catch((err: unknown) => {
      logger.error({ socketId, err: String(err) }, "[whatsapp] initialize failed");
      fail(err);
    });
  });
}

// ── Image processing ───────────────────────────────────────────────────────

async function processImage(filePath: string): Promise<{ thumbB64: string; fullB64: string }> {
  const [thumbBuf, fullBuf] = await Promise.all([
    sharp(filePath).resize(96, 96, { fit: "cover", position: "centre" }).jpeg({ quality: 80 }).toBuffer(),
    sharp(filePath)
      .resize(360, 640, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 1 },
        withoutEnlargement: false,
      })
      .jpeg({ quality: 95 })
      .toBuffer(),
  ]);
  return { thumbB64: thumbBuf.toString("base64"), fullB64: fullBuf.toString("base64") };
}

// ── Per-socket flow registry (no duplicate clients, no leaks) ───────────────

interface ActiveFlow {
  socketId: string;
  clientId: string;
  client?: Client;
  cancelled: boolean;
}

const flows = new Map<string, ActiveFlow>();

/**
 * whatsapp-web.js only keeps a browser handle after a successful navigation, so a
 * client that fails early (e.g. network blocked) cannot close its own Chromium.
 * Every flow launches Chromium with its own --user-data-dir=.../session-<clientId>,
 * so we kill exactly the processes carrying this flow's profile path.
 */
export function killFlowBrowsers(clientId: string): number {
  if (process.platform !== "linux") return 0;
  const needle = Buffer.from(`session-${clientId}\0`); // trailing NUL: exact arg match
  let killed = 0;
  let pids: string[] = [];
  try {
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return 0;
  }
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`);
      if (cmdline.includes(needle)) {
        process.kill(Number(pid), "SIGKILL");
        killed++;
      }
    } catch {
      /* process exited meanwhile */
    }
  }
  return killed;
}

async function teardown(flow: ActiveFlow): Promise<void> {
  const client = flow.client;
  flow.client = undefined;
  if (client) {
    try {
      if (client.info) await client.logout(); // unlink the device if it was linked
    } catch {
      /* ignore */
    }
    try {
      await client.destroy();
    } catch {
      /* ignore */
    }
  }
  const killed = killFlowBrowsers(flow.clientId);
  if (killed > 0) logger.info({ socketId: flow.socketId, killed }, "[whatsapp] stopped leftover browser processes");
  removeSessionDir(flow.clientId);
}

/** Stop and clean up whatever flow this socket owns. Safe to call repeatedly. */
export async function cancelWhatsAppFlow(socketId: string): Promise<void> {
  const flow = flows.get(socketId);
  if (!flow) return;
  flow.cancelled = true;
  flows.delete(socketId);
  logger.info({ socketId }, "[whatsapp] flow cancelled");
  await teardown(flow);
}

function emitStep(io: Emitter, socketId: string, index: number, status: "active" | "done") {
  io.to(socketId).emit("step", { index, status });
}

async function connectOnce(
  flow: ActiveFlow,
  mode: PairMode,
  phone: string | undefined,
  io: Emitter,
  lite: boolean,
): Promise<Client> {
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: flow.clientId, dataPath: authRoot() }),
    authTimeoutMs: 60_000,
    qrMaxRetries: 0,
    ...(mode === "pairing"
      ? { pairWithPhoneNumber: { phoneNumber: phone as string, showNotification: true, intervalMs: PAIR_CODE_TTL_MS } }
      : {}),
    puppeteer: {
      executablePath: getChromiumPath(),
      headless: true,
      args: chromiumArgs(lite),
    },
  });
  flow.client = client;

  logger.info(
    { socketId: flow.socketId, mode, lite, rssMB: Math.round(process.memoryUsage().rss / 1048576) },
    "[whatsapp] starting attempt",
  );

  await attachFlowListeners(client, {
    io,
    socketId: flow.socketId,
    mode,
    start: () => client.initialize(),
  });

  try {
    const browser = (client as unknown as { pupBrowser?: { version(): Promise<string> } }).pupBrowser;
    const chromeVersion = browser ? await browser.version() : "unknown";
    const waVersion = await client.getWWebVersion().catch(() => "unknown");
    logger.info({ socketId: flow.socketId, chromeVersion, waVersion }, "[whatsapp] ready");
  } catch {
    /* version logging is best-effort */
  }
  return client;
}

// ── Public entry point ──────────────────────────────────────────────────────

export interface WhatsAppOptions {
  mode: PairMode;
  /** Required for pairing mode; digits only, already validated by normalizePhone(). */
  phone?: string;
  filePath: string;
  socketId: string;
  io: SocketIOServer;
}

export async function processWhatsApp({ mode, phone, filePath, socketId, io }: WhatsAppOptions): Promise<void> {
  // Never run two clients for one socket: destroy any previous attempt first.
  await cancelWhatsAppFlow(socketId);

  const flow: ActiveFlow = { socketId, clientId: clientIdFor(socketId), cancelled: false };
  flows.set(socketId, flow);

  const imagePromise = processImage(filePath);
  imagePromise.catch(() => { /* surfaced when awaited below */ });

  try {
    emitStep(io, socketId, 0, "active");

    let client: Client | null = null;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        client = await connectOnce(flow, mode, phone, io, attempt === 2);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (flow.cancelled) return;
        logger.warn({ socketId, attempt, err: String(err) }, "[whatsapp] attempt failed");
        await teardown(flow);
        if (attempt === 1 && isInfraError(err)) {
          io.to(socketId).emit("status", { message: "Browser hiccup — retrying once with lighter settings…" });
          continue;
        }
        break;
      }
    }
    if (lastErr) throw lastErr;
    if (!client || flow.cancelled) return;

    emitStep(io, socketId, 2, "done");

    // WhatsApp Web navigates right after linking; let the page settle.
    await new Promise((r) => setTimeout(r, 2000));
    const { thumbB64, fullB64 } = await imagePromise;
    emitStep(io, socketId, 3, "done");

    // Use the 9:16 renders instead of the library's square crop, then run the
    // normal setProfilePicture flow. Retry if a navigation destroys the context.
    let lastSetErr: Error | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const page = (client as any).pupPage;
        await page.evaluate((tb: string, fb: string) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const W = (globalThis as any).WWebJS;
          W._origCrop = W.cropAndResizeImage;
          W._customThumb = `data:image/jpeg;base64,${tb}`;
          W._customFull = `data:image/jpeg;base64,${fb}`;
          W.cropAndResizeImage = (_media: unknown, opts: { size?: number }) =>
            Promise.resolve(opts?.size === 96 ? W._customThumb : W._customFull);
        }, thumbB64, fullB64);
        try {
          await client.setProfilePicture(MessageMedia.fromFilePath(filePath));
        } finally {
          await page
            .evaluate(() => {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const W = (globalThis as any).WWebJS;
              if (W._origCrop) {
                W.cropAndResizeImage = W._origCrop;
                delete W._origCrop;
              }
              delete W._customThumb;
              delete W._customFull;
            })
            .catch(() => { /* ignore cleanup errors */ });
        }
        lastSetErr = null;
        break;
      } catch (err) {
        lastSetErr = err instanceof Error ? err : new Error(String(err));
        const retryable = /context|navigation|destroyed/i.test(lastSetErr.message);
        if (retryable && attempt < 3) {
          await new Promise((r) => setTimeout(r, 1200));
        } else {
          break;
        }
      }
    }
    if (lastSetErr) throw lastSetErr;
    emitStep(io, socketId, 4, "done");
    emitStep(io, socketId, 5, "done");

    try {
      const me = client.info?.wid?._serialized ?? (phone ? `${phone}@c.us` : "");
      if (me) {
        await client.sendMessage(
          me,
          "✅ *Fullscreen DP AI*\n\nYour WhatsApp profile picture was set successfully.\n\nThis device is now unlinked from WhatsApp. 🔒",
        );
      }
    } catch {
      /* the confirmation message is a bonus, not critical */
    }

    io.to(socketId).emit("success", {});
    logger.info({ socketId }, "[whatsapp] profile picture set");
    await new Promise((r) => setTimeout(r, 1500));
    await teardown(flow);
  } catch (err) {
    if (flow.cancelled) return;
    const message = friendlyError(err);
    logger.error({ socketId, err: String(err) }, "[whatsapp] flow failed");
    io.to(socketId).emit("error", { message });
    await teardown(flow);
  } finally {
    if (flows.get(socketId) === flow) flows.delete(socketId);
    if (fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    }
  }
}
