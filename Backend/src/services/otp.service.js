import crypto from "node:crypto";

import { query } from "../config/db.js";
import config from "../config/index.js";
import logger from "../utils/logger.js";
import ApiError from "../utils/ApiError.js";

/**
 * The emailed second step of sign-in.
 *
 * Google proves the account; an administrator's invitation proves the right to
 * use the console. This module adds the last check: the person can read the
 * mailbox the invitation was sent to.
 *
 * Security properties:
 *   - the code is stored only as an HMAC, keyed by AUTH_OTP_SECRET;
 *   - the browser holds an opaque token, not the code;
 *   - each challenge allows a fixed number of wrong guesses;
 *   - consuming a challenge is a single conditional UPDATE, so concurrent
 *     requests cannot reuse a code or squeeze out extra attempts;
 *   - nothing about the user is written until the code is accepted.
 */

/** @returns {string} the key used to hash codes and browser tokens */
const secret = () => String(config.identity.otp.secret ?? "");

/**
 * Keyed hash of a value. Used for both the code (so a database leak cannot be
 * brute-forced) and the browser token (so a leak cannot be replayed).
 * @param {string} value
 * @returns {string} 64 hex characters
 */
export function hashForStorage(value) {
  return crypto.createHmac("sha256", secret()).update(String(value)).digest("hex");
}

/**
 * Compare two hex digests without leaking where they first differ.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeEqualHex(a, b) {
  const left = Buffer.from(String(a ?? ""), "hex");
  const right = Buffer.from(String(b ?? ""), "hex");
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * A uniformly random 6-digit code. `randomInt` avoids the modulo bias that
 * `randomBytes() % 1000000` would introduce.
 * @returns {string}
 */
export function generateCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * Partly hide an address so the sign-in screen can confirm where the code went
 * without publishing the whole mailbox.
 * @param {string} email
 * @returns {string}
 */
export function maskEmail(email) {
  const value = String(email ?? "");
  const at = value.lastIndexOf("@");
  if (at <= 0) return "your registered email address";
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const keep = local.length <= 2 ? 1 : 2;
  const hidden = Math.max(3, Math.min(local.length - keep, 6));
  return `${local.slice(0, keep)}${"•".repeat(hidden)}@${domain}`;
}

const otp = () => config.identity.otp;

/**
 * Retire every outstanding challenge for a user, so only the newest code works.
 * @param {string} userId
 */
async function retirePending(userId) {
  await query(
    `UPDATE ai_registry.login_challenges
        SET consumed_at = COALESCE(consumed_at, NOW()),
            expires_at  = LEAST(expires_at, NOW())
      WHERE user_id = $1
        AND consumed_at IS NULL`,
    [userId],
  );
}

/**
 * Open a challenge and return the plaintext code exactly once, for delivery.
 *
 * @param {object} params
 * @param {object} params.user the invited users row
 * @param {string} params.subject verified Google subject
 * @param {string} params.email verified email (the registered address)
 * @param {string} [params.displayName]
 * @param {string} [params.userAgent]
 * @param {string} [params.ip]
 * @returns {Promise<{ token: string, code: string, expiresAt: Date }>}
 */
