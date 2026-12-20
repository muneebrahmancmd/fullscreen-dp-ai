import { Client, LocalAuth, MessageMedia } from "whatsapp-web.js";
import puppeteer from "puppeteer";
import sharp from "sharp";
import path from "path";
import fs from "fs";
import dns from "node:dns/promises";
import { execFileSync } from "child_process";
import type { Server as SocketIOServer } from "socket.io";
import { logger } from "./logger.js";
import { getDataDir } from "./db.js";
import { qrToDataUrl } from "./qr.js";

/**
 * WhatsApp linking flow — one Chromium at a time, one client per Socket.IO connection.
 *
 * Socket.IO events emitted to the owning socket only:
 *   step      { index: 0..5, status: "active" | "done" }
 *   status    { message, elapsedMs }   progress line while starting (every 10 s)
 *   qr        { dataUrl, expiresAt }   QR mode; refreshed on every library `qr` event
 *   paircode  { code, expiresAt }      pairing mode; refreshed when the library rotates the code
 *   success   {}                       profile picture set, client unlinked
 *   error     { message }              human-readable, terminal for this attempt
 *
 * Budgets:
 *   START phase  — from launch until the first qr/code/authenticated event.
 *                  Attempt 1 gets ATTEMPT1_START_MS; one lite-profile retry gets the rest of START_BUDGET_MS.
 *   APPROVAL     — after the QR/code is shown, the user has APPROVAL_BUDGET_MS.
 */

export type PairMode = "qr" | "pairing";

export const START_BUDGET_MS = 180_000; // total time to reach a QR/code (incl. one retry)
export const ATTEMPT1_START_MS = 100_000; // first attempt's share of the start budget
export const MIN_RETRY_START_MS = 60_000; // do not start a retry with less than this
export const APPROVAL_BUDGET_MS = 240_000; // user time to approve on the phone
export const PROGRESS_TICK_MS = 10_000; // "still working" heartbeat to the UI
export const PAIR_CODE_TTL_MS = 120_000; // library rotates the code at this interval
export const QR_TTL_MS = 20_000; // WhatsApp rotates QR codes roughly every 20 s
export const LAUNCH_TIMEOUT_MS = 120_000; // Chromium process start
export const PROTOCOL_TIMEOUT_MS = 300_000; // any single CDP call (generous for a cold 0.5 GB box)
export const WA_AUTH_TIMEOUT_MS = 170_000; // library's inner wait for WhatsApp Web to boot (outer budget fires first)
const SLOT_STATUS_MS = 5_000;

type Emitter = {
  to(id: string): { emit(event: string, payload?: unknown): void };
};

// ── Chromium: binary, version, user agent ───────────────────────────────────

let chromiumMajorCache = 0;

function getChromiumPath(): string {
  const fromEnv = process.env["CHROMIUM_PATH"];
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome-stable"]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Chromium is not installed on this server (set CHROMIUM_PATH or install the chromium package).");
}

/** "Chromium 158.0.8127.0 built on ..." → 158 (null if unparseable). */
export function parseChromiumMajor(versionOutput: string): number | null {
  const m = /(\d{2,3})\.\d+\.\d+\.\d+/.exec(versionOutput);
  return m ? Number(m[1]) : null;
}

function chromiumMajor(): number {
  if (chromiumMajorCache) return chromiumMajorCache;
  try {
    const out = execFileSync(getChromiumPath(), ["--version"], { encoding: "utf8", timeout: 10_000 });
    chromiumMajorCache = parseChromiumMajor(out) ?? 0;
  } catch {
    chromiumMajorCache = 0;
  }
  return chromiumMajorCache;
}

/**
 * A current desktop-Chrome user agent matching the installed Chromium's major version.
 * whatsapp-web.js defaults to "Chrome/101 on Macintosh" — an outdated browser that
 * WhatsApp Web can refuse to boot in (the page never defines window.Debug).
 */
export function userAgentFor(major: number): string {
  const v = major > 0 ? major : 150;
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
}

/** Chromium flags for a 0.5–1 GB container. `lite` is the retry profile. */
export function chromiumArgs(lite: boolean): string[] {
  const features = ["TranslateUI", "OptimizationHints", "MediaRouter"];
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
    // Lighter renderer footprint for the retry. NOT --single-process: it is known to hang
    // Chromium when pages create workers/service workers.
    args.push("--no-zygote", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=192");
    features.push("site-per-process", "BackForwardCache");
  }
  args.push(`--disable-features=${features.join(",")}`);
  return args;
}

