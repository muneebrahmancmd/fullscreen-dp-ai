import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import session from "express-session";
import passport from "passport";
import path from "path";
import { fileURLToPath } from "url";
import { createServer } from "http";
import { randomBytes } from "crypto";
import fs from "fs";
import { getDataDir } from "./lib/db.js";
import { START_ERRORS } from "./lib/start-errors.js";
import { Server as SocketIOServer } from "socket.io";
import { cancelWhatsAppFlow } from "./lib/whatsapp.js";
import pinoHttp from "pino-http";
import { logger } from "./lib/logger.js";
import { setupPassport } from "./lib/passport.js";
import { initDb } from "./lib/db.js";
import { isDemoMode } from "./lib/demo.js";
import apiRouter, { setSocketIO } from "./routes/api.js";
import authRouter from "./routes/auth.js";
import healthRouter from "./routes/health.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

initDb();
setupPassport();

// WhatsApp flow errors may arrive as raw strings; normalise them before logging
// that are not catchable via try/catch in our code. Without this handler Node crashes.
process.on("unhandledRejection", (reason) => {
  logger.warn({ reason }, "Unhandled promise rejection (caught globally — server kept alive)");
});
process.on("uncaughtException", (err) => {
  logger.error({ err }, "Uncaught exception (caught globally — server kept alive)");
});

const app: Express = express();
const httpServer = createServer(app);

// Behind Render / proxy: needed for secure cookies + correct proto
app.set("trust proxy", 1);

const APP_URL = process.env["APP_URL"] || "";
const isHttps = APP_URL.startsWith("https://");

const io = new SocketIOServer(httpServer, {
  cors: { origin: APP_URL || "*" },
  path: "/api/socket.io",
});

setSocketIO(io);

io.on("connection", (socket) => {
  logger.info({ socketId: socket.id }, "Socket connected");
  // The user can cancel (Try again / Start over) or close the page; either way
  // tear down this socket's WhatsApp browser so nothing leaks or keeps running.
  socket.on("cancel", () => {
    void cancelWhatsAppFlow(socket.id, "user-cancel");
  });
  socket.on("disconnect", () => {
    logger.info({ socketId: socket.id }, "Socket disconnected");
    void cancelWhatsAppFlow(socket.id, "browser-disconnect");
  });
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return { id: req.id, method: req.method, url: req.url?.split("?")[0] };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  })
);

// Same-origin app (frontend + API + Socket.io on one origin) — CORS only
// matters for embedded/cross-origin API use. Default: reflect APP_URL.
app.use(cors({ origin: APP_URL || "*", credentials: true }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Session secret. Order: SESSION_SECRET env (recommended) → a secret file in DATA_DIR (only when DATA_DIR is set,
// so it survives a restart on a persistent volume) → an ephemeral random secret (sessions die on restart).
// The session store is in-memory (express-session MemoryStore), so sessions are lost on every restart
// regardless of the secret. The boot warning below says exactly which case applies.
function resolveSessionSecret(): { secret: string; source: string } {
  const fromEnv = process.env["SESSION_SECRET"];
  if (fromEnv) return { secret: fromEnv, source: "env SESSION_SECRET" };
  const dataDirSet = !!process.env["DATA_DIR"];
  if (dataDirSet) {
    const file = path.join(getDataDir(), "session-secret");
    try {
      if (fs.existsSync(file)) {
        const saved = fs.readFileSync(file, "utf8").trim();
        if (saved.length >= 32) return { secret: saved, source: "file in DATA_DIR" };
      }
      const created = randomBytes(32).toString("hex");
      fs.mkdirSync(getDataDir(), { recursive: true });
      fs.writeFileSync(file, created, { mode: 0o600 });
      return { secret: created, source: "file in DATA_DIR (created)" };
    } catch (err) {
      logger.warn({ err: String(err) }, "could not read or write the session secret file in DATA_DIR");
    }
  }
  return { secret: randomBytes(32).toString("hex"), source: "ephemeral (random per boot)" };
}
const resolvedSecret = resolveSessionSecret();
logger.warn(
  {
    secretSource: resolvedSecret.source,
    store: "MemoryStore",
    dataDir: process.env["DATA_DIR"] || "(not set: cwd)",
  },
  resolvedSecret.source.startsWith("env")
    ? "session store is MemoryStore: logins are lost on every restart or redeploy, even with SESSION_SECRET set"
    : "SESSION_SECRET not set: logins are lost on every restart or redeploy. Set SESSION_SECRET in the host env, then log in again."
);
const sessionSecret = resolvedSecret.secret;
app.use(
  session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: isHttps,
      httpOnly: true,
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

app.use(passport.initialize());
app.use(passport.session());

// Static files (public folder). index:false so "/" falls through to the
// requireAuth route below instead of being served unauthenticated.
const publicDir = path.join(__dirname, "..", "public");
// Always revalidate HTML so a redeploy is picked up by the browser at once (stale page = old client code).
app.use(express.static(publicDir, {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache, must-revalidate");
  },
}));

// Auth middleware
function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (isDemoMode()) {
    next();
    return;
  }
  if (!req.user) {
    res.redirect("/login.html");
    return;
  }
  const user = req.user as { accessGranted?: boolean; revoked?: boolean };
  if (!user.accessGranted || user.revoked) {
    res.redirect("/verify.html");
    return;
  }
  next();
}

// API routes (under /api prefix)
app.use("/api", healthRouter);
app.use("/api", authRouter);
app.use("/api", apiRouter);

// Every /api error is a JSON answer the page can read. Oversize bodies get 413 payload-too-large.
app.use("/api", (err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const e = err as { type?: string; status?: number; statusCode?: number; message?: string };
  const status = e?.status ?? e?.statusCode;
  if (e?.type === "entity.too.large" || status === 413) {
    logger.warn({ path: req.path, reason: String(e?.message ?? err) }, "api: payload too large");
    res.status(413).json({ ...START_ERRORS.tooLarge() });
    return;
  }
  if (status && status >= 400 && status < 500) {
    logger.warn({ path: req.path, status, reason: String(e?.message ?? err) }, "api: bad request");
    res.status(status).json({ code: "bad-request", error: "The request could not be read. Try again." });
    return;
  }
  logger.error({ path: req.path, err: String(err) }, "api: unhandled error");
  res.status(500).json({ code: "server-error", error: "The server hit an error. Try again in a moment." });
});

// Protected root — serve index.html
app.get("/", requireAuth, (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-cache, must-revalidate");
  res.sendFile(path.join(publicDir, "index.html"));
});

// Explicit routes for auth pages (no auth needed)
app.get("/login.html", (_req: Request, res: Response) => {
  res.sendFile(path.join(publicDir, "login.html"));
});

app.get("/verify.html", (_req: Request, res: Response) => {
  res.sendFile(path.join(publicDir, "verify.html"));
});

export { app, httpServer, io };
export default app;