export async function createChallenge({
  user,
  subject,
  email,
  displayName,
  userAgent,
  ip,
}) {
  const settings = otp();

  const recent = await query(
    `SELECT COUNT(*)::INT AS n
       FROM ai_registry.login_challenges
      WHERE user_id = $1
        AND created_at > NOW() - INTERVAL '1 hour'`,
    [user.id],
  );
  if ((recent.rows[0]?.n ?? 0) >= settings.maxPerHour) {
    throw new ApiError(
      429,
      "Too many verification codes were requested for this account. Please try again later.",
      { code: "otp_rate_limited" },
    );
  }

  await retirePending(user.id);

  const token = crypto.randomBytes(32).toString("base64url");
  const code = generateCode();
  const expiresAt = new Date(Date.now() + settings.ttlMinutes * 60 * 1000);

  await query(
    `INSERT INTO ai_registry.login_challenges
       (token_hash, user_id, code_hash, google_subject, email, display_name,
        user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      hashForStorage(token),
      user.id,
      hashForStorage(code),
      subject,
      String(email).slice(0, 255),
      String(displayName ?? "").slice(0, 255) || null,
      String(userAgent ?? "").slice(0, 400),
      String(ip ?? "").slice(0, 60),
      expiresAt,
    ],
  );

  return { token, code, expiresAt };
}

/**
 * Load a challenge by its browser token, with the account state it depends on.
 * @param {string} token
 * @returns {Promise<object|null>}
 */
async function loadChallenge(token) {
  if (!token) return null;
  const res = await query(
    `SELECT c.*, u.status AS user_status
       FROM ai_registry.login_challenges c
       JOIN ai_registry.users u ON u.id = c.user_id
      WHERE c.token_hash = $1
      LIMIT 1`,
    [hashForStorage(token)],
  );
  return res.rows[0] ?? null;
}

/** @param {Date|string} value */
const isExpired = (value) => new Date(value).getTime() <= Date.now();

/**
 * @param {object} row a login_challenges row
 * @param {number} maxAttempts
 * @returns {number} whole seconds until a resend is allowed (0 = now)
 */
function resendWaitSeconds(row, maxAttempts) {
  const elapsed = (Date.now() - new Date(row.last_sent_at).getTime()) / 1000;
  const wait = otp().resendCooldownSeconds - elapsed;
  return row.attempts >= maxAttempts ? 0 : Math.max(0, Math.ceil(wait));
}

/**
 * Describe the pending challenge for the sign-in screen.
 *
 * @param {string} token
 * @returns {Promise<{ pending: boolean, email?: string, expiresAt?: Date,
 *   resendAvailableInSeconds?: number, resendable?: boolean,
 *   attemptsRemaining?: number }>}
 */
export async function describeChallenge(token) {
  const row = await loadChallenge(token);
  if (!row || row.consumed_at || isExpired(row.expires_at)) {
    return { pending: false };
  }

  const settings = otp();
  return {
    pending: true,
    email: maskEmail(row.email),
    expiresAt: row.expires_at,
    attemptsRemaining: Math.max(settings.maxAttempts - row.attempts, 0),
    resendable: row.resend_count < settings.maxResends,
    resendAvailableInSeconds: resendWaitSeconds(row, settings.maxAttempts),
  };
}

/**
 * Check a submitted code and consume the challenge on success.
 *
 * @param {{ token?: string, code?: string }} params
 * @returns {Promise<object>} the consumed challenge row
 * @throws {ApiError} with a code the UI can explain
 */
export async function verifyChallenge({ token, code }) {
  const settings = otp();
  const row = await loadChallenge(token);

  if (!row) {
    throw new ApiError(401, "This sign-in attempt is no longer valid. Please sign in again.", {
      code: "otp_missing",
    });
  }
  if (row.consumed_at) {
    throw new ApiError(401, "This code has already been used. Please sign in again.", {
      code: "otp_used",
    });
  }
  if (isExpired(row.expires_at)) {
    throw new ApiError(410, "That code expired. Please sign in again to get a new one.", {
      code: "otp_expired",
    });
  }
  if (row.attempts >= settings.maxAttempts) {
    throw new ApiError(429, "Too many incorrect codes. Please sign in again.", {
      code: "otp_locked",
    });
  }
  if (row.user_status !== "active" && row.user_status !== "invited") {
    throw new ApiError(403, "Your access is not active. Please contact an administrator.", {
      code: `account_${row.user_status}`,
    });
  }

  const submitted = String(code ?? "").trim();
  if (!/^\d{6}$/.test(submitted)) {
    throw new ApiError(400, "Enter the 6-digit code from the email.", {
      code: "otp_invalid_request",
    });
  }

  if (!safeEqualHex(hashForStorage(submitted), row.code_hash)) {
    // Count the attempt and burn the challenge on the last one, in one statement.
    const counted = await query(
      `UPDATE ai_registry.login_challenges
          SET attempts    = attempts + 1,
              consumed_at = CASE WHEN attempts + 1 >= $2 THEN NOW() ELSE consumed_at END
        WHERE id = $1
          AND consumed_at IS NULL
        RETURNING attempts`,
      [row.id, settings.maxAttempts],
    );
    if (counted.rowCount === 0) {
      throw new ApiError(401, "This sign-in attempt is no longer valid. Please sign in again.", {
        code: "otp_missing",
      });
    }

    const attemptsUsed = counted.rows[0].attempts;
    const remaining = Math.max(settings.maxAttempts - attemptsUsed, 0);
    if (remaining === 0) {
      throw new ApiError(429, "Too many incorrect codes. Please sign in again.", {
        code: "otp_locked",
      });
    }
    throw new ApiError(401, "That code is not correct.", {
      code: "otp_incorrect",
      details: { attemptsRemaining: remaining },
    });
  }

  // Consume atomically: only one request can win this UPDATE.
  const consumed = await query(
    `UPDATE ai_registry.login_challenges
        SET consumed_at = NOW()
      WHERE id = $1
        AND consumed_at IS NULL
        AND expires_at > NOW()
        AND attempts < $2
      RETURNING *`,
    [row.id, settings.maxAttempts],
  );
  if (consumed.rowCount === 0) {
    throw new ApiError(401, "This sign-in attempt is no longer valid. Please sign in again.", {
      code: "otp_missing",
    });
  }

  return consumed.rows[0];
}

/**
 * Issue a replacement code for the same challenge, honouring the cooldown and
 * the per-sign-in resend budget.
 *
 * @param {{ token?: string }} params
 * @returns {Promise<{ code: string, email: string, expiresAt: Date,
 *   resendAvailableInSeconds: number }>}
 */
export async function resendChallenge({ token }) {
  const settings = otp();
  const row = await loadChallenge(token);

  if (!row || row.consumed_at || isExpired(row.expires_at)) {
    throw new ApiError(401, "This sign-in attempt has expired. Please sign in again.", {
      code: "otp_missing",
    });
  }
  if (row.resend_count >= settings.maxResends) {
    throw new ApiError(429, "This sign-in attempt has used all its resends. Please sign in again.", {
      code: "otp_resend_limit",
    });
  }

  const wait = resendWaitSeconds(row, settings.maxAttempts);
  if (wait > 0) {
    throw new ApiError(429, `Please wait ${wait}s before requesting another code.`, {
      code: "otp_resend_too_soon",
      details: { retryAfterSeconds: wait },
    });
  }

  const code = generateCode();
  const expiresAt = new Date(Date.now() + settings.ttlMinutes * 60 * 1000);

  const updated = await query(
    `UPDATE ai_registry.login_challenges
        SET code_hash     = $2,
            attempts      = 0,
            resend_count  = resend_count + 1,
            last_sent_at  = NOW(),
            expires_at    = $3
      WHERE id = $1
        AND consumed_at IS NULL
        AND expires_at > NOW()
        AND resend_count < $4
        AND last_sent_at <= NOW() - ($5 * INTERVAL '1 second')
      RETURNING *`,
    [row.id, hashForStorage(code), expiresAt, settings.maxResends, settings.resendCooldownSeconds],
  );

  if (updated.rowCount === 0) {
    throw new ApiError(429, "A code was just sent. Please wait a moment before asking again.", {
      code: "otp_resend_too_soon",
      details: { retryAfterSeconds: settings.resendCooldownSeconds },
    });
  }

  return {
    code,
    email: updated.rows[0].email,
    expiresAt,
    resendAvailableInSeconds: settings.resendCooldownSeconds,
  };
}

/**
 * Abandon a challenge (explicit cancel, or delivery failure).
 * @param {string} token
 */
export async function cancelChallenge(token) {
  if (!token) return;
  await query(
    `UPDATE ai_registry.login_challenges
        SET consumed_at = COALESCE(consumed_at, NOW()),
            expires_at  = LEAST(expires_at, NOW())
      WHERE token_hash = $1
        AND consumed_at IS NULL`,
    [hashForStorage(token)],
  );
}

/**
 * Delete codes that can no longer be used. Runs with the other housekeeping.
 * @returns {Promise<number>} rows removed
 */
export async function purgeExpiredChallenges() {
  try {
    const res = await query(
      `DELETE FROM ai_registry.login_challenges
        WHERE expires_at < NOW() - INTERVAL '1 day'
           OR consumed_at < NOW() - INTERVAL '1 day'`,
    );
    return res.rowCount ?? 0;
  } catch (error) {
    logger.warn("Could not purge expired sign-in challenges", { message: error.message });
    return 0;
  }
}

export default {
  hashForStorage,
  safeEqualHex,
  generateCode,
  maskEmail,
  createChallenge,
  describeChallenge,
  verifyChallenge,
  resendChallenge,
  cancelChallenge,
  purgeExpiredChallenges,
};