// ── One browser at a time (0.5 GB cannot run two Chromium instances) ─────────

let slotBusy = false;
let slotChain: Promise<void> = Promise.resolve();

/** Resolves with a release function once no other browser is running. */
export function acquireBrowserSlot(onWaiting?: () => void): Promise<() => void> {
  let release!: () => void;
  const next = new Promise<void>((r) => (release = r));
  const prev = slotChain;
  slotChain = prev.then(() => next);
  if (slotBusy && onWaiting) onWaiting();
  return prev.then(() => {
    slotBusy = true;
    return () => {
      slotBusy = false;
      release();
    };
  });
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

// ── Errors ──────────────────────────────────────────────────────────────────

export class WaFlowError extends Error {
  constructor(
    public readonly kind: "start_timeout" | "auth_failure" | "disconnected" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

const INFRA_ERROR_RE =
  /Target closed|Session closed|Protocol error|Browser was not found|Failed to launch|crashed|Navigation failed|detached Frame|Execution context was destroyed|Connection closed|TimeoutError|Waiting failed|ERR_/i;

export function isInfraError(err: unknown): boolean {
  if (err instanceof WaFlowError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return INFRA_ERROR_RE.test(msg);
}

/** Start-phase failures are retried once with the lite profile; auth/approval failures are not. */
export function isRetryableStartError(err: unknown): boolean {
  if (err instanceof WaFlowError) return err.kind === "start_timeout" || err.kind === "disconnected";
  return true;
}

export function friendlyError(err: unknown): string {
  if (err instanceof WaFlowError) {
    switch (err.kind) {
      case "start_timeout":
        return `WhatsApp Web did not finish loading on the server within 3 minutes (${err.message}). Click Try again.`;
      case "auth_failure":
        return "WhatsApp rejected the link. Click Try again. If it keeps failing, remove any old 'Fullscreen DP' device in WhatsApp → Linked Devices first.";
      case "timeout":
        return "Timed out waiting for approval on your phone (about 4 minutes). Click Try again and approve it right after it appears.";
      case "disconnected":
        return `WhatsApp closed the link (${err.message}). Click Try again.`;
    }
  }
  if (isInfraError(err)) {
    const msg = err instanceof Error ? err.message : String(err);
    return `The server browser could not load WhatsApp (${msg.slice(0, 160)}). Click Try again.`;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `Could not connect to WhatsApp: ${msg.slice(0, 200)}. Click Try again.`;
}

// ── Event state machine (pure w.r.t. the client → unit-testable with a fake emitter) ──

export interface FlowListenerDeps {
  io: Emitter;
  socketId: string;
  mode: PairMode;
  /** Budget until the first qr/code/authenticated event. */
  startBudgetMs?: number;
  /** Budget after the QR/code is shown. */
  approvalBudgetMs?: number;
  /** Heartbeat interval for "still working" status events. */
  tickMs?: number;
  /** Starts the client (client.initialize). Its rejection fails the flow. */
  start: () => Promise<unknown>;
  /** Called on timeout to describe the page state for diagnostics. */
  probe?: () => Promise<string>;
  /** Stage logger (name, extra). */
  onStage?: (name: string, extra?: Record<string, unknown>) => void;
}

interface ListenableClient {
  on(event: string, fn: (...args: any[]) => void): unknown;
}

/**
 * Attach the state machine for one linking attempt. Resolves on `ready`, rejects with
 * WaFlowError / Error otherwise. Every outcome reaches the browser via the caller.
 */
export function attachFlowListeners(client: ListenableClient, deps: FlowListenerDeps): Promise<void> {
  const { io, socketId, mode } = deps;
  const startBudgetMs = deps.startBudgetMs ?? START_BUDGET_MS;
  const approvalBudgetMs = deps.approvalBudgetMs ?? APPROVAL_BUDGET_MS;
  const tickMs = deps.tickMs ?? PROGRESS_TICK_MS;
  const stage = deps.onStage ?? (() => {});

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let phase: "start" | "approval" = "start";
    let startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ticker: ReturnType<typeof setInterval> | null = null;

    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (ticker) clearInterval(ticker);
      timer = null;
      ticker = null;
    };

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimers();
      fn();
    };

    const fail = (err: unknown) => settle(() => reject(err));

    const failStart = async () => {
      if (settled) return;
      let detail = "no page state available";
      if (deps.probe) {
        try {
          detail = await deps.probe();
        } catch (e) {
          detail = `probe failed: ${String(e)}`;
        }
      }
      stage("start-timeout", { detail: detail.slice(0, 600) });
      fail(new WaFlowError("start_timeout", detail.slice(0, 220)));
    };

    const beginApproval = () => {
      if (settled || phase === "approval") return;
      phase = "approval";
      if (timer) clearTimeout(timer);
      if (ticker) clearInterval(ticker);
      timer = setTimeout(() => {
        fail(new WaFlowError("timeout", "approval timeout"));
      }, approvalBudgetMs);
    };

    // Start phase: progress heartbeat + hard budget
    startedAt = Date.now();
    ticker = setInterval(() => {
      if (settled || phase !== "start") return;
      const elapsedMs = Date.now() - startedAt;
      io.to(socketId).emit("status", {
        message: `Starting WhatsApp… still working (${Math.round(elapsedMs / 1000)}s)`,
        elapsedMs,
      });
    }, tickMs);
    timer = setTimeout(() => {
      void failStart();
    }, startBudgetMs);

    if (mode === "qr") {
      client.on("qr", (qr: string) => {
        if (settled) return;
        beginApproval();
        stage("qr received");
        qrToDataUrl(qr)
          .then((dataUrl) => {
            if (settled) return;
            io.to(socketId).emit("status", { message: "", elapsedMs: 0 });
            io.to(socketId).emit("qr", { dataUrl, expiresAt: Date.now() + QR_TTL_MS });
            logger.info({ socketId }, "[whatsapp] qr emitted");
          })
          .catch((err) => logger.error({ err: String(err), socketId }, "[whatsapp] qr render failed"));
      });
    } else {
      client.on("code", (code: string) => {
        if (settled) return;
        beginApproval();
        stage("pairing code received");
        const formatted = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        io.to(socketId).emit("status", { message: "", elapsedMs: 0 });
        io.to(socketId).emit("paircode", { code: formatted, expiresAt: Date.now() + PAIR_CODE_TTL_MS });
        logger.info({ socketId }, "[whatsapp] pairing code emitted");
      });
    }

    client.on("authenticated", () => {
      if (settled) return;
      beginApproval();
      stage("authenticated");
      io.to(socketId).emit("step", { index: 0, status: "done" });
      io.to(socketId).emit("step", { index: 1, status: "done" });
    });

    client.on("ready", () => {
      stage("ready");
      settle(() => resolve());
    });

    client.on("auth_failure", (msg: string) => {
      logger.warn({ socketId, msg }, "[whatsapp] auth_failure");
      fail(new WaFlowError("auth_failure", String(msg ?? "auth failure")));
    });

    client.on("disconnected", (reason: string) => {
      logger.warn({ socketId, reason }, "[whatsapp] disconnected before ready");
      fail(new WaFlowError("disconnected", String(reason ?? "unknown reason")));
    });

    stage("launch start");
    deps.start().catch((err: unknown) => {
      logger.error({ socketId, err: String(err) }, "[whatsapp] initialize failed");
      fail(err);
    });
  });
}

// ── Page diagnostics: every stage and every browser-side failure goes to the log ──

interface PageHookState {
  consoleLines: number;
}

function hookPage(page: any, socketId: string, t0: number, state: PageHookState): void {
  const ms = () => Date.now() - t0;
  const log = (msg: string, extra: Record<string, unknown> = {}) =>
    logger.info({ socketId, elapsedMs: ms(), ...extra }, `[whatsapp] ${msg}`);

  page.on("console", (m: any) => {
    const type = m.type();
    if (type !== "error" && type !== "warning") return;
    if (state.consoleLines >= 60) return; // cap noise per attempt
    state.consoleLines++;
    logger.warn({ socketId, elapsedMs: ms(), text: String(m.text()).slice(0, 240) }, `[whatsapp:page] console.${type}`);
  });
  page.on("pageerror", (e: any) => {
    logger.warn({ socketId, elapsedMs: ms(), err: String(e?.message ?? e).slice(0, 240) }, "[whatsapp:page] pageerror");
  });
  page.on("requestfailed", (r: any) => {
    const url = String(r.url()).slice(0, 160);
    logger.warn({ socketId, elapsedMs: ms(), url, type: r.resourceType(), err: r.failure()?.errorText }, "[whatsapp:page] requestfailed");
  });
  page.on("request", (r: any) => {
    if (r.resourceType() === "document" && String(r.url()).includes("whatsapp.com")) {
      log("goto start", { url: String(r.url()).slice(0, 120) });
    }
  });
  page.on("response", (r: any) => {
    if (r.request().resourceType() === "document" && String(r.url()).includes("whatsapp.com")) {
      log("goto response", { status: r.status(), url: String(r.url()).slice(0, 120) });
    }
  });
  page.on("framenavigated", (f: any) => {
    if (f === page.mainFrame()) log("navigated", { url: String(f.url()).slice(0, 120) });
  });
  page.on("error", (e: any) => {
    logger.error({ socketId, elapsedMs: ms(), err: String(e?.message ?? e).slice(0, 240) }, "[whatsapp:page] page crashed");
  });
  log("page created");
}

async function probePage(client: Client): Promise<string> {
  const page = (client as unknown as { pupPage?: any }).pupPage;
  if (!page) return "no browser page was created (launch stalled or failed)";
  const script = `(() => ({
    url: String(location.href).slice(0, 120),
    title: String(document.title || "").slice(0, 80),
    readyState: document.readyState,
    debugDefined: typeof globalThis.Debug !== "undefined",
    text: String((document.body && document.body.innerText) || "").replace(/\\s+/g, " ").slice(0, 200),
  }))()`;
  const evalProbe = page.evaluate(script);
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("page probe timed out")), 5000));
  try {
    const info = (await Promise.race([evalProbe, timeout])) as Record<string, unknown>;
    return `page url=${info.url} title="${info.title}" readyState=${info.readyState} debug=${info.debugDefined} text="${info.text}"`;
  } catch (e) {
    return `page unresponsive: ${String(e instanceof Error ? e.message : e)}`;
  }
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
 * whatsapp-web.js only keeps a browser handle after launch succeeds, so a client that
 * fails early cannot close its own Chromium. Every flow launches Chromium with its own
 * --user-data-dir=.../session-<clientId>; kill exactly the processes carrying it.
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

