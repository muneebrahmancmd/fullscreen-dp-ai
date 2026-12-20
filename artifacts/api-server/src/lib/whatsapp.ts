import { makeWASocket, useMultiFileAuthState, Browsers, DEFAULT_CONNECTION_CONFIG } from "@whiskeysockets/baileys";
import pino from "pino";
import sharp from "sharp";
import path from "path";
import fs from "fs";
import dns from "node:dns/promises";
import type { Server as SocketIOServer } from "socket.io";
import { logger } from "./logger.js";
import { MAX_ATTEMPTS_PER_60S } from "./gif-dp.js";
import { BURST_GROUP_SIZE, BURST_HOLD_MS, BURST_MAX_RATE_LIMITS, SAFE_MAX_RATE_LIMITS, BURST_SPACING_MS, burstFrameIndices, burstNextDelayMs, identifyImage, buildRawFormat, buildProfileIq, nextRawFormat, recordRawAttempt, EMPTY_RAW_STATE, proofSummary, proofText, type ProofEvent, type RawMatrixState, type RawServerResult } from "./dp-proof.js";
import { getDataDir } from "./db.js";
import { qrToDataUrl } from "./qr.js";
import { processGifDp, isGifBuffer, GifDpError, extractSampledFrames, sampledIndices, planLoopFrames, sha8, hashChanged, rateLimitPenaltyMs, FRAME_CYCLE_SIZE, LOOP_INTERVAL_START_MS, LOOP_INTERVAL_MAX_MS, RATE_LIMIT_PAUSE_MS, LOOP_MAX_CONSECUTIVE_REFUSALS, GIF_SESSION_MS, GIF_SESSION_MAX_MS, GIF_LOOP_FRAMES, GIF_UPLOAD_TIMEOUT_MS, type GifDpResult } from "./gif-dp.js";

/** Live GIF session state, kept across reconnects of the same attempt. */
interface GifResume {
  frames: Buffer[]; frameHashes: string[]; N: number; candidates: number; minPairDiff: number;
  sessionMs: number; sessionStart: number; sessionEnd: number; nextDelayMs: number; nextAt: number;
  idxPos: number; accepted: number; refused: number; rateLimits: number; consecutiveRateLimits: number; consecutiveRefusals: number; phaseARateLimits: number;
  firstFrameConfirmed: boolean; reconnects: number; stopRequested: boolean; waits: number;
  viewerChanged: number; viewerSame: number; viewerUnavailable: number; lastViewerHash: string | null;
  burstRequested: boolean; burst: boolean; burstGroup: number; burstFellBack: boolean; proof: ProofEvent[];
}
/** Raw-experiment matrix state, kept in DATA_DIR so the order and the stop streaks survive restarts. */
function loadRawState(p: string): RawMatrixState {
  try {
    return { ...EMPTY_RAW_STATE, ...(JSON.parse(fs.readFileSync(p, "utf8")) as Partial<RawMatrixState>) };
  } catch {
    return { ...EMPTY_RAW_STATE, attempted: [] };
  }
}
function saveRawState(p: string, st: RawMatrixState): void {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(st));
  } catch (err) {
    logger.warn({ err: String(err instanceof Error ? err.message : err).slice(0, 120) }, "[whatsapp] raw-exp state not saved");
  }
}
/** A socket closed mid-GIF-session: the attempt loop opens a new socket and the loop resumes. */
class TransientClose extends Error {
  name = "TransientClose";
}
/** Limit on GIF-session reconnects (each logged); the attempt loop has its own network limit too. */
export const GIF_MAX_RECONNECTS = 5;
const socketGen = new WeakMap<LinkSocket, number>();
const sockGen = (sock: LinkSocket): string => String(socketGen.get(sock) ?? "?");

/** Live GIF sessions by socket id. The Stop button (socket "gif-stop") ends the loop, then the device is unlinked. */
const gifSessions = new Map<string, { stop(): void }>();
export function stopGifSession(socketId: string): void {
  gifSessions.get(socketId)?.stop();
}

/**
 * WhatsApp linking over the WhatsApp Multi-Device WebSocket protocol (Baileys). No browser.
 *
 * One flow per Socket.IO connection. Events emitted to the owning socket only (same contract as before):
 *   step      { index: 0..5, status: "active" | "done" }
 *   status    { message, elapsedMs }        progress line while starting (every 10 s)
 *   qr        { dataUrl, expiresAt }        QR mode; refreshed on every Baileys `qr` event
 *   paircode  { code, expiresAt }           pairing mode; refreshed while waiting for approval
 *   success   {}                            profile picture set, device unlinked
 *   error     { message }                   human-readable, terminal for this attempt
 *
 * Connection lifecycle (per Baileys connection.update):
 *   qr → (user scans / enters code) → isNewLogin → close 515 restartRequired → new socket, same auth dir
 *   → open → set profile picture → logout (unlink) → success → session dir removed.
 */

export type PairMode = "qr" | "pairing";
/** "picture" = the existing static flow (default). "gif" = animated 3–4 s GIF flow (gif-dp.ts). */
export type DpType = "picture" | "gif";

/** What WhatsApp actually stored after a GIF upload (checked by fetching the profile picture URL). */
export interface StoredDpInfo {
  animated: boolean | null; // null = could not check
  format: "gif" | "jpeg" | "png" | "webp" | "unknown";
  frames: number;
}

export const BAILEYS_PACKAGE_VERSION = "7.2.4"; export const PROFILE_IMAGE_WIDTH = 2160; export const PROFILE_IMAGE_HEIGHT = 3840; // 9:16 4K fullscreen DP canvas (max; WhatsApp may compress server-side)
export const START_BUDGET_MS = 120_000; // launch until the first QR / pairing code
export const APPROVAL_BUDGET_MS = 240_000; // user time to approve on the phone (after QR / code shown)
export const PROGRESS_TICK_MS = 10_000; // "still working" heartbeat while starting
export const QR_TTL_MS = 20_000; // WhatsApp rotates QR codes roughly every 20-60 s (Baileys emits a new qr)
export const PAIR_CODE_TTL_MS = 120_000; // re-request a pairing code this often while waiting for approval
export const MAX_RECONNECTS = 8; // network-level reconnects per attempt before failing
export const MAX_CONCURRENT_FLOWS = Math.max(1, Number(process.env["WA_MAX_CONCURRENT"] ?? 3) || 3);
const BACKOFF_BASE_MS = 1_000; export const UNLINK_TIMEOUT_MS = 15_000; /* max wait for sock.logout() + connection close (auto-unlink) */ export const CONFIRM_MESSAGE_TIMEOUT_MS = 8_000; /* confirmation DM must never block auto-unlink */
const BACKOFF_MAX_MS = 15_000;

// ── Errors ──────────────────────────────────────────────────────────────────

export type WaErrorKind =
  | "start_timeout"
  | "timeout"
  | "auth_failure"
  | "disconnected"
  | "refused"
  | "pairing_failed"
  | "profile_failed"
  | "cancelled";

