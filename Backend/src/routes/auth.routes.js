import { Router } from "express";
import rateLimit from "express-rate-limit";

import * as authController from "../controllers/auth.controller.js";
import config from "../config/index.js";
import ApiError from "../utils/ApiError.js";

const router = Router();

/**
 * Sign-in endpoints.
 *
 * These are mounted at /auth (outside /api) because Google redirects the
 * browser here, and cookies are scoped to this path during the handshake.
 *
 * The rate limiter applies to sign-in attempts only: it keeps a password-less
 * flow from being hammered, without affecting normal API traffic.
 */
const signInLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "rate_limited",
      message: "Too many sign-in attempts. Please wait a moment and try again.",
    },
  },
});

/**
 * Tighter limit for code submission: a 6-digit code must not be guessable by
 * volume. Each challenge also locks after a handful of wrong guesses, so this
 * per-IP ceiling only has to stop spraying across many challenges.
 */
const otpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "rate_limited",
      message: "Too many verification attempts. Please wait a moment and try again.",
    },
  },
});

router.get("/config", authController.authConfig);
router.get("/me", authController.me);
router.get("/google", signInLimiter, authController.beginGoogleSignIn);
router.get("/google/callback", signInLimiter, authController.googleCallback);

/**
 * The code endpoints only ever run for a browser on this site. Browsers send
 * `Origin` on cross-site POSTs, so rejecting a foreign one stops another site
 * from making us email codes or cancelling a pending attempt. Requests without
 * the header (non-browser clients, curl) are unaffected.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} _res
 * @param {import('express').NextFunction} next
 */
function requireTrustedOrigin(req, _res, next) {
  const origin = req.get("origin");
  const allowed = new Set(config.cors.origins);
  if (config.google.appUrl) {
    try {
      allowed.add(new URL(config.google.appUrl).origin);
    } catch {
      // A malformed APP_URL is already reported by startup validation.
    }
  }
  if (!origin || allowed.has(origin) || allowed.has("*")) return next();
  return next(
    new ApiError(403, "This sign-in request came from an untrusted page.", {
      code: "origin_not_allowed",
    }),
  );
}

// Second step: the emailed code. All of these carry the aigov_otp cookie.
router.get("/otp", otpLimiter, authController.otpStatus);
router.post("/otp/verify", otpLimiter, requireTrustedOrigin, authController.verifyOtp);
router.post("/otp/resend", otpLimiter, requireTrustedOrigin, authController.resendOtp);
router.post("/otp/cancel", otpLimiter, requireTrustedOrigin, authController.cancelOtp);

router.post("/signout", authController.signOut);

export default router;
