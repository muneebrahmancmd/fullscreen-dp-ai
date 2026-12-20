import type { User } from "./db.js";

export const ADMIN_EMAIL = (
  process.env["ADMIN_EMAIL"] || "muneebrahma.n500@gmail.com"
)
  .trim()
  .toLowerCase();

export function isAdminUser(user: Pick<User, "email"> | undefined): boolean {
  return user?.email.trim().toLowerCase() === ADMIN_EMAIL.trim().toLowerCase();
}