export class WaFlowError extends Error {
  constructor(
    public readonly kind: WaErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export function friendlyError(err: unknown): string {
  if (err instanceof GifDpError) return `${err.message} Click Try again.`;
  if (err instanceof WaFlowError) {
    switch (err.kind) {
      case "start_timeout":
        return `WhatsApp did not return a QR code within 2 minutes (${err.message}). Click Try again.`;
      case "timeout":
        return "Timed out waiting for approval on your phone (about 4 minutes). Click Try again, then approve it right after it appears.";
      case "auth_failure":
        return `WhatsApp unlinked this device (${err.message}). Click Try again. If it keeps failing, remove any old 'Fullscreen DP' device under WhatsApp → Linked Devices first.`;
      case "disconnected":
        return `WhatsApp closed the connection (${err.message}). Click Try again.`;
      case "refused":
        return `WhatsApp refused the link (${err.message}). Remove old linked devices (WhatsApp → Linked Devices, limit 4) and click Try again.`;
      case "pairing_failed":
        return `WhatsApp would not issue a pairing code (${err.message}). Check the number (country code, no 0) and click Try again.`;
      case "profile_failed":
        return `Linked, but the profile picture could not be set (${err.message}). Click Try again.`;
      case "cancelled":
        return "Cancelled.";
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `Could not connect to WhatsApp: ${msg.slice(0, 200)}. Click Try again.`;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** "+92 300-1234567" style input → digits only. Never log the full number. */
export function maskPhone(phone: string | undefined): string {
  if (!phone) return "(none)";
  return `•••${phone.slice(-4)}`;
}

/** Pairing codes are 8 characters; display as XXXX-XXXX. */
export function formatPairingCode(raw: string): string {
  const c = raw.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

/** "923001234567:12@s.whatsapp.net" → "923001234567@s.whatsapp.net". */
export function selfJid(id: string): string {
  const user = id.split(":")[0] ?? id;
  const num = user.split("@")[0] ?? user;
  return `${num}@s.whatsapp.net`;
}

export function statusCodeOf(err: unknown): number | undefined {
  const code = (err as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode;
  return typeof code === "number" ? code : undefined;
}

/** Exponential backoff for network-level reconnects: 1s, 2s, 4s … capped at 15s. */
export function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

// ── Injectable Baileys surface (the real socket is wrapped; tests use a fake) ──

export interface LinkSocket {
  ev: { on(event: string, fn: (...args: any[]) => void): unknown };
  user?: { id: string };
  authState: { creds: { registered?: boolean; me?: { id: string } } }; query?: (node: Record<string, unknown>) => Promise<unknown>;
  requestPairingCode(phone: string): Promise<string>;
  updateProfilePicture(jid: string, content: Buffer, dimensions?: { width: number; height: number }): Promise<void>;
  sendMessage(jid: string, content: { text: string }): Promise<unknown>;
  profilePictureUrl?(jid: string, type?: "preview" | "image", timeoutMs?: number): Promise<string | undefined>;
  logout(msg?: string): Promise<void>;
  end(error: Error | undefined): void;
}

export type SocketFactory = (config: Record<string, unknown>) => LinkSocket;
export type AuthLoader = (dir: string) => Promise<{ state: unknown; saveCreds: () => Promise<void> }>;

const realMakeSocket: SocketFactory = (config) =>
  makeWASocket(config as unknown as Parameters<typeof makeWASocket>[0]) as unknown as LinkSocket;
const realLoadAuth: AuthLoader = async (dir) => {
  const r = await useMultiFileAuthState(dir);
  return { state: r.state, saveCreds: r.saveCreds };
};

// Baileys wants a pino-like logger; keep its internals silent (our own [whatsapp] logs cover the flow).
const silentBaileysLogger = pino({ level: "silent" });

type Emitter = { to(id: string): { emit(event: string, payload?: unknown): void } };

export interface LinkAttemptOptions {
  socketId: string;
  mode: PairMode;
  /** Digits only with country code (validated by normalizePhone). Required for pairing mode. */
  phone?: string;
  /** 9:16 up to 2160x3840, full picture, edge-extension fill, never blur, quality 100; uploaded as the profile picture. */
  image: Buffer;
  /** GIF mode only: the processed animated GIF. When set, the GIF branch uploads it instead of `image`. */
  gif?: GifDpResult;
  /** Test hooks for the GIF ladder limits (defaults: 15 s per upload, 90 s ladder, 10 s rate-limit backoff). */
  gifUploadTimeoutMs?: number;
  gifLadderBudgetMs?: number;
  rateLimitBackoffMs?: number;
  rateLimitPauseMs?: number;
  gifSessionMs?: number;
  gifSessionMaxMs?: number;
  /** Pacing for the GIF loop: "safe" (default, 15 s) or "burst" (opt-in, 4 changes 2.75 s apart then 75 s). */
  pacing?: "safe" | "burst";
  /** Opt-in raw-format experiment (test account only). Off by default. */
  experimentRaw?: boolean;
  /** Test hook: where the raw matrix state is kept. Default DATA_DIR/raw-exp-state.json. */
  rawStatePath?: string;
  loopIntervalMs?: number;
  /** Clock for the session timer (tests use a fake one). */
  now?: () => number;
  /** Injectable check of what WhatsApp stored (tests stub it). */
  verifyStoredPicture?: (sock: LinkSocket, jid: string) => Promise<StoredDpInfo>;
  /** Fresh per attempt: DATA_DIR/baileys_auth/session-<socketId>. */
  authDir: string;
  io: Emitter;
  makeSocket?: SocketFactory;
  loadAuth?: AuthLoader;
  clearAuth?: (dir: string) => void;
  startBudgetMs?: number;
  approvalBudgetMs?: number;
  tickMs?: number;
  pairRefreshMs?: number; unlinkTimeoutMs?: number; /* tests shrink the auto-unlink wait */
  sleep?: (ms: number) => Promise<void>;
  /** Tests inject the stored-picture bytes; production fetches the own profile picture. */
  viewerFetch?: (sock: LinkSocket, jid: string) => Promise<Buffer | null>;
}

export interface LinkAttempt {
  done: Promise<void>;
  cancel(cause?: string): Promise<void>; /* resolves after auto-unlink cleanup */
}

type SocketOutcome =
  | { kind: "success" }
  | { kind: "restart"; reason: string }
  | { kind: "retry"; reason: string }
  | { kind: "fail"; error: WaFlowError };

interface ConnectionUpdate {
  connection?: "open" | "connecting" | "close";
  lastDisconnect?: { error?: unknown };
  qr?: string;
  isNewLogin?: boolean;
}

/**
 * Runs one linking attempt: creates Baileys sockets (re-created on restartRequired / backoff),
 * shows the QR or pairing code, waits for approval, sets the profile picture, unlinks, and resolves.
 * Every outcome is either resolved (success) or rejected with a WaFlowError (never a silent hang).
 */
/** Fetch the profile picture WhatsApp now serves and report whether it is still an animated GIF. */
/** Bytes of the own stored profile picture as WhatsApp serves it (viewer side), or null if unavailable. */
export async function fetchStoredPictureBytes(sock: LinkSocket, jid: string): Promise<Buffer | null> {
  if (!sock.profilePictureUrl) return null;
  const url = await sock.profilePictureUrl(jid, "image", 10_000).catch(() => undefined);
  if (!url) return null;
  // Fresh copy every time: a cached CDN response would falsely report changed=false.
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000), cache: "no-store", headers: { "Cache-Control": "no-cache", Pragma: "no-cache" } });
  if (!res.ok) throw new Error("http " + res.status);
  return Buffer.from(await res.arrayBuffer());
}

export async function verifyStoredPicture(sock: LinkSocket, jid: string): Promise<StoredDpInfo> {
  const unknown: StoredDpInfo = { animated: null, format: "unknown", frames: 0 };
  if (!sock.profilePictureUrl) return unknown;
  const url = await sock.profilePictureUrl(jid, "image", 15_000).catch(() => undefined);
  if (!url) return unknown;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return unknown;
  const buf = Buffer.from(await res.arrayBuffer());
  if (isGifBuffer(buf)) {
    const m = await sharp(buf, { animated: true }).metadata();
    const frames = m.pages ?? 1;
    return { animated: frames > 1, format: "gif", frames };
  }
  const sniff: StoredDpInfo["format"] =
    buf[0] === 0xff && buf[1] === 0xd8 ? "jpeg" : buf[0] === 0x89 && buf[1] === 0x50 ? "png" : buf.subarray(8, 12).toString("latin1") === "WEBP" ? "webp" : "unknown";
  return { animated: false, format: sniff, frames: 1 };
}

export function startLinkAttempt(o: LinkAttemptOptions): LinkAttempt {
  const makeSocket = o.makeSocket ?? realMakeSocket;
  const loadAuth = o.loadAuth ?? realLoadAuth;
  const clearAuth = o.clearAuth ?? ((dir: string) => fs.rmSync(dir, { recursive: true, force: true }));
  const startBudgetMs = o.startBudgetMs ?? START_BUDGET_MS;
  const approvalBudgetMs = o.approvalBudgetMs ?? APPROVAL_BUDGET_MS;
  const tickMs = o.tickMs ?? PROGRESS_TICK_MS;
  const pairRefreshMs = o.pairRefreshMs ?? PAIR_CODE_TTL_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sid = o.socketId;
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;
  const log = (msg: string, extra: Record<string, unknown> = {}) =>
    logger.info({ socketId: sid, elapsedMs: elapsed(), ...extra }, `[whatsapp] ${msg}`);

  let settled = false;
  let shown = false; // QR or pairing code visible to the user
  let activeSock: LinkSocket | null = null; let paired = false; /* companion exists on the phone once pairing is accepted */ let alreadyLoggedOut = false; let terminating = false; let stopCause: string | null = null; /* why this attempt ends: browser-disconnect | user-cancel | loggedOut | terminal-close:<code> | failure:<kind> */ const closedSocks = new WeakSet<LinkSocket>(); /* per socket: a close only affects the socket that closed */ const unlinkingSocks = new WeakSet<LinkSocket>(); /* our own logout closes the socket */ let gifResume: GifResume | null = null; /* live GIF session state, kept across reconnects */ let unlinkPromise: Promise<boolean> | null = null; const unlinkTimeoutMs = o.unlinkTimeoutMs ?? UNLINK_TIMEOUT_MS;
  let resolveDone!: () => void;
  let rejectDone!: (e: unknown) => void;
  const done = new Promise<void>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  let startTimer: ReturnType<typeof setTimeout> | null = null;
  let approvalTimer: ReturnType<typeof setTimeout> | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let pairRefresh: ReturnType<typeof setInterval> | null = null; // pairing-code rotation for the current socket
  let lastStatus = "no connection update yet";

  const clearTimers = () => {
    if (startTimer) clearTimeout(startTimer);
    if (approvalTimer) clearTimeout(approvalTimer);
    if (ticker) clearInterval(ticker);
    if (pairRefresh) clearInterval(pairRefresh);
    startTimer = approvalTimer = null;
    ticker = pairRefresh = null;
  };

  const withTimeout = async <T,>(p: Promise<T>, ms: number, label: string): Promise<T> => { let timer: NodeJS.Timeout | undefined; try { return await Promise.race([p, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms); })]); } finally { if (timer) clearTimeout(timer); } }; const unlink = (sock: LinkSocket, reason: string): Promise<boolean> => { if (unlinkPromise) return unlinkPromise; unlinkPromise = (async (): Promise<boolean> => { unlinkingSocks.add(sock); const meId = sock.authState.creds.me?.id ?? sock.user?.id; if (alreadyLoggedOut) { log("auto-unlink already confirmed by 401 loggedOut; cleaning session creds", { reason }); } else if (!paired && !meId) { log("auto-unlink skipped: device was never paired", { reason }); try { sock.end(undefined); } catch { /* ignore */ } if (activeSock === sock) activeSock = null; clearAuth(o.authDir); return false; } else { log("auto-unlink start: calling sock.logout() to remove companion device from Linked Devices", { reason }); if (sock.query && meId) { try { await sock.query({ tag: "iq", attrs: { to: "s.whatsapp.net", type: "set", xmlns: "md" }, content: [{ tag: "remove-companion-device", attrs: { jid: meId, reason: "user_initiated" } }] }); log("auto-unlink: WhatsApp acknowledged remove-companion-device", { reason }); } catch (err) { log("auto-unlink: remove-companion-device not acknowledged; continuing with sock.logout()", { reason, err: String(err).slice(0, 160) }); } } let closeCode: number | undefined; let resolveClose: () => void = () => undefined; const closed = new Promise<void>((resolve) => { resolveClose = resolve; }); try { sock.ev.on("connection.update", (u: ConnectionUpdate) => { if (u.connection === "close") { closeCode = statusCodeOf(u.lastDisconnect?.error); resolveClose(); } }); } catch { /* socket already gone */ } let lastErr: unknown = null; for (let attemptNo = 1; attemptNo <= 2; attemptNo++) { try { await withTimeout(sock.logout("Fullscreen DP AI: auto-unlinking device after profile picture set"), unlinkTimeoutMs, "sock.logout()"); log("sock.logout() resolved; waiting for connection close to confirm unlink", { reason, attempt: attemptNo }); lastErr = null; break; } catch (err) { lastErr = err; log("sock.logout() attempt failed", { reason, attempt: attemptNo, err: String(err).slice(0, 160) }); if (String(err).includes("timed out")) break; if (attemptNo < 2) await sleep(1_000); } } if (!lastErr) { await Promise.race([closed, sleep(Math.min(3_000, unlinkTimeoutMs))]); log(closeCode === 401 ? "auto-unlink confirmed: connection closed 401 loggedOut, companion removed" : "auto-unlink done: WhatsApp acknowledged logout, close code " + String(closeCode ?? "pending"), { reason, closeCode: closeCode ?? null }); } else { log("auto-unlink FAILED after retries; device may need manual removal in Linked Devices", { reason, err: String(lastErr).slice(0, 160) }); } } try { sock.end(undefined); } catch { /* already closed */ } if (activeSock === sock) activeSock = null; clearAuth(o.authDir); log("session creds cleaned after auto-unlink", { reason }); return true; })(); return unlinkPromise; }; const fail = (error: WaFlowError) => {
    if (settled) return;
    settled = true;
    clearTimers();
    log("attempt failed; auto-unlinking device before settling", { kind: error.kind, reason: error.message }); terminating = true; const sockToUnlink = activeSock; void (async () => { if (sockToUnlink) await unlink(sockToUnlink, "failure:" + error.kind); rejectDone(error); })();
  };

  const succeed = () => {
    if (settled) return;
    settled = true;
    clearTimers();
    resolveDone();
  };

  const markShown = () => {
    if (shown) return;
    shown = true;
    if (startTimer) clearTimeout(startTimer);
    startTimer = null;
    if (ticker) clearInterval(ticker);
    ticker = null;
    approvalTimer = setTimeout(() => fail(new WaFlowError("timeout", "approval window expired")), approvalBudgetMs);
    log("waiting for approval", { approvalBudgetS: Math.round(approvalBudgetMs / 1000) });
  };

  const emit = (event: string, payload?: unknown) => o.io.to(sid).emit(event, payload);

  // Start budget: no QR / code within the window → clear, actionable failure.
  startTimer = setTimeout(() => {
    fail(new WaFlowError("start_timeout", lastStatus));
  }, startBudgetMs);
  ticker = setInterval(() => {
    if (settled || shown) return;
    emit("status", { message: `Starting WhatsApp… still working (${Math.round(elapsed() / 1000)}s)`, elapsedMs: elapsed() });
  }, tickMs);
  emit("step", { index: 0, status: "active" });
  log("attempt start", { mode: o.mode, phone: maskPhone(o.phone), startBudgetS: Math.round(startBudgetMs / 1000) });

  /** One Baileys socket generation. Resolves with what the attempt loop should do next. */
  const runSocket = async (gen: number): Promise<SocketOutcome> => {
    const auth = await loadAuth(o.authDir);
    const sock = makeSocket({
      auth: auth.state,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      printQRInTerminal: false,
      logger: silentBaileysLogger,
      getMessage: async () => undefined,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
    });
    activeSock = sock;
    socketGen.set(sock, gen);
    log("socket created", { gen, protocol: DEFAULT_CONNECTION_CONFIG.version.join("."), baileys: BAILEYS_PACKAGE_VERSION });

    return new Promise<SocketOutcome>((resolve) => {
      let finished = false;
      let finishing = false; // true once we are unlinking after success
      let pairRequested = false;
      const end = (outcome: SocketOutcome) => {
        if (finished) return;
        finished = true;
        if (pairRefresh) clearInterval(pairRefresh);
        pairRefresh = null;
        resolve(outcome);
      };

      const requestCode = async () => {
        if (!o.phone) return;
        try {
          const raw = await sock.requestPairingCode(o.phone);
          const code = formatPairingCode(raw);
          log("pairing code issued", { code: "XXXX-XXXX" }); // the code itself is never logged
          markShown();
          emit("paircode", { code, expiresAt: Date.now() + pairRefreshMs });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log("pairing code request failed", { err: msg.slice(0, 200) });
          if (!finished && !finishing) fail(new WaFlowError("pairing_failed", msg.slice(0, 160)));
        }
      };

      sock.ev.on("creds.update", () => { if (sock.authState.creds.me?.id) paired = true;
        auth.saveCreds().catch((err: unknown) => log("saveCreds failed", { err: String(err).slice(0, 160) }));
      });

      sock.ev.on("connection.update", (u: ConnectionUpdate) => {
        if (u.connection === "close") closedSocks.add(sock);
        if (settled) return;
        const code = statusCodeOf(u.lastDisconnect?.error);
        const registered = sock.authState.creds.registered === true;
        lastStatus = `connection=${u.connection ?? "-"} statusCode=${code ?? "-"}`;
        log("connection.update", {
          gen,
          connection: u.connection,
          statusCode: code,
          qr: Boolean(u.qr),
          isNewLogin: u.isNewLogin ?? false,
          registered,
        });

        if (u.isNewLogin) {
          emit("step", { index: 0, status: "done" });
          emit("step", { index: 1, status: "done" });
          paired = true; log("authenticated (pairing accepted); companion device exists and will be auto-unlinked");
        }

        if (u.qr && o.mode === "qr" && !finishing) {
          const qr = u.qr;
          qrToDataUrl(qr)
            .then((dataUrl) => {
              if (settled || finishing) return;
              markShown();
              emit("status", { message: "", elapsedMs: 0 });
              emit("qr", { dataUrl, expiresAt: Date.now() + QR_TTL_MS });
              log("qr emitted", { qrRefresh: true });
            })
            .catch((err: unknown) => log("qr render failed", { err: String(err).slice(0, 160) }));
        }

        if (u.qr && o.mode === "pairing" && !registered && !pairRequested) {
          pairRequested = true;
          void requestCode();
          if (pairRefresh) clearInterval(pairRefresh);
          pairRefresh = setInterval(() => {
            if (!settled && !finished && !finishing && sock.authState.creds.registered !== true) void requestCode();
          }, pairRefreshMs);
        }

        if (u.connection === "open") {
          if (!registered && !sock.authState.creds.me?.id && !sock.user?.id && gen < 2) { // QR login never sets creds.registered (pairing-only); creds.me/sock.user is the QR identity. After restartRequired (gen>=2) open means authenticated: proceed at once, never wait for history sync (syncFullHistory:false).
            // Opened without credentials: nothing to finish yet; wait for the approval close/restart.
            log("open without identity yet (waiting for creds)");
            return;
          }
          if (finishing) return;
          paired = true; finishing = true;
          void finishLink(sock).then(
            () => {
              end({ kind: "success" });
            },
            (err: unknown) => {
              if (err instanceof TransientClose) { end({ kind: "retry", reason: "socket closed mid-GIF session; resuming on a new socket" }); return; }
              end({ kind: "fail", error: err instanceof WaFlowError ? err : new WaFlowError("profile_failed", String(err).slice(0, 160)) });
            },
          );
        }

        if (u.connection === "close") {
          if (unlinkingSocks.has(sock)) return; // our own logout closes the socket; finishLink() already resolves
          if (finishing && !o.gif) return; // picture path: unchanged
          if (pairRefresh) clearInterval(pairRefresh);
          pairRefresh = null;
          let next = classifyClose(code, registered, u);
          if (next.kind === "fail") stopCause = code === 401 ? "loggedOut" : `terminal-close:${code ?? "-"}`;
          if (next.kind !== "fail" && o.gif && gifResume) {
            // Mid-GIF-session transient close (515 restartRequired, 428/408/503): this socket only. Count it, cap it.
            gifResume.reconnects++;
            if (gifResume.reconnects > GIF_MAX_RECONNECTS) {
              stopCause = "reconnect-limit";
              next = { kind: "fail", error: new WaFlowError("disconnected", `WhatsApp closed the connection ${gifResume.reconnects} times during the GIF session`) };
            }
          }
          log("socket closed", { gen, statusCode: code ?? null, action: next.kind, cause: next.kind === "fail" ? stopCause : "transient", gifSession: gifResume !== null, framesAccepted: gifResume?.accepted ?? 0, reconnects: gifResume?.reconnects ?? 0, limit: GIF_MAX_RECONNECTS });
          /* keep activeSock so fail() can auto-unlink on a terminal close */ end(next);
        }
      });
    });
  };

  /** After open: set the profile picture from the processed image, unlink the device, report success. */
  /**
   * GIF mode, live loop (round 4). Routes refused live (2026-12-20): animated GIF, animated WebP and
   * 1080×1920 frames (all "not-acceptable"), so they are skipped.
   *  - Frames: distinct frames only (near-duplicates skipped), up to GIF_LOOP_FRAMES, 405×720 JPEG.
   *  - Pacing: base 15 s between changes. A rate limit holds the SAME frame for 60 s, then 120 s (cap).
   *    No retries inside a penalty. Frame 1 must be accepted before the session starts (3 waits max).
   *  - Viewer check: after each accepted frame, the stored picture is fetched and hashed. The log line
   *    "viewer-check frame=N hash=… changed=…" says whether WhatsApp shows the new frame.
   *  - Session: 600 s by default (max 600 s). Stop, time limit, or a terminal cause end it; success is emitted,
   *    then the device is unlinked.
   *  - Reconnect: a close that is not ours (515, 428/408/503) ends only that socket. The session state is
   *    kept in gifResume; the attempt opens a new socket and the loop resumes on the same frame.
   * Causes are logged distinctly (browser-disconnect, user-cancel, stop-button, loggedOut, terminal-close:<code>,
   * reconnect-limit, attempt-settled).
   */
  const runGifLadder = async (sock: LinkSocket, jid: string, gif: GifDpResult): Promise<void> => {
    const startAt = Date.now();
    const uploadTimeoutMs = o.gifUploadTimeoutMs ?? GIF_UPLOAD_TIMEOUT_MS;
    const clock = o.now ?? (() => Date.now());
    const W = FRAME_CYCLE_SIZE.width;
    const H = FRAME_CYCLE_SIZE.height;

    class StopLadder extends Error {
      name = "GifLadderStopped";
    }
    type Exit = "stopped" | "cancelled" | "transient" | "time-limit" | "refused" | "burst-rate-stop" | "rate-stop";

    let st = gifResume;
    if (!st) {
      const sessionMs = Math.min(o.gifSessionMs ?? GIF_SESSION_MS, o.gifSessionMaxMs ?? GIF_SESSION_MAX_MS);
      const plan = await planLoopFrames(gif.source, gif.keep, GIF_LOOP_FRAMES, W, H);
      const burstReq = o.pacing === "burst";
      /** Burst: 4 evenly spread frames (story arc). Safe: the full distinct loop. */
      const pickFrames = burstReq ? burstFrameIndices(plan.frames.length) : plan.frames.map((_, i) => i);
      st = {
        frames: pickFrames.map((i) => plan.frames[i]!), frameHashes: pickFrames.map((i) => plan.frameHashes[i]!), N: pickFrames.length, candidates: plan.candidates,
        minPairDiff: plan.minPairDiff, sessionMs, sessionStart: 0, sessionEnd: 0,
        nextDelayMs: burstReq ? BURST_SPACING_MS : (o.loopIntervalMs ?? LOOP_INTERVAL_START_MS), nextAt: 0,
        idxPos: 0, accepted: 0, refused: 0, rateLimits: 0, consecutiveRateLimits: 0, consecutiveRefusals: 0, phaseARateLimits: 0,
        firstFrameConfirmed: false, reconnects: 0, stopRequested: false, waits: 0,
        viewerChanged: 0, viewerSame: 0, viewerUnavailable: 0, lastViewerHash: null,
        burstRequested: burstReq, burst: burstReq, burstGroup: burstReq ? 1 : 0, burstFellBack: false, proof: [],
      };
      gifResume = st;
      log("gif dp: routes skipped (refused by WhatsApp live, 2026-12-20)", { gif: "not-acceptable", "animated-webp": "not-acceptable", "frame-1080x1920": "not-acceptable" });
      log("gif dp: loop frames chosen", { candidates: plan.candidates, framesPerLoop: st.N, minPairDiff: plan.minPairDiff, sampledPages: plan.indices, frameHashes: plan.frameHashes, sessionMs, startIntervalMs: st.nextDelayMs });
      if (st.N < 8) log("gif dp: fewer than 8 visibly distinct frames in this GIF; the loop uses " + st.N, { framesPerLoop: st.N });
    }
    const S = st;
    const N = S.N;
    /** Proof log: every attempt, viewer check and mode change, with time since the flow started. */
    const pushProof = (kind: string, data: Record<string, unknown>) => {
      S.proof.push({ t: Date.now() - startAt, ts: new Date().toISOString(), kind, ...data });
    };
    gifSessions.set(o.socketId, { stop: () => { S.stopRequested = true; log("gif session: Stop button pressed", { source: "stop-button", framesAccepted: S.accepted }); } });

    const sessionEvent = (state: string, extra: Record<string, unknown> = {}) =>
      emit("gif-session", {
        state,
        endsAt: Date.now() + Math.max(0, S.sessionEnd - clock()),
        nextAt: S.nextAt ? Date.now() + Math.max(0, S.nextAt - clock()) : null,
        sessionMs: S.sessionMs, framesAccepted: S.accepted, framesPerLoop: N, distinctFrames: N,
        intervalMs: S.nextDelayMs, limited: S.consecutiveRateLimits > 0,
        burst: S.burst,
        rateLimits: S.rateLimits, refused: S.refused, reconnects: S.reconnects,
        viewerChanged: S.viewerChanged, viewerSame: S.viewerSame,
        ...extra,
      });
    const progressOf = (leftMs: number) => Math.min(95, 70 + Math.round(25 * (1 - leftMs / S.sessionMs)));
    const progress = (percent: number, message: string) => {
      emit("progress", { percent, message, elapsedMs: Date.now() - startAt });
      emit("status", { message, elapsedMs: Date.now() - startAt });
      log("gif progress", { percent, message, gen: sockGen(sock) });
    };
    /** Only this socket's own state counts. A close on an older socket never reaches this check. */
    const stopped = () => settled || stopCause !== null || S.stopRequested || closedSocks.has(sock);
    const classify = (): Exit => {
      if (S.stopRequested) return "stopped";
      if (stopCause !== null) {
        log("gif session cancelled", { cause: stopCause, framesAccepted: S.accepted });
        return "cancelled";
      }
      if (closedSocks.has(sock)) return "transient";
      log("gif session cancelled", { cause: "attempt-settled", framesAccepted: S.accepted });
      return "cancelled";
    };

    type Upload = "accepted" | "refused" | "rate-limited" | "timeout" | "error";
    /** One profile-picture IQ on THIS socket. Refused and rate-limited are final for that attempt. */
    const upload = async (image: Buffer, meta: Record<string, unknown>): Promise<{ result: Upload; response: string | null }> => {
      if (!sock.query) throw new Error("socket cannot send the profile IQ");
      for (let i = 1; i <= 3; i++) {
        if (stopped()) throw new StopLadder();
        const t0 = Date.now();
        try {
          await withTimeout(
            sock.query({
              tag: "iq",
              attrs: { to: "s.whatsapp.net", type: "set", xmlns: "w:profile:picture" },
              content: [
                { tag: "picture", attrs: { type: "image" }, content: image },
                { tag: "picture", attrs: { type: "preview" }, content: gif.preview },
              ],
            }),
            uploadTimeoutMs,
            "profile upload",
          );
          log("DP attempt accepted", { ts: new Date().toISOString(), ...meta, bytes: image.length, attempt: i, elapsedMs: Date.now() - t0, result: "accepted", gen: sockGen(sock) });
          pushProof("attempt", { frame: meta.frame ?? null, loop: meta.loop ?? null, result: "accepted", bytes: image.length, attempt: i });
          return { result: "accepted", response: null };
        } catch (err) {
          const msg = String(err instanceof Error ? err.message : err).slice(0, 160);
          const result: Upload = /not-acceptable/.test(msg) ? "refused" : /rate-overlimit|overlimit/i.test(msg) ? "rate-limited" : /timed out/.test(msg) ? "timeout" : "error";
          log("DP attempt rejected", { ts: new Date().toISOString(), ...meta, bytes: image.length, attempt: i, elapsedMs: Date.now() - t0, result, whatsappResponse: msg, gen: sockGen(sock) });
          pushProof("attempt", { frame: meta.frame ?? null, loop: meta.loop ?? null, result, attempt: i, whatsappResponse: msg });
          if (result !== "error") return { result, response: msg };
          if (/Connection Closed|closed/i.test(msg) || closedSocks.has(sock)) throw new StopLadder();
          if (i < 3) await sleep(1200 * i);
        }
      }
      return { result: "error", response: null };
    };

    /** Wait in 1 s steps so Stop, cancel and a closed socket are noticed quickly. Session cap only once it started. */
    const waitFor = async (ms: number) => {
      for (let left = ms; left > 0; left -= 1000) {
        if (stopped() || (S.firstFrameConfirmed && clock() >= S.sessionEnd)) return;
        const capMs = S.firstFrameConfirmed ? Math.max(1, S.sessionEnd - clock()) : Number.POSITIVE_INFINITY;
        await sleep(Math.min(1000, left, capMs));
      }
    };

    /** Viewer check: fetch the stored picture, hash it, compare with the previous check. */
    const viewerCheck = async (frame: number, loop: number): Promise<void> => {
      const fetchFn = o.viewerFetch ?? fetchStoredPictureBytes;
      let bytes: Buffer | null = null;
      try {
        bytes = await withTimeout(fetchFn(sock, jid), 10_000, "viewer-check");
      } catch (err) {
        log("viewer-check unavailable", { frame, loop, err: String(err instanceof Error ? err.message : err).slice(0, 120) });
      }
      if (!bytes) { S.viewerUnavailable++; pushProof("viewer", { frame, loop, changed: "unavailable" }); return; }
      const hash = sha8(bytes);
      const changed = hashChanged(S.lastViewerHash, hash);
      S.lastViewerHash = hash;
      if (changed) S.viewerChanged++; else S.viewerSame++;
      pushProof("viewer", { frame, loop, hash, changed });
      log(`viewer-check frame=${frame} hash=${hash} changed=${changed}`, { loop, setFrameHash: S.frameHashes[(frame - 1) % N], gen: sockGen(sock) });
      if (!changed) log("viewer-check: stored picture unchanged after an accepted frame (WhatsApp caching, or identical bytes); repeated values are a bug to investigate", { frame, hash });
    };

    const meta = (frame: number, loop: number) => ({ method: "gif-loop", format: "jpeg", width: W, height: H, frame, of: N, loop, frameHash: S.frameHashes[(frame - 1) % N] });

    let exit: Exit = "time-limit";
    try {
      if (S.reconnects > 0 && S.firstFrameConfirmed) {
        progress(progressOf(Math.max(0, S.sessionEnd - clock())), `Reconnected: resuming the animation on frame ${(S.idxPos % N) + 1} of ${N}`);
      }

      // Phase A: frame 1 must be accepted before the session starts. Up to 3 rate-limit waits (60 s, 120 s, 120 s).
      if (!S.firstFrameConfirmed) {
        progress(S.reconnects > 0 ? 70 : 65, `Starting the animation: sending frame 1 of ${N} (${W}×${H})…`);
        let first = await upload(S.frames[0]!, meta(1, 1));
        while (first.result === "rate-limited" && S.phaseARateLimits < 3) {
          S.phaseARateLimits++;
          S.rateLimits++;
          const waitMs = rateLimitPenaltyMs(S.phaseARateLimits);
          progress(68, `WhatsApp is limiting profile-picture changes: holding frame 1 for ${Math.round(waitMs / 1000)} s…`);
          log("rate-overlimit before frame 1: holding frame 1, one retry after the penalty", { waitMs, attempt: S.phaseARateLimits });
          await waitFor(waitMs);
          if (stopped()) throw new StopLadder();
          first = await upload(S.frames[0]!, meta(1, 1));
        }
        if (S.stopRequested) throw new WaFlowError("cancelled", "stopped before the first frame");
        if (first.result !== "accepted") {
          log("DP failed: first frame not accepted", { result: first.result, whatsappResponse: first.response });
          await unlink(sock, "gif_failed");
          throw new WaFlowError(
            "profile_failed",
            first.result === "rate-limited"
              ? "WhatsApp is limiting profile-picture changes right now. Wait a few minutes, then try again"
              : "WhatsApp did not accept the first frame of your GIF. Try again, or use a smaller GIF",
          );
        }
        S.firstFrameConfirmed = true;
        S.accepted = 1;
        S.idxPos = 1;
        S.consecutiveRateLimits = 0;
        S.nextDelayMs = S.burst ? BURST_SPACING_MS : (o.loopIntervalMs ?? LOOP_INTERVAL_START_MS);
        S.sessionStart = clock();
        S.sessionEnd = S.sessionStart + S.sessionMs;
        log("gif session live", { sessionMs: S.sessionMs, framesPerLoop: N, paceMs: S.nextDelayMs, gen: sockGen(sock) });
        sessionEvent("live", { frame: 1, loop: 1 });
        await viewerCheck(1, 1);
      }

      // Phase B: one change per pace step. A rate limit holds the same frame for the penalty.
      for (;;) {
        const delay = S.nextDelayMs;
        S.nextAt = clock() + delay;
        S.waits++;
        sessionEvent("waiting", { nextInMs: delay, frame: (S.idxPos % N) + 1, loop: Math.floor(S.idxPos / N) + 1 });
        await waitFor(delay);
        if (S.stopRequested) { exit = "stopped"; break; }
        if (stopped()) { exit = classify(); break; }
        if (clock() >= S.sessionEnd) { exit = "time-limit"; break; }

        const pos = S.idxPos % N;
        const loop = Math.floor(S.idxPos / N) + 1;
        const leftMs = Math.max(0, S.sessionEnd - clock());
        progress(progressOf(leftMs), `Animating live: frame ${pos + 1} of ${N} (loop ${loop}) · ${Math.ceil(leftMs / 1000)} s left`);
        sessionEvent("live", { frame: pos + 1, loop });

        const r = await upload(S.frames[pos]!, meta(pos + 1, loop));
        if (r.result === "accepted") {
          S.accepted++;
          S.consecutiveRateLimits = 0;
          if (S.burst) {
            S.burstGroup++;
            S.nextDelayMs = burstNextDelayMs(S.burstGroup);
            if (S.burstGroup >= BURST_GROUP_SIZE) S.burstGroup = 0;
          } else {
            S.nextDelayMs = o.loopIntervalMs ?? LOOP_INTERVAL_START_MS;
          }
          S.idxPos++;
          await viewerCheck(pos + 1, loop);
        } else if (r.result === "rate-limited") {
          S.rateLimits++;
          S.consecutiveRateLimits++;
          if (S.burst) {
            // Burst got a rate limit: fall back to the safe 15 s cadence for the rest of the session.
            S.burst = false; S.burstGroup = 0; S.burstFellBack = true;
            log("mode-fallback", { from: "burst", to: "safe-15s", reason: "rate-overlimit", frame: pos + 1, loop, rateLimits: S.rateLimits, ts: new Date().toISOString() });
            pushProof("mode-fallback", { from: "burst", to: "safe-15s", frame: pos + 1, loop, reason: "rate-overlimit" });
          }
          S.nextDelayMs = rateLimitPenaltyMs(S.consecutiveRateLimits);
          // Auto-stop (then unlink, via the normal session-end path). Burst: 2nd rate-overlimit. Ban-safe: 3rd.
          const stopAt = S.burstRequested ? BURST_MAX_RATE_LIMITS : SAFE_MAX_RATE_LIMITS;
          if (S.rateLimits >= stopAt) {
            log(S.burstRequested ? "burst: auto-stop after repeated rate-overlimits" : "safe: auto-stop after repeated rate-overlimits", { rateLimits: S.rateLimits, framesAccepted: S.accepted, ts: new Date().toISOString() });
            exit = S.burstRequested ? "burst-rate-stop" : "rate-stop";
            break;
          }
          log("rate-overlimit: holding this frame, no rapid retries", { frame: pos + 1, loop, holdMs: S.nextDelayMs, consecutive: S.consecutiveRateLimits, ts: new Date().toISOString() });
        } else {
          S.refused++;
          S.consecutiveRefusals++;
          S.idxPos++;
          if (S.consecutiveRefusals >= LOOP_MAX_CONSECUTIVE_REFUSALS) { exit = "refused"; break; }
        }
      }
    } catch (err) {
      if (!(err instanceof StopLadder)) throw err;
      exit = classify();
    }

    if (exit === "transient") {
      // The close handler already counted this reconnect and ended the socket; the attempt opens a new one.
      const frame = (S.idxPos % N) + 1;
      const loop = Math.floor(S.idxPos / N) + 1;
      log("gif session: resuming on a new socket, same frame", { reconnect: S.reconnects, limit: GIF_MAX_RECONNECTS, frame, loop, framesAccepted: S.accepted, gen: sockGen(sock), ts: new Date().toISOString() });
      sessionEvent("reconnecting", { frame, loop, reconnect: S.reconnects });
      throw new TransientClose();
    }

    gifSessions.delete(o.socketId);
    const sessionSeconds = Math.round((clock() - S.sessionStart) / 1000);
    const loops = Math.floor(S.idxPos / N);
    log("gif session ended", { reason: exit, framesAccepted: S.accepted, framesRefused: S.refused, rateLimits: S.rateLimits, reconnects: S.reconnects, loops, sessionSeconds, viewerChanged: S.viewerChanged, viewerSame: S.viewerSame, viewerUnavailable: S.viewerUnavailable, ts: new Date().toISOString() });

    {
      const proof = proofSummary({
        mode: S.burstRequested ? "burst" : "safe-15s",
        burstFellBack: S.burstFellBack,
        experimentRaw: o.experimentRaw === true,
        pacing: { startIntervalMs: LOOP_INTERVAL_START_MS, holdMs: BURST_HOLD_MS, burstSpacingMs: BURST_SPACING_MS, burstGroup: S.burstGroup, maxAttemptsPer60s: MAX_ATTEMPTS_PER_60S, sessionMs: S.sessionMs },
        result: { reason: exit, framesAccepted: S.accepted, framesRefused: S.refused, rateLimits: S.rateLimits, reconnects: S.reconnects, sessionSeconds, framesPerLoop: N, viewerChanged: S.viewerChanged, viewerSame: S.viewerSame, viewerUnavailable: S.viewerUnavailable },
        events: [...rawProofEvents, ...S.proof],
      });
      emit("proof", { text: proofText(proof), json: proof });
      log("proof log ready", { events: proof.events.length, reason: exit });
    }
    if (exit === "cancelled") return; // the cancel path unlinks; no success is reported
    if (!S.firstFrameConfirmed) throw new WaFlowError("cancelled", "stopped before the first frame");

    // Success: show the result first, then unlink.
    progress(90, "Session ended: checking the picture and unlinking this device…");
    await sleep(3000);
    const stored = await (o.verifyStoredPicture ?? verifyStoredPicture)(sock, jid).catch(() => ({ animated: null, format: "unknown" as const, frames: 0 }));
    log("gif dp: stored picture check", { animated: stored.animated, format: stored.format, frames: stored.frames });
    emit("step", { index: 4, status: "done" });
    emit("step", { index: 5, status: "done" });
    progress(100, `Done: ${S.accepted} frames set live. Unlinking this device.`);
    emit("success", {
      dpType: "gif",
      method: "gif-loop",
      methodLabel: `live frame loop (${N} distinct frames, looping while the session is open)`,
      animatedLive: true,
      reason: exit,
      framesAccepted: S.accepted,
      framesRefused: S.refused,
      rateLimits: S.rateLimits,
      reconnects: S.reconnects,
      framesPerLoop: N,
      distinctFrames: N,
      candidateFrames: S.candidates,
      minPairDiff: S.minPairDiff,
      loops,
      sessionSeconds,
      changeIntervalSeconds: Math.round(LOOP_INTERVAL_START_MS / 1000),
      mode: S.burstRequested ? "burst" : "safe-15s",
      burstFellBack: S.burstFellBack,
      viewerChanged: S.viewerChanged,
      viewerSame: S.viewerSame,
      viewerUnavailable: S.viewerUnavailable,
      partial: exit === "refused",
      static: false,
      animated: stored.animated,
      storedFormat: stored.format,
      frames: S.accepted,
    });
    log("DP set", { at: new Date().toISOString(), dpType: "gif", method: "gif-loop", framesAccepted: S.accepted, reason: exit, sessionSeconds, reconnects: S.reconnects, viewerChanged: S.viewerChanged, viewerSame: S.viewerSame });

    const why = exit === "stopped" ? "you stopped the animation" : exit === "refused" ? "WhatsApp refused frames repeatedly" : exit === "burst-rate-stop" ? "WhatsApp limited burst changes twice, so the session stopped" : exit === "rate-stop" ? "WhatsApp limited changes repeatedly, so the session stopped early to keep your account safe" : "the session time ended";
    try {
      await withTimeout(sock.sendMessage(jid, {
        text: `✅ *Fullscreen DP AI*\n\nYour profile picture animated live for ${sessionSeconds} s (${S.accepted} frame changes, ${why}).\n\nWhatsApp keeps the last frame as your picture now. This device is now unlinked automatically. No manual removal needed.`,
      }), CONFIRM_MESSAGE_TIMEOUT_MS, "sendMessage");
    } catch {
      /* confirmation is a bonus */
    }
    await unlink(sock, `dp_session_end_${exit}`);
  };

  /** Raw-format experiment: one format per linked session, bytes sent without generateProfilePicture. */
  const rawProofEvents: ProofEvent[] = [];
  const flowStartAt = Date.now();
  const runRawExperiment = async (sock: LinkSocket, jid: string, gif: GifDpResult): Promise<boolean> => {
    const statePath = o.rawStatePath ?? path.join(getDataDir(), "raw-exp-state.json");
    const st0 = loadRawState(statePath);
    const fmt = nextRawFormat(st0);
    if (!fmt) {
      log("raw-exp: matrix stopped or finished; no raw attempt this session", { stopped: st0.stopped, stopReason: st0.stopReason, attempted: st0.attempted });
      return false;
    }
    const fetchFn = o.viewerFetch ?? fetchStoredPictureBytes;
    const storedBytes = async (): Promise<Buffer | null> => {
      try { return await withTimeout(fetchFn(sock, jid), 10_000, "raw viewer"); } catch { return null; }
    };
    const beforeBytes = await storedBytes();
    const beforeHash = beforeBytes ? sha8(beforeBytes) : "none";
    const image = await buildRawFormat(fmt, gif.gif);
    const sent = identifyImage(image);
    let server: RawServerResult = "other";
    let serverMsg = "";
    try {
      if (!sock.query) throw new Error("socket cannot send the raw profile IQ");
      await withTimeout(sock.query(buildProfileIq(image, gif.preview) as unknown as Record<string, unknown>), o.gifUploadTimeoutMs ?? GIF_UPLOAD_TIMEOUT_MS, "raw profile upload");
      server = "accepted";
    } catch (err) {
      serverMsg = String(err instanceof Error ? err.message : err).slice(0, 160);
      server = /not-acceptable/.test(serverMsg) ? "not-acceptable" : /overlimit/i.test(serverMsg) ? "rate-overlimit" : "other";
    }
    await sleep(3000);
    const after = await storedBytes();
    const stored = after ? identifyImage(after) : null;
    const storedHash = after ? sha8(after) : "none";
    const viewerChanged = storedHash !== beforeHash;
    const storedAnimated = stored?.animated === true;
    const storedMagic = stored ? stored.magic.slice(0, 16) : "none";
    const magic = sent.magic.slice(0, 16);
    log(`raw-exp format=${fmt} bytes=${image.length} magic=${magic} frames=${sent.frames} server=${server} storedMagic=${storedMagic} storedAnimated=${storedAnimated} storedHash=${storedHash} viewerChanged=${viewerChanged}`, {
      format: fmt, bytes: image.length, magic, frames: sent.frames, server, whatsappResponse: serverMsg || null,
      storedFormat: stored?.format ?? "unknown", storedFrames: stored?.frames ?? 0, beforeHash, gen: sockGen(sock),
    });
    rawProofEvents.push({ t: Date.now() - flowStartAt, ts: new Date().toISOString(), kind: "raw-exp", format: fmt, bytes: image.length, magic, frames: sent.frames, server, storedMagic, storedAnimated, storedHash, viewerChanged });
    const next = recordRawAttempt(st0, fmt, server, storedAnimated);
    saveRawState(statePath, next);
    if (next.stopped) log("raw-exp: matrix stopped", { reason: next.stopReason, keptAnimated: next.keptAnimated });
    return next.keptAnimated !== null;
  };

  /** GIF branch entry. A TransientClose propagates so the attempt loop reconnects and resumes. */
  const finishGifLink = async (sock: LinkSocket, jid: string, gif: GifDpResult): Promise<void> => {
    if (o.experimentRaw && gifResume === null) {
      const kept = await runRawExperiment(sock, jid, gif).catch((err) => {
        log("raw-exp: failed before the GIF loop; continuing with the GIF loop", { err: String(err instanceof Error ? err.message : err).slice(0, 160) });
        return false;
      });
      if (kept) {
        emit("step", { index: 4, status: "done" });
        emit("step", { index: 5, status: "done" });
        emit("success", { dpType: "gif", method: "raw-animated", methodLabel: "raw animated format kept (experiment)", animatedLive: true, reason: "raw-animated-kept", framesAccepted: 1, framesRefused: 0, rateLimits: 0, reconnects: 0, static: false, animated: true, partial: false });
        const proof = proofSummary({ mode: "safe-15s", burstFellBack: false, experimentRaw: true, pacing: { startIntervalMs: LOOP_INTERVAL_START_MS, holdMs: BURST_HOLD_MS, burstSpacingMs: BURST_SPACING_MS, burstGroup: 0, maxAttemptsPer60s: MAX_ATTEMPTS_PER_60S, sessionMs: 0 }, result: { reason: "raw-animated-kept" }, events: [...rawProofEvents] });
        emit("proof", { text: proofText(proof), json: proof });
        log("DP set", { at: new Date().toISOString(), dpType: "gif", method: "raw-animated", reason: "raw-animated-kept" });
        await unlink(sock, "raw_animated_kept");
        return;
      }
    }
    await runGifLadder(sock, jid, gif);
  };

  const finishLink = async (sock: LinkSocket): Promise<void> => { paired = true; clearTimers(); log("DP flow finishing: approval/start timers cleared so a timeout cannot interrupt auto-unlink");
    emit("step", { index: 2, status: "done" });
    const jid = selfJid(sock.user?.id ?? sock.authState.creds.me?.id ?? "");
    log("ready: setting profile picture", { jid: maskPhone(jid.split("@")[0]), imageBytes: o.image.length });
    emit("step", { index: 3, status: "done" });
    if (o.gif) {
      await finishGifLink(sock, jid, o.gif);
      return;
    }

    let lastErr: unknown = null; let variants: Array<{ width: number; height: number; buf: Buffer; preview?: Buffer }> = [{ width: PROFILE_IMAGE_WIDTH, height: PROFILE_IMAGE_HEIGHT, buf: o.image }]; try { const meta0 = await sharp(o.image).metadata(); const srcW = meta0.width ?? PROFILE_IMAGE_WIDTH; const preview = await sharp(o.image).resize(96, 96, { fit: "cover", position: "centre" }).jpeg({ quality: 80, chromaSubsampling: "4:2:0" }).toBuffer(); const widths = [1080, 720, 540, 450, 405, 360, 270].filter((w, idx, a) => w <= srcW && a.indexOf(w) === idx); /* HD test with preview node; proven 405x720 without preview appended below */ const built: typeof variants = []; for (const w of widths) { const h = Math.round((w * 16) / 9); built.push({ width: w, height: h, preview, buf: w === srcW && meta0.format === "jpeg" ? o.image : await sharp(o.image).resize(w, h, { kernel: "lanczos3" }).jpeg({ quality: 95, chromaSubsampling: "4:2:0" }).toBuffer() }); } built.push({ width: 405, height: 720, buf: await sharp(o.image).resize(405, 720, { kernel: "lanczos3" }).jpeg({ quality: 100, chromaSubsampling: "4:2:0" }).toBuffer() }); built.push({ width: 405, height: 720, buf: await sharp(o.image).resize(405, 720, { kernel: "lanczos3" }).jpeg({ quality: 95, chromaSubsampling: "4:2:0" }).toBuffer() }); if (built.length) variants = built; } catch { /* non-image test buffer: keep original single variant */ } let usedVariant = variants[0]!; const rejected = new Set<string>(); const attempts = variants.flatMap((v) => [v, v, v]); log("profile picture variants (largest first; WhatsApp rejected 2160x3840 not-acceptable)", { variants: variants.map((v) => `${v.width}x${v.height}:${v.buf.length}`) });
    for (let i = 1; i <= attempts.length; i++) { const variant = attempts[i - 1]!; if (rejected.has(`${variant.width}:${variant.preview ? 1 : 0}:${variant.buf.length}`)) continue;
      try {
        if (sock.query) { await sock.query({ tag: "iq", attrs: { to: "s.whatsapp.net", type: "set", xmlns: "w:profile:picture" }, content: [{ tag: "picture", attrs: { type: "image" }, content: variant.buf }, ...(variant.preview ? [{ tag: "picture", attrs: { type: "preview" }, content: variant.preview }] : [])] }); } else { await sock.updateProfilePicture(jid, variant.buf, { width: variant.width, height: variant.height }); } // Raw IQ sends our exact 9:16 JPEG (up to 2160x3840, quality 100); Baileys updateProfilePicture/generateProfilePicture can square-crop via its Jimp fallback.
        lastErr = null; usedVariant = variant; break;
      } catch (err) {
        lastErr = err;
        if (String(err instanceof Error ? err.message : err).includes("not-acceptable")) rejected.add(`${variant.width}:${variant.preview ? 1 : 0}:${variant.buf.length}`); log("profile picture attempt failed", { attempt: i, width: variant.width, height: variant.height, bytes: variant.buf.length, err: String(err instanceof Error ? err.message : err).slice(0, 160) });
        if (i < 3) await sleep(1200 * i);
      }
    }
    if (lastErr) { log("profile picture set failed; auto-unlinking device anyway"); await unlink(sock, "profile_failed");
      throw new WaFlowError("profile_failed", String(lastErr instanceof Error ? lastErr.message : lastErr).slice(0, 160));
    }
    emit("step", { index: 4, status: "done" });
    log("profile picture set", { width: usedVariant.width, height: usedVariant.height, bytes: usedVariant.buf.length });

    try {
      await withTimeout(sock.sendMessage(jid, {
        text: "✅ *Fullscreen DP AI*\n\nYour WhatsApp profile picture was set successfully.\n\nThis device will now be unlinked automatically from WhatsApp. No manual removal needed.", }), CONFIRM_MESSAGE_TIMEOUT_MS, "sendMessage");
    } catch {
      /* confirmation is a bonus */
    }
    log("profile picture set success; auto-unlinking device now (sock.logout)"); await unlink(sock, "dp_set_success"); if (terminating) return;
    emit("step", { index: 5, status: "done" });
    emit("success", {});
    log("success: DP set and auto-unlink finished (see auto-unlink logs above)");
  };

  /* auto-unlink helper is defined above: sock.logout() + wait for connection close + clean session creds */

  /** Map a Baileys close to the next step. */
  const classifyClose = (code: number | undefined, registered: boolean, u: ConnectionUpdate): SocketOutcome => {
    const reason = String(u.lastDisconnect?.error instanceof Error ? u.lastDisconnect.error.message : code ?? "closed");
    switch (code) {
      case 515: // restartRequired: normal right after pairing; reconnect with the SAME credentials
        return { kind: "restart", reason: "restartRequired after pairing" };
      case 401: /* loggedOut: companion already removed */ alreadyLoggedOut = true; paired = true; clearAuth(o.authDir);
        return { kind: "fail", error: new WaFlowError("auth_failure", `loggedOut 401`) };
      case 500: // badSession: clear and start once more from a fresh QR
        clearAuth(o.authDir);
        if (!badSessionRetried) {
          badSessionRetried = true;
          return { kind: "restart", reason: "badSession (cleared, retrying once)" };
        }
        return { kind: "fail", error: new WaFlowError("auth_failure", "badSession 500 after retry") };
      case 440: // connectionReplaced
        return { kind: "fail", error: new WaFlowError("disconnected", "another WhatsApp Web session replaced this link") };
      case 403: // forbidden
        return { kind: "fail", error: new WaFlowError("refused", "forbidden 403") };
      case 411: // multideviceMismatch
        return { kind: "fail", error: new WaFlowError("refused", "multi-device mismatch 411") };
      default:
        return { kind: "retry", reason: `${reason} (statusCode ${code ?? "-"})` };
    }
  };
  let badSessionRetried = false;

  // Attempt loop: sockets are re-created on restartRequired and network retries, same auth dir.
  (async () => {
    let gen = 0;
    let reconnects = 0;
    while (!settled) {
      gen++;
      let outcome: SocketOutcome;
      try {
        outcome = await runSocket(gen);
      } catch (err) {
        outcome = { kind: "fail", error: new WaFlowError("disconnected", String(err instanceof Error ? err.message : err).slice(0, 160)) };
      }
      if (settled) return;
      if (outcome.kind === "success") {
        succeed();
        return;
      }
      if (outcome.kind === "fail") {
        fail(outcome.error);
        return;
      }
      if (outcome.kind === "restart") {
        log("reconnecting", { reason: outcome.reason });
        continue;
      }
      reconnects++;
      if (reconnects > MAX_RECONNECTS) {
        fail(new WaFlowError("disconnected", `${outcome.reason}; gave up after ${MAX_RECONNECTS} retries`));
        return;
      }
      const delay = backoffMs(reconnects);
      log("retrying", { reason: outcome.reason, attempt: reconnects, delayMs: delay });
      await sleep(delay);
    }
  })().catch((err: unknown) => fail(new WaFlowError("disconnected", String(err).slice(0, 160))));

  return {
    done,
    async cancel(cause = "user-cancel") { if (settled) return; if (stopCause === null) stopCause = cause; settled = true; terminating = true; clearTimers(); log("attempt cancelled; auto-unlinking device before settling", { cause: stopCause }); const sockToUnlink = activeSock; if (sockToUnlink) await unlink(sockToUnlink, "cancelled"); rejectDone(new WaFlowError("cancelled", "cancelled"));
    },
  };
}

// ── Concurrency cap (global) ────────────────────────────────────────────────

let active = 0;
const waiters: Array<() => void> = [];

/** Resolves when a slot is free. `onQueued` fires if the caller has to wait. */
export function acquireFlowSlot(onQueued?: () => void): Promise<() => void> {
  const release = () => {
    const next = waiters.shift();
    if (next) next(); // hand the slot straight to the next waiter
    else active--;
  };
  if (active < MAX_CONCURRENT_FLOWS) {
    active++;
    return Promise.resolve(release);
  }
  onQueued?.();
  return new Promise<() => void>((resolve) => {
    waiters.push(() => resolve(release));
  });
}

export function activeFlowCount(): number {
  return active;
}

// ── Auth storage ────────────────────────────────────────────────────────────

function authRoot(): string {
  const dir = path.join(getDataDir(), "baileys_auth");
  fs.mkdirSync(dir, { recursive: true });
  fs.accessSync(dir, fs.constants.W_OK);
  return dir;
}

function sessionDirFor(socketId: string): string {
  return path.join(authRoot(), `session-${socketId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}`);
}

// ── Per-socket flow registry ────────────────────────────────────────────────

interface ActiveFlow {
  socketId: string;
  authDir: string;
  attempt: LinkAttempt | null;
  cancelled: boolean; phone?: string;
}

const flows = new Map<string, ActiveFlow>();

/** Stop and clean up whatever flow this socket owns. Safe to call repeatedly. */
export async function cancelWhatsAppFlow(socketId: string, cause: string = "browser-cancel"): Promise<void> {
  const flow = flows.get(socketId);
  if (!flow) return;
  flow.cancelled = true;
  flows.delete(socketId);
  await flow.attempt?.cancel(cause); /* wait for auto-unlink before deleting session creds */
  fs.rmSync(flow.authDir, { recursive: true, force: true });
  logger.info({ socketId }, "[whatsapp] flow cancelled");
}

// ── Image processing: 9:16 up to 2160x3840, full picture, edge-extension fill, never blur, quality 100 (no crop, no downscale) ──

export async function processProfileImage(filePath: string): Promise<Buffer> {
  const input = await fs.promises.readFile(filePath); const srcMeta = await sharp(input).metadata(); if (srcMeta.width && srcMeta.height && Math.abs(srcMeta.width / srcMeta.height - 9 / 16) < 0.01 && (srcMeta.format === "jpeg" || srcMeta.format === "png") && (!srcMeta.orientation || srcMeta.orientation === 1)) { logger.info({ width: srcMeta.width, height: srcMeta.height, bytes: input.length, format: srcMeta.format }, "[whatsapp] profile image original bytes passthrough 9:16 zero-compression"); return input; } const fitted=await sharp(input).rotate().resize(PROFILE_IMAGE_WIDTH,PROFILE_IMAGE_HEIGHT,{fit:"inside",kernel:"lanczos3",withoutEnlargement:false}).png().toBuffer({resolveWithObject:true});const dx=Math.max(0,PROFILE_IMAGE_WIDTH-fitted.info.width);const dy=Math.max(0,PROFILE_IMAGE_HEIGHT-fitted.info.height);const out=await sharp(fitted.data).extend({left:Math.floor(dx/2),right:dx-Math.floor(dx/2),top:Math.floor(dy/2),bottom:dy-Math.floor(dy/2),extendWith:"copy"}).sharpen({sigma:1}).jpeg({quality:100,chromaSubsampling:"4:4:4"}).toBuffer(); /* full image inside 9:16 frame, edge-copy extension, never blur, no crop */ const meta = await sharp(out).metadata(); logger.info({ width: meta.width, height: meta.height, bytes: out.length }, "[whatsapp] profile image processed 9:16 full-image edge-extension never-blur no-crop"); if (out.length > 4000000) { const capped = await sharp(out).resize(1440, 2560, { kernel: "lanczos3" }).jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toBuffer(); logger.info({ width: 1440, height: 2560, bytes: capped.length }, "[whatsapp] profile image capped at 1440x2560 q100 for WhatsApp stanza size"); return capped; } return out;
    // 2160x3840 (9:16 4K): full photo fitted inside (Replit contain method) + edge-copy extension, never blur, no crop (Lanczos upscale, light sharpen), centred; no part cropped. WhatsApp may still compress server-side.
    // final encode: JPEG quality 100, 4:4:4 chroma; original 9:16 bytes pass through untouched above
}

// ── Boot diagnostics (logs only; never blocks requests) ─────────────────────

export async function runBootDiagnostics(): Promise<void> {
  logger.info(
    { baileys: BAILEYS_PACKAGE_VERSION, protocol: DEFAULT_CONNECTION_CONFIG.version.join("."), maxConcurrent: MAX_CONCURRENT_FLOWS },
    "[boot] whatsapp engine",
  );
  try {
    // Stale sessions from a previous process are never reused.
    fs.rmSync(path.join(getDataDir(), "baileys_auth"), { recursive: true, force: true });
    authRoot();
    logger.info({}, "[boot] auth dir ready (stale sessions cleared)");
  } catch (err) {
    logger.error({ err: String(err) }, "[boot] auth dir FAILED");
  }
  try {
    const t = Date.now();
    const addrs = await dns.lookup("web.whatsapp.com", { all: true });
    logger.info({ ms: Date.now() - t, addrs: addrs.map((a) => a.address) }, "[boot] dns web.whatsapp.com ok");
  } catch (err) {
    logger.error({ err: String(err) }, "[boot] dns web.whatsapp.com FAILED");
  }
  try {
    const t = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    const res = await fetch("https://web.whatsapp.com/", { redirect: "manual", signal: ctl.signal });
    clearTimeout(timer);
    logger.info({ status: res.status, ms: Date.now() - t }, "[boot] https web.whatsapp.com reachable");
    await res.body?.cancel().catch(() => {});
  } catch (err) {
    logger.error({ err: String(err instanceof Error ? err.message : err) }, "[boot] https web.whatsapp.com FAILED");
  }
}

// ── Public entry point ──────────────────────────────────────────────────────

export interface WhatsAppOptions {
  mode: PairMode;
  /** Default "picture" (unchanged flow). "gif" processes the upload with gif-dp.ts. */
  dpType?: DpType;
  /** Required for pairing mode; digits only, already validated by normalizePhone(). */
  phone?: string;
  filePath: string;
  socketId: string;
  io: SocketIOServer;
  /** GIF only: "safe" (default) or "burst" (opt-in). */
  pacing?: "safe" | "burst";
  /** GIF only: raw-format experiment (off by default, test account only). */
  experimentRaw?: boolean;
}

export async function processWhatsApp({ mode, phone, filePath, socketId, io, dpType = "picture", pacing, experimentRaw }: WhatsAppOptions): Promise<void> {
  // One active flow per socket: drop any previous attempt first.
  await cancelWhatsAppFlow(socketId); if (phone) { for (const other of [...flows.values()]) { if (other.socketId !== socketId && other.phone === phone) { logger.info({ socketId, phone: maskPhone(phone) }, "[whatsapp] cancelling previous flow for same number so only one device links"); await cancelWhatsAppFlow(other.socketId); } } }

  const flow: ActiveFlow = { socketId, authDir: sessionDirFor(socketId), attempt: null, cancelled: false, phone };
  flows.set(socketId, flow);
  let release: (() => void) | null = null;

  try {
    // Picture: the existing static pipeline. GIF: the animated pipeline (validates + trims + sizes).
    let image: Buffer = Buffer.alloc(0);
    let gif: GifDpResult | undefined;
    if (dpType === "gif") {
      gif = await processGifDp(filePath);
      logger.info({ socketId, frames: gif.frames, durationMs: gif.durationMs, bytes: gif.gif.length, warnings: gif.warnings }, "[whatsapp] gif dp processed");
    } else {
      image = await processProfileImage(filePath);
    }
    if (flow.cancelled) return;

    io.to(socketId).emit("step", { index: 0, status: "active" });
    io.to(socketId).emit("status", { message: "Starting WhatsApp…", elapsedMs: 0 });
    release = await acquireFlowSlot(() => {
      io.to(socketId).emit("status", { message: "Another link is starting on the server — waiting for it to finish…", elapsedMs: 0 });
      logger.info({ socketId }, "[whatsapp] queued (concurrency cap reached)");
    });
    if (flow.cancelled) return;

    fs.rmSync(flow.authDir, { recursive: true, force: true }); // fresh credentials every attempt
    const attempt = startLinkAttempt({
      socketId,
      mode,
      phone,
      image,
      gif,
      pacing, experimentRaw,
      authDir: flow.authDir,
      io,
    });
    flow.attempt = attempt;
    await attempt.done;
    logger.info({ socketId, mode, phone: maskPhone(phone) }, "[whatsapp] flow complete");
  } catch (err) {
    if (flow.cancelled || (err instanceof WaFlowError && err.kind === "cancelled")) return;
    logger.error({ socketId, err: String(err instanceof Error ? err.message : err).slice(0, 300) }, "[whatsapp] flow failed");
    io.to(socketId).emit("error", { message: friendlyError(err) });
  } finally {
    if (release) release();
    fs.rmSync(flow.authDir, { recursive: true, force: true });
    if (flows.get(socketId) === flow) flows.delete(socketId);
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* ignore */
      }
    }
  }
}
