import { Router } from "express";
import passport from "passport";
import { isGoogleConfigured } from "../lib/passport.js";
import { isDemoMode } from "../lib/demo.js";

const router = Router();

router.get("/auth/google", (req, res, next) => {
  if (!isGoogleConfigured()) {
    // No OAuth configured on this deployment: send demo visitors
    // straight to the app, everyone else to login with an explanation.
    if (isDemoMode()) {
      res.redirect("/");
    } else {
      res.redirect("/login.html?demo=1");
    }
    return;
  }
  passport.authenticate("google", { scope: ["profile", "email"] })(req, res, next);
});

router.get(
  "/auth/google/callback",
  (req, res, next) => {
    if (!isGoogleConfigured()) {
      res.redirect(isDemoMode() ? "/" : "/login.html?demo=1");
      return;
    }
    passport.authenticate("google", { failureRedirect: "/login.html" })(req, res, next);
  },
  (req, res) => {
    const user = req.user as { accessGranted?: boolean } | undefined;
    if (user && user.accessGranted) {
      res.redirect("/");
    } else {
      res.redirect("/verify.html");
    }
  }
);

router.get("/auth/logout", (req, res) => {
  req.logout(() => {
    req.session.destroy(() => {
      res.redirect("/login.html");
    });
  });
});

export default router;