const webVersionCacheOptions = () => {
  // Default (unset): whatsapp-web.js 1.34.8 uses the live WhatsApp Web bundle, which is what it is tested against.
  // WA_WEB_VERSION=<version> pins that version from the wa-version archive (falls back to live if it is missing).
  const pinned = process.env["WA_WEB_VERSION"];
  if (!pinned) return {};
  return {
    webVersion: pinned,
    webVersionCache: {
      type: "remote" as const,
      remotePath: "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html",
      strict: false,
    },
  };
};

async function connectOnce(
  flow: ActiveFlow,
  mode: PairMode,
  phone: string | undefined,
  io: Emitter,
  lite: boolean,
  startBudgetMs: number,
): Promise<Client> {
  removeSessionDir(flow.clientId); // never resume a stale/corrupt session
  const t0 = Date.now();
  const major = chromiumMajor();
  const hookState: PageHookState = { consoleLines: 0 };

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: flow.clientId, dataPath: authRoot() }),
    authTimeoutMs: WA_AUTH_TIMEOUT_MS,
    qrMaxRetries: 0,
    userAgent: userAgentFor(major),
    ...webVersionCacheOptions(),
    ...(mode === "pairing"
      ? { pairWithPhoneNumber: { phoneNumber: phone as string, showNotification: true, intervalMs: PAIR_CODE_TTL_MS } }
      : {}),
    puppeteer: {
      executablePath: getChromiumPath(),
      headless: true,
      timeout: LAUNCH_TIMEOUT_MS,
      protocolTimeout: PROTOCOL_TIMEOUT_MS,
      args: chromiumArgs(lite),
    },
  });
  flow.client = client;

  logger.info(
    { socketId: flow.socketId, mode, lite, startBudgetMs, chromiumMajor: major, rssMB: Math.round(process.memoryUsage().rss / 1048576) },
    "[whatsapp] starting attempt",
  );

  // Hook the page and browser as soon as they exist (before WhatsApp Web navigation starts).
  let hooked = false;
  let launchLogged = false;
  const poll = setInterval(() => {
    const c = client as unknown as { pupBrowser?: any; pupPage?: any };
    if (!launchLogged && c.pupBrowser) {
      launchLogged = true;
      logger.info({ socketId: flow.socketId, elapsedMs: Date.now() - t0 }, "[whatsapp] browser launched");
      c.pupBrowser.on?.("disconnected", () =>
        logger.warn({ socketId: flow.socketId, elapsedMs: Date.now() - t0 }, "[whatsapp] browser disconnected"),
      );
    }
    if (!hooked && c.pupPage) {
      hooked = true;
      hookPage(c.pupPage, flow.socketId, t0, hookState);
    }
  }, 150);

  try {
    await attachFlowListeners(client, {
      io,
      socketId: flow.socketId,
      mode,
      startBudgetMs,
      approvalBudgetMs: APPROVAL_BUDGET_MS,
      tickMs: PROGRESS_TICK_MS,
      probe: () => probePage(client),
      onStage: (name, extra) =>
        logger.info({ socketId: flow.socketId, elapsedMs: Date.now() - t0, ...(extra ?? {}) }, `[whatsapp] ${name}`),
      start: () => client.initialize(),
    });
  } finally {
    clearInterval(poll);
  }

  try {
    const browser = (client as unknown as { pupBrowser?: { version(): Promise<string> } }).pupBrowser;
    const chromeVersion = browser ? await browser.version() : "unknown";
    const waVersion = await client.getWWebVersion().catch(() => "unknown");
    logger.info({ socketId: flow.socketId, chromeVersion, waVersion, userAgent: userAgentFor(major) }, "[whatsapp] ready (versions)");
  } catch {
    /* version logging is best-effort */
  }
  return client;
}

