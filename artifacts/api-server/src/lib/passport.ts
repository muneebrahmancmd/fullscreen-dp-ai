import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";
import { getDb, User } from "./db.js";
import { sendNewUserNotification } from "./email.js";
import { isAdminUser } from "./admin.js";
import { logger } from "./logger.js";

export function isGoogleConfigured(): boolean {
  return Boolean(
    process.env["GOOGLE_CLIENT_ID"] &&
      process.env["GOOGLE_CLIENT_SECRET"] &&
      process.env["APP_URL"]
  );
}

export function setupPassport(): void {
  const clientID = process.env["GOOGLE_CLIENT_ID"];
  const clientSecret = process.env["GOOGLE_CLIENT_SECRET"];
  const appUrl = process.env["APP_URL"];

  if (!clientID || !clientSecret || !appUrl) {
    // Don't crash the whole server: homepage + health + demo mode still
    // work. Set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / APP_URL to
    // enable real Google login (see docs/DEPLOY.md).
    logger.warn(
      "Google OAuth not configured (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/APP_URL missing) — login disabled, DEMO_MODE still available"
    );
    return;
  }

  passport.use(
    new GoogleStrategy(
      {
        clientID,
        clientSecret,
        callbackURL: `${appUrl}/api/auth/google/callback`,
      },
      (_accessToken, _refreshToken, profile, done) => {
        try {
          const db = getDb();
          db.read();

          const email = profile.emails?.[0]?.value || "";
          const picture = profile.photos?.[0]?.value || "";

          let user = db.get("users").find({ id: profile.id }).value() as User | undefined;
          const isAdmin = isAdminUser({ email });

          if (!user) {
            const newUser: User = {
              id: profile.id,
              email,
              name: profile.displayName || "",
              picture,
              approved: isAdmin,
              accessGranted: isAdmin,
              revoked: false,
              createdAt: new Date().toISOString(),
            };
            db.get("users").push(newUser).write();
            user = newUser;

            // Notify admin of new registration (fire-and-forget, non-blocking)
            if (!isAdmin) {
              sendNewUserNotification({
                name: newUser.name,
                email: newUser.email,
                createdAt: newUser.createdAt,
              }).catch(() => { /* ignore email errors */ });
            }
          } else if (isAdmin) {
            const adminAccess = { approved: true, accessGranted: true, revoked: false };
            db.get("users").find({ id: profile.id }).assign(adminAccess).write();
            user = { ...user, ...adminAccess };
          }

          done(null, user);
        } catch (err) {
          done(err as Error);
        }
      }
    )
  );

  passport.serializeUser((user: Express.User, done) => {
    done(null, (user as User).id);
  });

  passport.deserializeUser((id: string, done) => {
    try {
      const db = getDb();
      db.read();
      const user = db.get("users").find({ id }).value() as User | undefined;
      done(null, user || false);
    } catch (err) {
      done(err as Error);
    }
  });
}
