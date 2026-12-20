import nodemailer from "nodemailer";
import { logger } from "./logger.js";

// Email notifications are optional. Configure via host env vars only:
// SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, NOTIFY_EMAIL.
// If SMTP is not configured, notifications are skipped (app keeps working).
function getTransporter() {
  const host = process.env["SMTP_HOST"];
  const user = process.env["SMTP_USER"];
  const pass = process.env["SMTP_PASS"];
  if (!host || !user || !pass) return null;
  return nodemailer.createTransport({
    host,
    port: Number(process.env["SMTP_PORT"] || 587),
    secure: Number(process.env["SMTP_PORT"] || 587) === 465,
    auth: { user, pass },
  });
}

async function send(subject: string, text: string): Promise<void> {
  const transporter = getTransporter();
  const to = process.env["NOTIFY_EMAIL"] || process.env["ADMIN_EMAIL"];
  if (!transporter || !to) {
    logger.info({ subject }, "Email not configured; skipping notification");
    return;
  }
  await transporter.sendMail({
    from: process.env["SMTP_USER"],
    to,
    subject,
    text,
  });
}

export async function sendNewUserNotification(user: {
  name: string;
  email: string;
  createdAt: string;
}): Promise<void> {
  await send(
    "Fullscreen DP AI — new user signed up",
    `Name: ${user.name}\nEmail: ${user.email}\nSigned up: ${user.createdAt}`,
  );
}

export async function sendAccessStatusNotification(user: {
  name: string;
  email: string;
  action: string;
}): Promise<void> {
  await send(
    `Fullscreen DP AI — access ${user.action}`,
    `Name: ${user.name}\nEmail: ${user.email}\nAction: ${user.action}`,
  );
}