/** Start attempt 1 (normal profile), retry once with the lite profile on a start-phase failure. */
async function connectWithRetry(flow: ActiveFlow, mode: PairMode, phone: string | undefined, io: Emitter): Promise<Client> {
  const begun = Date.now();
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = START_BUDGET_MS - (Date.now() - begun);
    const budget = attempt === 1 ? Math.min(ATTEMPT1_START_MS, remaining) : remaining;
    if (attempt === 2 && budget < MIN_RETRY_START_MS) break;
    try {
      return await connectOnce(flow, mode, phone, io, attempt === 2, budget);
    } catch (err) {
      lastErr = err;
      if (flow.cancelled) throw err;
      logger.warn({ socketId: flow.socketId, attempt, err: String(err instanceof Error ? err.message : err) }, "[whatsapp] attempt failed");
      await teardown(flow);
      if (attempt === 1 && isRetryableStartError(err)) {
        io.to(flow.socketId).emit("status", { message: "Still starting — retrying once with a lighter browser profile…", elapsedMs: Date.now() - begun });
        continue;
      }
      break;
    }
  }
  throw lastErr ?? new WaFlowError("start_timeout", "no time budget left");
}

// ── Boot diagnostics: Chromium version, launch self-test, WhatsApp reachability ──

export async function runBootDiagnostics(): Promise<void> {
  try {
    const chromePath = getChromiumPath();
    const version = execFileSync(chromePath, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
    logger.info({ chromePath, version, chromiumMajor: parseChromiumMajor(version), userAgent: userAgentFor(parseChromiumMajor(version) ?? 0) }, "[boot] chromium");
  } catch (err) {
    logger.error({ err: String(err) }, "[boot] chromium --version FAILED");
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

  const release = await acquireBrowserSlot();
  try {
    const t = Date.now();
    const browser = await puppeteer.launch({
      executablePath: getChromiumPath(),
      headless: true,
      timeout: LAUNCH_TIMEOUT_MS,
      protocolTimeout: PROTOCOL_TIMEOUT_MS,
      args: chromiumArgs(false),
    });
    const page = await browser.newPage();
    await page.setUserAgent(userAgentFor(chromiumMajor()));
    await page.goto("about:blank");
    const ver = await browser.version();
    await browser.close();
    logger.info({ ms: Date.now() - t, browser: ver }, "[boot] chromium self-test OK (about:blank)");
  } catch (err) {
    logger.error({ err: String(err instanceof Error ? err.message : err) }, "[boot] chromium self-test FAILED");
  } finally {
    release();
  }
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

  let release: (() => void) | null = null;
  try {
    emitStep(io, socketId, 0, "active");
    io.to(socketId).emit("status", { message: "Starting WhatsApp…", elapsedMs: 0 });

    release = await acquireBrowserSlot(() => {
      io.to(socketId).emit("status", { message: "Another link is starting on the server — waiting for it to finish…", elapsedMs: 0 });
      logger.info({ socketId }, "[whatsapp] queued behind another browser");
    });
    if (flow.cancelled) return;

    const client = await connectWithRetry(flow, mode, phone, io);
    if (flow.cancelled) return;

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
    if (release) release();
    if (flows.get(socketId) === flow) flows.delete(socketId);
    if (fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    }
  }
}
