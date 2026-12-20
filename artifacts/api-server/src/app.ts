import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import session from "express-session";
import passport from "passport";
import path from "path";
import { fileURLToPath } from "url";
import { createServer } from "http";
import { randomBytes } from "crypto";
import { Server as SocketIOServer } from "socket.io";
import { cancelWhatsAppFlow, stopGifSession } from "./lib/whatsapp.js";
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
  // Stop button during the live GIF loop: ends the session, then the device is unlinked.
  socket.on("gif-stop", () => {
    stopGifSession(socket.id);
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

// Fail-closed-ish (from main): no static fallback secret — if SESSION_SECRET
// is unset, use an ephemeral random secret (sessions reset on restart, but
// no forgeable default credential ever ships).
const sessionSecret =
  process.env["SESSION_SECRET"] ||
  (() => {
    logger.warn(
      "SESSION_SECRET not set — using an ephemeral secret; sessions reset on restart. Set SESSION_SECRET in the host env."
    );
    return randomBytes(32).toString("hex");
  })();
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
