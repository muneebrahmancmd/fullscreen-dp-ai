import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { Server as SocketIOServer } from "socket.io";
import { getDb, getDataDir, User } from "../lib/db.js";
import { isAdminUser } from "../lib/admin.js";
import { sendAccessStatusNotification } from "../lib/email.js";
import { isDemoMode, DEMO_USER } from "../lib/demo.js";
import { processWhatsApp, type PairMode, type DpType } from "../lib/whatsapp.js";
import { isGifBuffer } from "../lib/gif-dp.js";
import { normalizePhone } from "../lib/phone.js";
import { logger } from "../lib/logger.js";

const router = Router();

const uploadsDir = path.join(getDataDir(), "uploads");
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || ".jpg";
    cb(null, `upload_${Date.now()}${ext}`);
  },
});

const upload = multer({ storage });

let io: SocketIOServer | null = null;

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  if (!isAdminUser(req.user as User)) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

function requireActiveAccess(req: Request, res: Response, next: NextFunction): void {
  if (isDemoMode()) {
    next();
    return;
  }
  if (!req.user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  const user = req.user as User;
  if (!user.accessGranted || user.revoked) {
    res.status(403).json({ error: "Access has not been granted for this account" });
    return;
  }
  next();
}

export function setSocketIO(socketIO: SocketIOServer) {
  io = socketIO;
}

router.get("/me", (req: Request, res: Response) => {
  if (isDemoMode()) {
    res.json(DEMO_USER);
    return;
  }
  if (!req.user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  res.json(req.user);
});

router.get("/admin/me", requireAdmin, (_req: Request, res: Response) => {
  res.json({ isAdmin: true });
});

router.get("/admin/users", requireAdmin, (_req: Request, res: Response) => {
  const db = getDb();
  db.read();
  const users = db.get("users").value() as User[];

  res.json({
    users: users
      .map(({ id, name, email, picture, createdAt, accessGranted, revoked }) => ({
        id,
        name,
        email,
        picture,
        createdAt,
        accessGranted: Boolean(accessGranted) && !revoked,
        revoked: Boolean(revoked),
        isAdmin: isAdminUser({ email }),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  });
});

router.post("/admin/users/:id/access", requireAdmin, (req: Request, res: Response) => {
  const action = req.body?.action;
  if (action !== "grant" && action !== "revoke") {
    res.status(400).json({ error: "Action must be grant or revoke" });
    return;
  }

  const db = getDb();
  db.read();
  const target = db.get("users").find({ id: req.params.id }).value() as User | undefined;
  if (!target) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (isAdminUser(target)) {
    res.status(400).json({ error: "Admin access cannot be changed here" });
    return;
  }

  const currentlyActive = Boolean(target.accessGranted) && !target.revoked;
  const currentlyRevoked = Boolean(target.revoked);
  const shouldNotify = action === "grant" ? !currentlyActive : !currentlyRevoked;
  const access = action === "grant"
    ? { approved: true, accessGranted: true, revoked: false }
    : { approved: false, accessGranted: false, revoked: true };
  db.get("users").find({ id: target.id }).assign(access).write();

  if (shouldNotify) {
    void sendAccessStatusNotification({
      name: target.name,
      email: target.email,
      action,
    });
  }

  res.json({ success: true, action });
});

router.post("/verify-code", (req: Request, res: Response) => {
  const { code } = req.body;
  const masterCode = process.env["MASTER_ACCESS_CODE"];

  if (!req.user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  if (!masterCode) {
    res.status(503).json({ error: "Access code is not configured on the server" });
    return;
  }

  if (typeof code !== "string" || code !== masterCode) {
    res.status(400).json({ error: "Invalid access code" });
    return;
  }

  const db = getDb();
  const user = req.user as { id: string };
  const dbUser = db.get("users").find({ id: user.id }).value();
  if (!dbUser) {
    res.status(404).json({ error: "User account not found" });
    return;
  }
  if (dbUser.revoked) {
    res.status(403).json({ error: "Access has been revoked. Contact the admin for help." });
    return;
  }
  if (dbUser) {
    db.get("users").find({ id: user.id }).assign({ approved: true, accessGranted: true }).write();
    (req.user as Record<string, unknown>).accessGranted = true;
    (req.user as Record<string, unknown>).approved = true;
  }

  res.json({ success: true });
});

router.post("/start", requireActiveAccess, upload.single("image"), async (req: Request, res: Response) => {
  const { phone, socketId, mode, dpType: dpTypeRaw, pacing: pacingRaw, experimentRaw: experimentRawRaw } = req.body as { phone?: string; socketId?: string; mode?: string; dpType?: string; pacing?: string; experimentRaw?: string };
  // GIF options. Safe pacing is the default. Burst and the raw experiment are explicit opt-ins.
  const pacing: "safe" | "burst" = pacingRaw === "burst" ? "burst" : "safe";
  const experimentRaw = experimentRawRaw === "1" || experimentRawRaw === "true";
  const file = req.file;
  const pairMode: PairMode = mode === "pairing" ? "pairing" : "qr";
  // Picture is the default and keeps the existing flow. "gif" selects the animated pipeline.
  if (dpTypeRaw !== undefined && dpTypeRaw !== "" && dpTypeRaw !== "picture" && dpTypeRaw !== "gif") {
    if (file?.path) fs.unlink(file.path, () => {});
    res.status(400).json({ error: "Unknown DP type. Choose Picture or GIF." });
    return;
  }
  const dpType: DpType = dpTypeRaw === "gif" ? "gif" : "picture";

  if (!file) {
    res.status(400).json({ error: "No image uploaded" });
    return;
  }

  if (dpType === "gif") {
    const head = await fs.promises.readFile(file.path).then((b) => b.subarray(0, 6)).catch(() => Buffer.alloc(0));
    if (!isGifBuffer(head)) {
      if (file.path) fs.unlink(file.path, () => {});
      res.status(400).json({ error: "GIF mode needs an animated .gif file. Choose a GIF, or switch to Picture mode for photos." });
      return;
    }
  }

  if (!socketId) {
    if (file.path) fs.unlink(file.path, () => {});
    res.status(400).json({ error: "Missing socketId — refresh the page and try again." });
    return;
  }

  let normalizedPhone: string | undefined;
  if (pairMode === "pairing") {
    const parsed = normalizePhone(phone ?? "");
    if (!parsed.ok) {
      if (file.path) fs.unlink(file.path, () => {});
      res.status(400).json({ error: parsed.error });
      return;
    }
    normalizedPhone = parsed.phone;
  }

  res.json({ success: true, mode: pairMode });

  if (!io) return;

  processWhatsApp({ mode: pairMode, dpType, phone: normalizedPhone, filePath: file.path, socketId, io, pacing, experimentRaw: experimentRaw && dpType === "gif" }).catch((err) => {
    logger.error({ err: String(err) }, "[whatsapp] unhandled flow error");
  });
});

export default router;
