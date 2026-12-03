import nodemailer from "nodemailer";

import config from "../config/index.js";
import logger from "../utils/logger.js";
import ApiError from "../utils/ApiError.js";

/**
 * Outbound sign-in email.
 *
 * Two transports:
 *   smtp    - real delivery (production). Credentials come from the environment
 *             and are never logged.
 *   console - development only. The code is printed to the backend log so the
 *             flow is testable without a mail account.
 *
 * Delivery failures are fatal for the sign-in attempt: the console never grants
 * a session it could not verify by email.
 */

/** @type {import('nodemailer').Transporter|null} */
let transporter = null;

/**
 * @returns {boolean} true when a real mail server is configured
 */
export function isMailConfigured() {
  const { host, user, pass, from } = config.mail;
  return Boolean(config.mail.transport === "smtp" && host && user && pass && from);
}

/**
 * The transport that will actually be used.
 * @returns {"smtp"|"console"}
 */
export function mailTransport() {
  return isMailConfigured() ? "smtp" : "console";
}

/**
 * Lazily build the SMTP transport. Timeouts keep a wedged mail server from
 * holding a sign-in request open indefinitely.
 * @returns {import('nodemailer').Transporter}
 */
function getTransporter() {
  if (transporter) return transporter;

  transporter = nodemailer.createTransport({
    host: config.mail.host,
    port: config.mail.port,
    secure: config.mail.secure,
    auth: { user: config.mail.user, pass: config.mail.pass },
    pool: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return transporter;
}

/**
 * Confirm the SMTP credentials at boot. Never throws: a broken mail server must
 * not stop the process, but it must be obvious in the logs.
 * @returns {Promise<{ ok: boolean, transport: string, error?: string }>}
 */
export async function verifyMailTransport() {
  const transport = mailTransport();
  if (transport === "console") {
    return {
      ok: config.env !== "production",
      transport,
      ...(config.env === "production"
        ? { error: "SMTP is not configured in production" }
        : {}),
    };
  }
  try {
    await getTransporter().verify();
    return { ok: true, transport };
  } catch (error) {
    return { ok: false, transport, error: error.message };
  }
}

/** Escape a value for safe interpolation into the HTML body. */
const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * Render the message body. Deliberately link-free: a code that arrives with a
 * link trains people to click, which is exactly what phishing relies on.
 *
 * @param {{ code: string, expiresMinutes: number, context?: object }} params
 */
function buildMessage({ code, expiresMinutes, context = {} }) {
  const when = new Date().toUTCString();
  const where = [context.ip, context.userAgent].filter(Boolean).join(" · ") || "unknown device";

  const text = [
    "Your AI Governance sign-in code",
    "",
    `    ${code}`,
    "",
    `It expires in ${expiresMinutes} minutes and can be used once.`,
    "",
    `Requested: ${when}`,
    `Device:    ${where}`,
    "",
    "If this wasn't you, do not share this code. Someone tried to sign in to",
    "your account — tell your administrator straight away.",
    "",
    "AI Governance Console",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#05060f;color:#e7e9ff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <div style="max-width:440px;margin:0 auto;padding:28px;border-radius:20px;background:#0d1024;border:1px solid #262a4d;">
      <p style="margin:0 0 6px;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#8f95c9;">AI Governance Console</p>
      <h1 style="margin:0 0 18px;font-size:20px;font-weight:700;">Your sign-in code</h1>
      <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#b9bfe6;">Enter this code to finish signing in:</p>
      <p style="margin:0 0 18px;padding:16px;border-radius:14px;background:#151a36;border:1px solid #2c3260;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:30px;letter-spacing:.28em;font-weight:700;color:#8ff3e6;">${escapeHtml(code)}</p>
      <p style="margin:0 0 6px;font-size:13px;line-height:1.6;color:#b9bfe6;">It expires in <strong>${escapeHtml(expiresMinutes)} minutes</strong> and can be used once.</p>
      <p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#8f95c9;">Requested: ${escapeHtml(when)}<br />Device: ${escapeHtml(where)}</p>
      <p style="margin:18px 0 0;font-size:12px;line-height:1.6;color:#8f95c9;">If this wasn't you, do not share this code. Someone tried to sign in to your account — tell your administrator straight away.</p>
    </div>
  </body>
</html>`;

  return { text, html };
}

/**
 * Deliver a sign-in code.
 *
 * @param {{ to: string, code: string, expiresMinutes: number, context?: object }} params
 * @returns {Promise<{ transport: "smtp"|"console" }>}
 * @throws {ApiError} 502 when delivery fails, so the caller can refuse the sign-in
 */
export async function sendSignInCode({ to, code, expiresMinutes, context = {} }) {
  const transport = mailTransport();

  if (transport === "console") {
    if (config.env === "production") {
      // Defence in depth: startup validation already refuses this combination.
      logger.error("Sign-in email is not configured; refusing to print a code in production");
      throw new ApiError(
        502,
        "Sign-in email is not configured on this deployment. Please contact an administrator.",
        { code: "email_delivery_failed" },
      );
    }
    logger.warn("Sign-in code generated (development transport)", {
      to,
      code,
      expiresMinutes,
    });
    return { transport };
  }

  const { text, html } = buildMessage({ code, expiresMinutes, context });
  const from = `"${config.mail.fromName.replace(/"/g, "")}" <${config.mail.from}>`;

  try {
    const info = await getTransporter().sendMail({
      from,
      to,
      subject: "Your AI Governance sign-in code",
      text,
      html,
    });
    logger.info("Sign-in code sent", {
      transport: "smtp",
      messageId: info?.messageId,
    });
    return { transport };
  } catch (error) {
    logger.error("Sign-in code delivery failed", { message: error.message });
    throw new ApiError(
      502,
      "We could not send the verification email. Please try again in a moment.",
      { code: "email_delivery_failed" },
    );
  }
}

export default {
  isMailConfigured,
  mailTransport,
  verifyMailTransport,
  sendSignInCode,
};
