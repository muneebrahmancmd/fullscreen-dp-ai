import { makeWASocket, useMultiFileAuthState, Browsers, DEFAULT_CONNECTION_CONFIG } from "@whiskeysockets/baileys";
import pino from "pino";
import sharp from "sharp";
import path from "path";
import fs from "fs";
import dns from "node:dns/promises";
import type { Server as SocketIOServer } from "socket.io";
import { logger } from "./logger.js";
import { getDataDir } from "./db.js";
import { qrToDataUrl } from "./qr.js";
import { planPicture } from "./picture-ratio.js";
import { variantSequence, renderVariant, makePreview96, inBand, PICTURE_PACE_MS, MAX_PICTURE_ATTEMPTS } from "./picture-variants.js";

const socketGen = new WeakMap<LinkSocket, number>();
const sockGen = (sock: LinkSocket): string => String(socketGen.get(sock) ?? "?");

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
  /** Clock for the session timer (tests use a fake one). */
  now?: () => number;
  /** Injectable check of what WhatsApp stored (tests stub it). */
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
  let activeSock: LinkSocket | null = null; let paired = false; /* companion exists on the phone once pairing is accepted */ let alreadyLoggedOut = false; let terminating = false; let stopCause: string | null = null; /* why this attempt ends: browser-disconnect | user-cancel | loggedOut | terminal-close:<code> | failure:<kind> */ const closedSocks = new WeakSet<LinkSocket>(); /* per socket: a close only affects the socket that closed */ const unlinkingSocks = new WeakSet<LinkSocket>(); /* our own logout closes the socket */ let unlinkPromise: Promise<boolean> | null = null; const unlinkTimeoutMs = o.unlinkTimeoutMs ?? UNLINK_TIMEOUT_MS;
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
              end({ kind: "fail", error: err instanceof WaFlowError ? err : new WaFlowError("profile_failed", String(err).slice(0, 160)) });
            },
          );
        }

        if (u.connection === "close") {
          if (unlinkingSocks.has(sock)) return; // our own logout closes the socket; finishLink() already resolves
          if (finishing) return;
          if (pairRefresh) clearInterval(pairRefresh);
          pairRefresh = null;
          let next = classifyClose(code, registered, u);
          if (next.kind === "fail") stopCause = code === 401 ? "loggedOut" : `terminal-close:${code ?? "-"}`;
          log("socket closed", { gen, statusCode: code ?? null, action: next.kind, cause: next.kind === "fail" ? stopCause : "transient" });
          /* keep activeSock so fail() can auto-unlink on a terminal close */ end(next);
        }
      });
    });
  };

  const finishLink = async (sock: LinkSocket): Promise<void> => { paired = true; clearTimers(); log("DP flow finishing: approval/start timers cleared so a timeout cannot interrupt auto-unlink");
    emit("step", { index: 2, status: "done" });
    const jid = selfJid(sock.user?.id ?? sock.authState.creds.me?.id ?? "");
    log("ready: setting profile picture", { jid: maskPhone(jid.split("@")[0]), imageBytes: o.image.length });
    emit("step", { index: 3, status: "done" });

    // Picture attempts in ONE linked session: variant order is most-likely-first (see picture-variants.ts).
    // Every attempt is logged (variant, input/output, ratio, preview, KB, format, accepted, reason).
    // Paced ban-safe (PICTURE_PACE_MS between attempts), capped at MAX_PICTURE_ATTEMPTS. Stops on success,
    // on rate-overlimit (back off, no retry inside the penalty) or when the connection has closed.
    let lastErr: unknown = null;
    let usedVariant: { width: number; height: number; buf: Buffer } | null = null;
    let plan: Awaited<ReturnType<typeof planPicture>> | null = null;
    try {
      plan = await planPicture(o.image);
    } catch (err) {
      lastErr = err;
    }
    const variants = plan ? variantSequence(plan) : [];
    log("picture variants planned", { count: variants.length, cap: MAX_PICTURE_ATTEMPTS, pacingMs: PICTURE_PACE_MS, order: variants.map((x) => x.name) });
    for (let i = 0; i < variants.length; i++) {
      const v = variants[i]!;
      if (i > 0) await sleep(PICTURE_PACE_MS);
      const rendered = await renderVariant(o.image, plan!, v);
      const previewTile = v.preview ? await makePreview96(o.image).catch(() => undefined) : undefined;
      const base = {
        attempt: i + 1,
        of: variants.length,
        variant: v.name,
        input: `${plan!.sourceW}x${plan!.sourceH}`,
        inputRatio: Number(plan!.sourceRatio.toFixed(4)),
        mode: plan!.mode,
        output: `${rendered.width}x${rendered.height}`,
        outputRatio: Number(rendered.ratio.toFixed(4)),
        outputInBand: inBand(rendered.ratio),
        fill: rendered.fill,
        KB: Math.round(rendered.buf.length / 1024),
        format: `jpeg ${rendered.progressive ? "progressive" : "baseline"} q${rendered.quality} 4:2:0 srgb metadata-stripped`,
        nodes: previewTile ? "picture(image)+picture(preview)" : "picture(image)",
        previewDims: previewTile ? `${previewTile.width}x${previewTile.height}` : "none",
        previewKB: previewTile ? Math.round(previewTile.buf.length / 1024) : 0,
      };
      try {
        if (!sock.query) throw new Error("socket has no query function");
        const content = [
          { tag: "picture", attrs: { type: "image" }, content: rendered.buf },
          ...(previewTile ? [{ tag: "picture", attrs: { type: "preview" }, content: previewTile.buf }] : []),
        ];
        await sock.query({ tag: "iq", attrs: { to: "s.whatsapp.net", type: "set", xmlns: "w:profile:picture" }, content });
        log("picture attempt", { ...base, accepted: true });
        lastErr = null;
        usedVariant = { width: rendered.width, height: rendered.height, buf: rendered.buf };
        break;
      } catch (err) {
        const reason = String(err instanceof Error ? err.message : err).slice(0, 160);
        log("picture attempt", { ...base, accepted: false, reason });
        lastErr = err;
        if (/rate-overlimit/i.test(reason)) { log("rate-overlimit: picture attempts stopped (no retry inside the penalty)"); break; }
        if (/connection closed/i.test(reason)) break;
      }
    }
    if (!usedVariant && !lastErr) lastErr = new Error("no picture size was accepted");
    if (lastErr) { log("profile picture set failed; auto-unlinking device anyway"); await unlink(sock, "profile_failed");
      throw new WaFlowError("profile_failed", String(lastErr instanceof Error ? lastErr.message : lastErr).slice(0, 160));
    }
    emit("step", { index: 4, status: "done" });
    const picked = usedVariant as { width: number; height: number; buf: Buffer } | null;
    if (!picked) throw new WaFlowError("profile_failed", "no picture size was accepted");
    log("profile picture set", { width: picked.width, height: picked.height, bytes: picked.buf.length });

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

// ── Image processing (RATIO-7): ratio band, edge-copy fill (no crop, no blur, no bars), ladder 1080→405 ──
// This step only validates the upload and logs the plan. The picture is rendered per ladder step at upload time.

export async function processProfileImage(filePath: string): Promise<Buffer> {
  const input = await fs.promises.readFile(filePath);
  const plan = await planPicture(input); // throws for non-images
  logger.info({ sourceW: plan.sourceW, sourceH: plan.sourceH, sourceRatio: Number(plan.sourceRatio.toFixed(4)), mode: plan.mode, targetRatio: Number(plan.targetRatio.toFixed(4)), bytes: input.length }, "[whatsapp] picture plan");
  return input;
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
  /** Required for pairing mode; digits only, already validated by normalizePhone(). */
  phone?: string;
  filePath: string;
  socketId: string;
  io: SocketIOServer;
}

export async function processWhatsApp({ mode, phone, filePath, socketId, io }: WhatsAppOptions): Promise<void> {
  // One active flow per socket: drop any previous attempt first.
  await cancelWhatsAppFlow(socketId); if (phone) { for (const other of [...flows.values()]) { if (other.socketId !== socketId && other.phone === phone) { logger.info({ socketId, phone: maskPhone(phone) }, "[whatsapp] cancelling previous flow for same number so only one device links"); await cancelWhatsAppFlow(other.socketId); } } }

  const flow: ActiveFlow = { socketId, authDir: sessionDirFor(socketId), attempt: null, cancelled: false, phone };
  flows.set(socketId, flow);
  let release: (() => void) | null = null;

  try {
    const image = await processProfileImage(filePath);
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
