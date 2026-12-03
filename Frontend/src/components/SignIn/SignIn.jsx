import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiArrowLeft, FiLogIn, FiMail, FiRefreshCw } from "react-icons/fi";

import { useAuth } from "../../context/AuthContext.jsx";
import { ApiError } from "../../api/client.js";
import {
  cancelOtp,
  getAuthConfig,
  getOtpStatus,
  resendOtp,
  verifyOtp,
} from "../../api/auth.js";
import styles from "./SignIn.module.css";

/** Human-readable explanation for each denial reason the Backend can return. */
const DENIAL_MESSAGES = {
  not_invited: "Access not granted. An administrator has to add your account first.",
  identity_mismatch: "This invitation is already linked to a different Google account.",
  account_suspended: "Your access has been suspended. Please contact an administrator.",
  account_removed: "Your access has been removed. Please contact an administrator.",
  state_mismatch: "The sign-in attempt could not be verified. Please try again.",
  state_missing: "The sign-in attempt expired. Please try again.",
  code_missing: "Google did not return an authorization code. Please try again.",
  verification_failed: "We could not verify your Google account. Please try again.",
  google_not_configured: "Company sign-in is not configured on this deployment.",
  access_denied: "Sign-in was cancelled.",
  email_delivery_failed:
    "We could not send the verification email. Please try again, or contact an administrator.",
};

/**
 * Sign-in screen.
 *
 * Two stages: Google proves the account, then a 6-digit code sent to the
 * administrator-registered address proves the person can read that mailbox.
 * No session exists until the code is accepted.
 */
