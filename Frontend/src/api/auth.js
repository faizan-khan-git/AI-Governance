import { ApiError, request } from "./client.js";
import env from "../config/env.js";

/**
 * Sign-in and identity endpoints.
 *
 * Authentication is a session cookie set by the Backend after Google sign-in,
 * so these calls carry no token: the browser includes the cookie automatically.
 */

/** Absolute (or same-origin) URL of the Backend's sign-in entry point. */
const signInUrl = () => env.apiUrl("/auth/google");

/**
 * Ask the Backend who the current session belongs to.
 * Never throws for an anonymous visitor: that is a normal state, not an error.
 *
 * @returns {Promise<{ authenticated: boolean, user?: object }>}
 */
export async function getSession() {
  try {
    const res = await request("/auth/me", { method: "GET" });
    return res?.data ?? { authenticated: false };
  } catch (error) {
    if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) {
      throw error;
    }
    return { authenticated: false };
  }
}

/**
 * Start sign-in by navigating to the Backend, which redirects to Google.
 * A full navigation (not fetch) is required: the OAuth handshake sets cookies
 * and Google must be able to show its own account chooser.
 */
export function startSignIn() {
  window.location.assign(signInUrl());
}

/**
 * End the session and clear the cookie.
 * @returns {Promise<void>}
 */
export async function signOut() {
  await request("/auth/signout", { method: "POST" });
}

/**
 * Query which sign-in methods this deployment offers.
 * @returns {Promise<{ google: boolean, signInUrl: string }>}
 */
export async function getAuthConfig() {
  const res = await request("/auth/config", { method: "GET" });
  return res?.data ?? { google: false, signInUrl: "/auth/google", emailCode: false };
}

/**
 * What email challenge is pending for this browser?
 * Returns `{ pending: false }` when there is nothing to verify.
 *
 * @returns {Promise<{ pending: boolean, email?: string, expiresAt?: string,
 *   resendAvailableInSeconds?: number, resendable?: boolean, attemptsRemaining?: number }>}
 */
export async function getOtpStatus() {
  const res = await request("/auth/otp", { method: "GET" });
  return res?.data ?? { pending: false };
}

/**
 * Submit the emailed code. On success the Backend sets the session cookie.
 * @param {string} code 6 digits
 * @returns {Promise<{ authenticated: boolean, user?: object }>}
 */
export async function verifyOtp(code) {
  const res = await request("/auth/otp/verify", {
    method: "POST",
    body: { code },
  });
  return res?.data ?? { authenticated: false };
}

/**
 * Ask for a replacement code for the same sign-in attempt.
 * @returns {Promise<{ sent: boolean, expiresAt: string, resendAvailableInSeconds: number }>}
 */
export async function resendOtp() {
  const res = await request("/auth/otp/resend", { method: "POST" });
  return res?.data ?? { sent: false };
}

/** Abandon the pending attempt so no code can be used. */
export async function cancelOtp() {
  await request("/auth/otp/cancel", { method: "POST" });
}

export default {
  getSession,
  startSignIn,
  signOut,
  getAuthConfig,
  getOtpStatus,
  verifyOtp,
  resendOtp,
  cancelOtp,
};
