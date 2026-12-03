import config from "../config/index.js";
import logger from "../utils/logger.js";
import ApiError from "../utils/ApiError.js";
import {
  buildAuthUrl,
  createPkcePair,
  createRandomToken,
  exchangeCode,
  isGoogleConfigured,
  verifyGoogleIdToken,
} from "../auth/google.js";
import {
  activateSignIn,
  checkSignInEligibility,
  createSession,
  destroySession,
  recordDenial,
  resolveSession,
} from "../services/identity.service.js";
import {
  cancelChallenge,
  createChallenge,
  describeChallenge,
  resendChallenge,
  verifyChallenge,
} from "../services/otp.service.js";
import { mailTransport, sendSignInCode } from "../services/mailer.js";
import { SESSION_COOKIE, readCookie } from "../middlewares/authenticate.js";

/**
 * Browser sign-in endpoints (Google OpenID Connect + emailed code).
 *
 * Access is invite-only: a verified Google identity is checked against
 * ai_registry.users, which an administrator controls. A session is created only
 * after the person enters the code sent to the address on that invitation.
 */

/** Transient cookie holding the CSRF state, nonce and PKCE verifier. */
const OAUTH_COOKIE = "aigov_oauth";
/** Transient cookie tying the browser to one pending email challenge. */
const OTP_COOKIE = "aigov_otp";
const isProduction = () => config.env === "production";

/**
 * Short-lived, signed-value cookie for the OAuth handshake.
 * @param {import('express').Response} res
 * @param {object} payload
 */