export default function SignIn() {
  const { signIn, status, refresh } = useAuth();
  const [authConfig, setAuthConfig] = useState({
    google: false,
    emailCode: false,
    loading: true,
  });
  const [query] = useState(() => new URLSearchParams(window.location.search));

  // "idle" -> Google button; "otp" -> code form.
  const [stage, setStage] = useState("idle");
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const inputRef = useRef(null);

  const denied = useMemo(() => {
    if (query.get("auth") !== "denied") return null;
    const reason = query.get("reason") ?? "";
    return DENIAL_MESSAGES[reason] ?? "Sign-in was refused. Please contact an administrator.";
  }, [query]);

  const failed = useMemo(
    () => (query.get("auth") === "error" ? "Sign-in failed unexpectedly. Please try again." : null),
    [query],
  );

  // Consume the ?auth=... marker once, so a reload or a later sign-out does not
  // resurrect a stale "enter your code" screen.
  useEffect(() => {
    if (!query.toString()) return;
    window.history.replaceState({}, "", window.location.pathname || "/");
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    getAuthConfig()
      .then((data) => {
        if (!cancelled) setAuthConfig({ ...data, loading: false });
      })
      .catch(() => {
        if (!cancelled) setAuthConfig({ google: false, emailCode: false, loading: false });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A code was just emailed: show the form with the target address. A plain
  // reload also resumes a still-valid attempt instead of restarting sign-in.
  useEffect(() => {
    const authParam = query.get("auth");
    if (authParam && authParam !== "otp") return;

    let cancelled = false;
    if (authParam === "otp") setStage("otp");

    getOtpStatus()
      .then((data) => {
        if (cancelled) return;
        if (data?.pending) {
          setStage("otp");
          setChallenge(data);
          setResendIn(data.resendAvailableInSeconds ?? 0);
        } else if (authParam === "otp") {
          setStage("idle");
          setNotice("That verification expired. Please sign in again.");
        }
      })
      .catch(() => {
        if (cancelled || authParam !== "otp") return;
        setStage("idle");
        setNotice("Could not check the verification step. Please sign in again.");
      });

    return () => {
      cancelled = true;
    };
  }, [query]);

  // Countdown for the resend button.
  useEffect(() => {
    if (resendIn <= 0) return undefined;
    const timer = setInterval(() => {
      setResendIn((value) => (value <= 1 ? 0 : value - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendIn]);

  useEffect(() => {
    if (stage === "otp") inputRef.current?.focus();
  }, [stage]);

  const submitCode = useCallback(
    async (event) => {
      event.preventDefault();
      if (busy) return;
      const value = code.trim();
      if (!/^\d{6}$/.test(value)) {
        setError("Enter the 6-digit code from the email.");
        return;
      }

      setBusy(true);
      setError(null);
      try {
        await verifyOtp(value);
        // The session cookie is set; let the app resolve who it is.
        await refresh({ silent: true });
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.code === "otp_incorrect") {
            const left = err.details?.attemptsRemaining;
            setError(
              left != null
                ? `That code is not correct. ${left} ${left === 1 ? "try" : "tries"} left.`
                : "That code is not correct.",
            );
            setCode("");
            inputRef.current?.focus();
          } else if (
            err.code === "otp_missing" ||
            err.code === "otp_used" ||
            err.code === "otp_expired"
          ) {
            setStage("idle");
            setChallenge(null);
            setNotice(err.message);
          } else if (err.code === "otp_locked") {
            setStage("idle");
            setChallenge(null);
            setNotice("Too many incorrect codes. Please sign in again.");
          } else {
            setError(err.message);
          }
        } else {
          setError("Verification failed. Please try again.");
        }
      } finally {
        setBusy(false);
      }
    },
    [busy, code, refresh],
  );

  const handleResend = useCallback(async () => {
    if (busy || resendIn > 0) return;
    setBusy(true);
    setError(null);
    try {
      const res = await resendOtp();
      setNotice("A new code is on its way.");
      setResendIn(res?.resendAvailableInSeconds ?? 60);
      setCode("");
      inputRef.current?.focus();
    } catch (err) {
      if (err instanceof ApiError && err.code === "otp_resend_too_soon") {
        setResendIn(err.details?.retryAfterSeconds ?? 60);
        setError(err.message);
      } else if (err instanceof ApiError && err.code === "otp_missing") {
        setStage("idle");
        setChallenge(null);
        setNotice("That verification expired. Please sign in again.");
      } else {
        setError(err.message ?? "Could not resend the code.");
      }
    } finally {
      setBusy(false);
    }
  }, [busy, resendIn]);

  const handleCancel = useCallback(async () => {
    setBusy(true);
    try {
      await cancelOtp();
    } catch {
      // Abandoning locally is enough; the code expires on its own.
    } finally {
      setBusy(false);
      setStage("idle");
      setChallenge(null);
      setCode("");
      setError(null);
      setNotice(null);
    }
  }, []);

  const onCodeChange = (event) => {
    setCode(event.target.value.replace(/\D/g, "").slice(0, 6));
    setError(null);
  };

  return (
    <div className={styles.page}>
      <div className={styles.scene} aria-hidden="true" />

      <main className={styles.card}>
        <div className={styles.logo} aria-hidden="true">
          🛡️
        </div>
        <h1 className={styles.title}>AI Governance Console</h1>
        <p className={styles.subtitle}>
          {stage === "otp"
            ? "One last step: enter the code we emailed you."
            : "Sign in with your company Google account. Access is granted by an administrator."}
        </p>

        {denied && stage === "idle" && (
          <p className={styles.denied} role="alert">
            {denied}
          </p>
        )}
        {failed && stage === "idle" && (
          <p className={styles.denied} role="alert">
            {failed}
          </p>
        )}
        {notice && stage === "idle" && (
          <p className={styles.noticeStrong} role="status">
            {notice}
          </p>
        )}

        {stage === "idle" ? (
          <>
            <button
              type="button"
              className={styles.primary}
              onClick={signIn}
              disabled={authConfig.loading || !authConfig.google || status === "loading"}
            >
              {authConfig.loading || status === "loading" ? (
                <span className={styles.spinner} aria-hidden="true" />
              ) : (
                <FiLogIn aria-hidden="true" />
              )}
              {authConfig.loading ? "Checking sign-in…" : "Sign in with Google"}
            </button>

            {!authConfig.loading && !authConfig.google && (
              <p className={styles.notice}>
                Company sign-in is not configured on this deployment. An administrator
                must set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.
              </p>
            )}

            <p className={styles.notice}>
              {authConfig.emailCode
                ? "After Google confirms your account, we email a 6-digit code to the address your administrator registered."
                : "Prompts and replies are logged for governance and can be reviewed by administrators."}
            </p>
          </>
        ) : (
          <form className={styles.otpForm} onSubmit={submitCode} noValidate>
            <p className={styles.otpTarget}>
              <FiMail aria-hidden="true" />
              <span>
                Code sent to <strong>{challenge?.email ?? "your registered email"}</strong>
              </span>
            </p>

            <label className={styles.otpLabel} htmlFor="otp-code">
              Verification code
            </label>
            <input
              id="otp-code"
              ref={inputRef}
              className={styles.otpInput}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              placeholder="000000"
              value={code}
              onChange={onCodeChange}
              disabled={busy}
              aria-invalid={Boolean(error)}
            />

            {error && (
              <p className={styles.denied} role="alert">
                {error}
              </p>
            )}
            {notice && !error && (
              <p className={styles.noticeStrong} role="status">
                {notice}
              </p>
            )}

            <button type="submit" className={styles.primary} disabled={busy || code.length !== 6}>
              {busy ? <span className={styles.spinner} aria-hidden="true" /> : null}
              {busy ? "Verifying…" : "Verify and sign in"}
            </button>

            <div className={styles.otpActions}>
              <button
                type="button"
                className={styles.ghost}
                onClick={handleResend}
                disabled={busy || resendIn > 0 || challenge?.resendable === false}
              >
                <FiRefreshCw aria-hidden="true" />
                {resendIn > 0 ? `Resend in ${resendIn}s` : "Resend code"}
              </button>
              <button type="button" className={styles.ghost} onClick={handleCancel} disabled={busy}>
                <FiArrowLeft aria-hidden="true" />
                Use another account
              </button>
            </div>

            <p className={styles.notice}>
              The code expires in a few minutes and can be used once. If this wasn&apos;t
              you, tell your administrator.
            </p>
          </form>
        )}
      </main>
    </div>
  );
}
