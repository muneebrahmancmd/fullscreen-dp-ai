import nodemailer from "nodemailer";
import { logger } from "./logger.js";

/**
 * Optional email notifications.
 *
 * If SMTP_HOST / SMTP_USER / SMTP_PASS are not set these functions are
 * no-ops (they resolve immediately). The app never depends on email:
 * admin approval also works from /admin.html.
 *
 * Env:
 *   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASS, SMTP_FROM, ADMIN_EMAIL
 * Note: Render/Koyeb free tiers block outbound SMTP ports (25/465/587),
 * so on those hosts notifications stay silent unless you use an HTTP
 * mail API (see docs/DEPLOY.md).
 */

// NOTIFY_EMAIL (main) takes precedence, then ADMIN_EMAIL, then the default.
const ADMIN_EMAIL =
  process.env["NOTIFY_EMAIL"] ||
  process.env["ADMIN_EMAIL"] ||
  "muneebrahma.n500@gmail.com";
const FROM = process.env["SMTP_FROM"] || "Fullscreen DP AI <no-reply@localhost>";

let transporter: ReturnType<typeof nodemailer.createTransport> | null = null;
let transporterChecked = false;

function getTransporter() {
  if (transporterChecked) return transporter;
  transporterChecked = true;
  const host = process.env["SMTP_HOST"];
  const user = process.env["SMTP_USER"];
  const pass = process.env["SMTP_PASS"];
  if (!host || !user || !pass) {
    logger.info("Email: SMTP not configured — notifications disabled (no-op)");
    return null;
  }
  const port = Number(process.env["SMTP_PORT"] || "587");
  transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
  return transporter;
}

export async function sendNewUserNotification(user: {
  name: string;
  email: string;
  createdAt: string;
}): Promise<void> {
  const t = getTransporter();
  if (!t) return;
  try {
    await t.sendMail({
      from: FROM,
      to: ADMIN_EMAIL,
      subject: `New Fullscreen DP AI signup: ${user.email}`,
      text: `A new user registered for Fullscreen DP AI.\n\nName: ${user.name}\nEmail: ${user.email}\nCreated: ${user.createdAt}\n\nApprove or revoke access in the admin panel (/admin.html).`,
    });
  } catch (err) {
    logger.warn({ err }, "Email: failed to send new-user notification");
  }
}

export async function sendAccessStatusNotification(opts: {
  name: string;
  email: string;
  action: "grant" | "revoke";
}): Promise<void> {
  const t = getTransporter();
  if (!t) return;
  try {
    await t.sendMail({
      from: FROM,
      to: opts.email,
      subject:
        opts.action === "grant"
          ? "Your Fullscreen DP AI access is approved"
          : "Your Fullscreen DP AI access was revoked",
      text:
        opts.action === "grant"
          ? `Hi ${opts.name || "there"},\n\nYour Fullscreen DP AI access has been approved. You can now set your WhatsApp DP in fullscreen — no cropping.\n\nOpen the app and start: ${process.env["APP_URL"] || "/"}\n`
          : `Hi ${opts.name || "there"},\n\nYour Fullscreen DP AI access has been revoked. If you think this is a mistake, contact the admin.\n`,
    });
  } catch (err) {
    logger.warn({ err }, "Email: failed to send access-status notification");
  }
}