function setOauthCookie(res, payload) {
  const value = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const parts = [
    `${OAUTH_COOKIE}=${value}`,
    "Path=/auth",
    "HttpOnly",
    `Max-Age=${config.identity.oauthStateTtlSeconds}`,
    isProduction() ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isProduction()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

/**
 * Clear the handshake cookie.
 * @param {import('express').Response} res
 */
function clearOauthCookie(res) {
  const parts = [
    `${OAUTH_COOKIE}=`,
    "Path=/auth",
    "HttpOnly",
    "Max-Age=0",
    isProduction() ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isProduction()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

/**
 * Read and parse the handshake cookie.
 * @param {import('express').Request} req
 * @returns {object|null}
 */
function readOauthCookie(req) {
  const raw = readCookie(req, OAUTH_COOKIE);
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Set the session cookie. HttpOnly so page scripts cannot read it; the
 * frontend learns who it is from GET /auth/me instead.
 *
 * @param {import('express').Response} res
 * @param {string} token
 * @param {Date} expiresAt
 */
function setSessionCookie(res, token, expiresAt) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    `Expires=${expiresAt.toUTCString()}`,
    isProduction() ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isProduction()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

/**
 * Clear the session cookie.
 * @param {import('express').Response} res
 */
function clearSessionCookie(res) {
  const parts = [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
    isProduction() ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isProduction()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

/**
 * Cookie that ties this browser to one pending email challenge. Scoped to
 * /auth so it is only sent to the sign-in endpoints.
 *
 * @param {import('express').Response} res
 * @param {string} token
 * @param {Date} expiresAt
 */
function setOtpCookie(res, token, expiresAt) {
  const parts = [
    `${OTP_COOKIE}=${token}`,
    "Path=/auth",
    "HttpOnly",
    `Expires=${expiresAt.toUTCString()}`,
    isProduction() ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isProduction()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

/**
 * Clear the pending-challenge cookie.
 * @param {import('express').Response} res
 */
function clearOtpCookie(res) {
  const parts = [
    `${OTP_COOKIE}=`,
    "Path=/auth",
    "HttpOnly",
    "Max-Age=0",
    isProduction() ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isProduction()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

/** Public shape of a user, safe to send to the browser. */
const publicUser = (u) => ({
  endUser: u.end_user,
  email: u.email,
  displayName: u.display_name || u.email,
  role: u.role,
  status: u.status,
  department: u.department ?? null,
  lastSignInAt: u.last_sign_in_at ?? null,
});

/**
 * GET /auth/google — begin sign-in.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export function beginGoogleSignIn(_req, res) {
  if (!isGoogleConfigured()) {
    return res.status(503).json({
      success: false,
      error: {
        code: "google_not_configured",
        message: "Company sign-in is not configured on this deployment.",
      },
    });
  }

  const state = createRandomToken();
  const nonce = createRandomToken();
  const { verifier, challenge } = createPkcePair();

  setOauthCookie(res, { state, nonce, verifier });

  const url = buildAuthUrl({
    state,
    nonce,
    codeChallenge: challenge,
    redirectUri: config.google.redirectUri,
  });
  return res.redirect(url);
}

/**
 * GET /auth/google/callback — finish the Google step.
 *
 * A successful Google check does not create a session: it opens an email
 * challenge and sends a code. The user is activated only when that code is
 * verified by POST /auth/otp/verify.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function googleCallback(req, res, next) {
  const appUrl = config.google.appUrl;
  const fail = async (reason, status = 403) => {
    clearOauthCookie(res);
    await recordDenial({
      email: req.query.email,
      reason,
      userAgent: req.get("user-agent"),
      ip: req.ip,
    });
    return res.redirect(`${appUrl}/?auth=denied&reason=${encodeURIComponent(reason)}`);
  };

  try {
    if (!isGoogleConfigured()) {
      return fail("google_not_configured", 503);
    }
    if (req.query.error) {
      return fail(String(req.query.error));
    }

    const handshake = readOauthCookie(req);
    if (!handshake) {
      return fail("state_missing");
    }
    if (!req.query.state || req.query.state !== handshake.state) {
      return fail("state_mismatch");
    }
    if (!req.query.code) {
      return fail("code_missing");
    }

    const tokens = await exchangeCode({
      code: String(req.query.code),
      codeVerifier: handshake.verifier,
      redirectUri: config.google.redirectUri,
    });

    const claims = await verifyGoogleIdToken(tokens.id_token, {
      nonce: handshake.nonce,
    });

    const email = String(claims.email ?? "").toLowerCase();
    const outcome = await checkSignInEligibility({
      subject: claims.sub,
      email,
      name: claims.name,
    });

    if (!outcome.allowed) {
      clearOauthCookie(res);
      await recordDenial({
        email: claims.email,
        subject: claims.sub,
        reason: outcome.reason,
        userAgent: req.get("user-agent"),
        ip: req.ip,
      });
      logger.info("Sign-in denied", { reason: outcome.reason });
      return res.redirect(
        `${appUrl}/?auth=denied&reason=${encodeURIComponent(outcome.reason)}`,
      );
    }

    clearOauthCookie(res);

    // Emergency switch: with OTP_ENABLED=false the deployment keeps the old
    // single-step behaviour (still invite-only).
    if (!config.identity.otp.enabled) {
      const activated = await activateSignIn({
        userId: outcome.user.id,
        subject: claims.sub,
        name: claims.name,
      });
      if (!activated) {
        return fail("identity_mismatch");
      }
      const { token, expiresAt } = await createSession(activated, {
        userAgent: req.get("user-agent"),
        ip: req.ip,
      });
      setSessionCookie(res, token, expiresAt);
      logger.info("User signed in", {
        endUser: activated.end_user,
        role: activated.role,
      });
      return res.redirect(`${appUrl}/?auth=ok`);
    }

    const { token, code, expiresAt } = await createChallenge({
      user: outcome.user,
      subject: claims.sub,
      email: outcome.user.email,
      displayName: claims.name,
      userAgent: req.get("user-agent"),
      ip: req.ip,
    });

    try {
      await sendSignInCode({
        to: outcome.user.email,
        code,
        expiresMinutes: config.identity.otp.ttlMinutes,
        context: { ip: req.ip, userAgent: req.get("user-agent") },
      });
    } catch (error) {
      // Never leave a challenge behind that the person cannot complete.
      await cancelChallenge(token);
      logger.error("Sign-in email could not be delivered", {
        endUser: outcome.user.end_user,
        message: error.message,
      });
      clearOauthCookie(res);
      await recordDenial({
        email: claims.email,
        subject: claims.sub,
        reason: "email_delivery_failed",
        userAgent: req.get("user-agent"),
        ip: req.ip,
      });
      return res.redirect(`${appUrl}/?auth=denied&reason=email_delivery_failed`);
    }

    setOtpCookie(res, token, expiresAt);
    logger.info("Sign-in code issued", {
      endUser: outcome.user.end_user,
      transport: mailTransport(),
    });
    return res.redirect(`${appUrl}/?auth=otp`);
  } catch (error) {
    logger.warn("Sign-in failed", { message: error.message });
    clearOauthCookie(res);
    await recordDenial({
      reason: "verification_failed",
      userAgent: req.get("user-agent"),
      ip: req.ip,
    });
    return res.redirect(`${appUrl}/?auth=error`);
  }
}

/**
 * GET /auth/otp — what is the pending challenge?
 * Lets the sign-in screen show where the code went and when it expires.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function otpStatus(req, res, next) {
  try {
    const token = readCookie(req, OTP_COOKIE);
    const status = await describeChallenge(token);
    if (!status.pending) {
      clearOtpCookie(res);
      return res.status(200).json({ success: true, data: { pending: false } });
    }
    return res.status(200).json({ success: true, data: status });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /auth/otp/verify — finish sign-in with the emailed code.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function verifyOtp(req, res, next) {
  try {
    const token = readCookie(req, OTP_COOKIE);
    if (!token) {
      throw new ApiError(401, "Your verification expired. Please sign in again.", {
        code: "otp_missing",
      });
    }

    const challenge = await verifyChallenge({
      token,
      code: String(req.body?.code ?? ""),
    });

    const user = await activateSignIn({
      userId: challenge.user_id,
      subject: challenge.google_subject,
      name: challenge.display_name,
    });
    if (!user) {
      clearOtpCookie(res);
      await recordDenial({
        email: challenge.email,
        subject: challenge.google_subject,
        reason: "identity_mismatch",
        userAgent: req.get("user-agent"),
        ip: req.ip,
      });
      throw new ApiError(
        403,
        "Your access changed while you were signing in. Please contact an administrator.",
        { code: "identity_mismatch" },
      );
    }

    const { token: sessionToken, expiresAt } = await createSession(user, {
      userAgent: req.get("user-agent"),
      ip: req.ip,
    });

    clearOtpCookie(res);
    setSessionCookie(res, sessionToken, expiresAt);
    logger.info("User signed in after email verification", {
      endUser: user.end_user,
      role: user.role,
    });

    return res.status(200).json({
      success: true,
      data: { authenticated: true, user: publicUser(user) },
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /auth/otp/resend — send a replacement code for the same attempt.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function resendOtp(req, res, next) {
  try {
    const token = readCookie(req, OTP_COOKIE);
    if (!token) {
      throw new ApiError(401, "Your verification expired. Please sign in again.", {
        code: "otp_missing",
      });
    }

    const issued = await resendChallenge({ token });
    try {
      await sendSignInCode({
        to: issued.email,
        code: issued.code,
        expiresMinutes: config.identity.otp.ttlMinutes,
        context: { ip: req.ip, userAgent: req.get("user-agent") },
      });
    } catch (error) {
      // The stored code changed but nobody received it; end this attempt.
      await cancelChallenge(token);
      clearOtpCookie(res);
      throw error;
    }

    logger.info("Sign-in code resent", { transport: mailTransport() });
    return res.status(200).json({
      success: true,
      data: {
        sent: true,
        expiresAt: issued.expiresAt,
        resendAvailableInSeconds: issued.resendAvailableInSeconds,
      },
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /auth/otp/cancel — abandon the pending attempt.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function cancelOtp(req, res, next) {
  try {
    await cancelChallenge(readCookie(req, OTP_COOKIE));
    clearOtpCookie(res);
    return res.status(200).json({ success: true });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /auth/signout — end the session.
 *
 * CSRF is not a concern here (signing out is not a state change an attacker
 * gains from), but the cookie is required so only the real session is destroyed.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export async function signOut(req, res) {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) {
    try {
      await destroySession(token);
    } catch (error) {
      logger.warn("Could not destroy session", { message: error.message });
    }
  }
  clearSessionCookie(res);
  return res.status(200).json({ success: true });
}

/**
 * GET /auth/me — who am I?
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function me(req, res, next) {
  try {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token) {
      return res.status(200).json({ success: true, data: { authenticated: false } });
    }

    const user = await resolveSession(token);
    if (!user) {
      return res.status(200).json({ success: true, data: { authenticated: false } });
    }

    return res.status(200).json({
      success: true,
      data: { authenticated: true, user: publicUser(user) },
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * GET /auth/config — what sign-in methods does this deployment offer?
 * @param {import('express').Request} _req
 * @param {import('express').Response} res
 */
export function authConfig(_req, res) {
  res.status(200).json({
    success: true,
    data: {
      google: isGoogleConfigured(),
      signInUrl: "/auth/google",
      // Lets the sign-in screen explain the second step before it starts.
      emailCode: config.identity.otp.enabled,
    },
  });
}

export default {
  beginGoogleSignIn,
  googleCallback,
  otpStatus,
  verifyOtp,
  resendOtp,
  cancelOtp,
  signOut,
  me,
  authConfig,
};
