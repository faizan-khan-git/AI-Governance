/**
 * Database-backed tests for the emailed sign-in code.
 *
 * Covers: nothing granted before the code, wrong-code counting, lockout,
 * expiry, single use, resend behaviour, and the interaction with account state.
 *
 * Run: node --test test/otp.e2e.test.js  (needs DATABASE_URL)
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV ||= "test";
process.env.SEED_DEMO_DATA = "false";
// Keep the lifecycle fast and deterministic for the test run.
process.env.OTP_MAX_ATTEMPTS ||= "3";
process.env.OTP_MAX_PER_HOUR ||= "50";
process.env.OTP_RESEND_COOLDOWN_SECONDS ||= "60";
process.env.OTP_MAX_RESENDS ||= "3";
process.env.OTP_TTL_MINUTES ||= "10";
process.env.MAIL_TRANSPORT ||= "console";

/** These tests need a real database; skip cleanly when one is not configured. */
const ready = Boolean(process.env.DATABASE_URL);
let pool, identity, users, otp, runIdentityMigrations, runAutoMigrations;

async function reset() {
  await pool.query(
    "TRUNCATE ai_registry.login_challenges, ai_registry.sessions, ai_registry.admin_actions, ai_registry.conversations, ai_registry.access_denials, ai_registry.users RESTART IDENTITY CASCADE",
  );
}

/** Invite a user and return the row. */
async function invite(email, role = "dev") {
  return users.inviteUser(
    { email, role, displayName: email.split("@")[0] },
    { email: "admin@example.com", end_user: "u_admin" },
    {},
  );
}

test("emailed sign-in code", async (t) => {
  if (!ready) {
    t.skip("DATABASE_URL not set - the code flow needs a database");
    return;
  }

  ({ default: { pool } } = await import("../src/config/db.js"));
  ({ runIdentityMigrations } = await import("../src/config/migrateIdentity.js"));
  ({ runAutoMigrations } = await import("../src/config/migrate.js"));
  identity = await import("../src/services/identity.service.js");
  users = await import("../src/services/users.service.js");
  otp = await import("../src/services/otp.service.js");

  // The identity views read audit_log, which the core migrations own.
  await runAutoMigrations(pool);
  await runIdentityMigrations(pool);
  await reset();

  const EMAIL = "code-user@example.com";
  const SUBJECT = "google-sub-code-user";

  await t.test("the eligibility check does not claim the invitation", async () => {
    await invite(EMAIL, "dev");

    const outcome = await identity.checkSignInEligibility({
      subject: SUBJECT,
      email: EMAIL,
    });
    assert.equal(outcome.allowed, true);

    const stored = await identity.findUser({ email: EMAIL });
    assert.equal(stored.status, "invited", "still invited until the code is verified");
    assert.equal(stored.google_subject, null, "subject is not bound before verification");
    assert.equal(stored.sign_in_count, 0);
  });

  let challenge;

  await t.test("a challenge is created and described without revealing the address", async () => {
    const user = await identity.findUser({ email: EMAIL });
    challenge = await otp.createChallenge({
      user,
      subject: SUBJECT,
      email: EMAIL,
      displayName: "Code User",
      userAgent: "test-agent",
      ip: "203.0.113.7",
    });

    assert.match(challenge.code, /^\d{6}$/);
    assert.ok(challenge.expiresAt > new Date());
    assert.ok(challenge.token.length >= 32);

    // Only the hash is stored, never the code itself.
    const stored = await pool.query(
      `SELECT code_hash, token_hash FROM ai_registry.login_challenges WHERE id = (
         SELECT id FROM ai_registry.login_challenges ORDER BY created_at DESC LIMIT 1)`,
    );
    assert.notEqual(stored.rows[0].code_hash, challenge.code);
    assert.notEqual(stored.rows[0].token_hash, challenge.token);

    const described = await otp.describeChallenge(challenge.token);
    assert.equal(described.pending, true);
    assert.equal(described.email, "co••••••@example.com");
    assert.equal(described.attemptsRemaining, 3);
    assert.ok(!JSON.stringify(described).includes(EMAIL), "raw address stays server-side");
  });

  await t.test("a wrong code is counted and says how many tries remain", async () => {
    const wrong = challenge.code === "000000" ? "111111" : "000000";
    await assert.rejects(
      () => otp.verifyChallenge({ token: challenge.token, code: wrong }),
      (error) => {
        assert.equal(error.code, "otp_incorrect");
        assert.equal(error.statusCode, 401);
        assert.equal(error.details.attemptsRemaining, 2);
        return true;
      },
    );
  });

  await t.test("the challenge locks after the configured number of wrong codes", async () => {
    const wrong = challenge.code === "000000" ? "111111" : "000000";
    await assert.rejects(
      () => otp.verifyChallenge({ token: challenge.token, code: wrong }),
      (error) => error.code === "otp_incorrect" && error.details.attemptsRemaining === 1,
    );
    await assert.rejects(
      () => otp.verifyChallenge({ token: challenge.token, code: wrong }),
      (error) => error.code === "otp_locked",
    );
    // The challenge is burned, so even the correct code cannot revive it.
    await assert.rejects(
      () => otp.verifyChallenge({ token: challenge.token, code: challenge.code }),
      (error) => error.code === "otp_used" || error.code === "otp_missing",
    );
    assert.equal((await otp.describeChallenge(challenge.token)).pending, false);
  });

  await t.test("a fresh code is accepted exactly once and is bound to the identity", async () => {
    const user = await identity.findUser({ email: EMAIL });
    const fresh = await otp.createChallenge({
      user,
      subject: SUBJECT,
      email: EMAIL,
    });

    const consumed = await otp.verifyChallenge({
      token: fresh.token,
      code: fresh.code,
    });
    assert.equal(consumed.google_subject, SUBJECT);
    assert.equal(consumed.email, EMAIL);
    assert.ok(consumed.consumed_at);

    await assert.rejects(
      () => otp.verifyChallenge({ token: fresh.token, code: fresh.code }),
      (error) => error.code === "otp_used",
    );
  });

  await t.test("activation happens only after the code is accepted", async () => {
    const stored = await identity.findUser({ email: EMAIL });
    assert.equal(stored.status, "invited", "verifying a code alone does not activate");

    const user = await identity.activateSignIn({
      userId: stored.id,
      subject: SUBJECT,
      name: "Code User",
    });
    assert.equal(user.status, "active");
    assert.equal(user.google_subject, SUBJECT);
    assert.equal(user.sign_in_count, 1);
    assert.equal(user.end_user, identity.endUserIdForSubject(SUBJECT));
  });

  await t.test("an expired challenge is rejected", async () => {
    const user = await identity.findUser({ email: EMAIL });
    const expiring = await otp.createChallenge({
      user,
      subject: SUBJECT,
      email: EMAIL,
    });
    await pool.query(
      `UPDATE ai_registry.login_challenges SET expires_at = NOW() - INTERVAL '1 second' WHERE id = (
         SELECT id FROM ai_registry.login_challenges ORDER BY created_at DESC LIMIT 1)`,
    );

    await assert.rejects(
      () => otp.verifyChallenge({ token: expiring.token, code: expiring.code }),
      (error) => error.code === "otp_expired",
    );
    assert.equal((await otp.describeChallenge(expiring.token)).pending, false);
  });

  await t.test("resend is rate-limited, then replaces the code and cancels the old one", async () => {
    const user = await identity.findUser({ email: EMAIL });
    const first = await otp.createChallenge({
      user,
      subject: SUBJECT,
      email: EMAIL,
    });

    await assert.rejects(
      () => otp.resendChallenge({ token: first.token }),
      (error) => error.code === "otp_resend_too_soon" && error.details.retryAfterSeconds > 0,
    );

    // Pretend the cooldown elapsed.
    await pool.query(
      `UPDATE ai_registry.login_challenges
          SET last_sent_at = NOW() - INTERVAL '2 minutes'
        WHERE token_hash = $1`,
      [otp.hashForStorage(first.token)],
    );

    const second = await otp.resendChallenge({ token: first.token });
    assert.match(second.code, /^\d{6}$/);
    assert.equal(second.email, EMAIL);

    // The superseded code must not work any more.
    if (second.code !== first.code) {
      await assert.rejects(
        () => otp.verifyChallenge({ token: first.token, code: first.code }),
        (error) => error.code === "otp_incorrect",
      );
    }
    const consumed = await otp.verifyChallenge({ token: first.token, code: second.code });
    assert.ok(consumed.consumed_at);
  });

  await t.test("a suspension after the code is issued blocks activation", async () => {
    const suspended = await invite("suspended@example.com", "dev");
    const user = await identity.findUser({ email: suspended.email });
    const pending = await otp.createChallenge({
      user,
      subject: "google-sub-suspended",
      email: user.email,
    });

    await users.updateStatus(user.end_user, "suspended", { email: "admin@example.com", end_user: "u_admin" }, {});

    // The suspension is checked again when the code is submitted, so the code
    // is refused outright rather than merely failing at activation.
    await assert.rejects(
      () => otp.verifyChallenge({ token: pending.token, code: pending.code }),
      (error) => error.code === "account_suspended",
    );

    const activated = await identity.activateSignIn({
      userId: user.id,
      subject: "google-sub-suspended",
    });
    assert.equal(activated, null);
  });

  await t.test("an invite bound to another Google account stays protected", async () => {
    const user = await identity.findUser({ email: EMAIL });
    const activated = await identity.activateSignIn({
      userId: user.id,
      subject: "google-sub-someone-else",
    });
    assert.equal(activated, null, "a different subject cannot take over the invite");
  });

  await t.test("a token from another browser is unknown", async () => {
    await assert.rejects(
      () => otp.verifyChallenge({ token: "not-a-real-token", code: "123456" }),
      (error) => error.code === "otp_missing",
    );
    assert.equal((await otp.describeChallenge("")).pending, false);
  });

  await t.test("cancelling makes the challenge unusable", async () => {
    const user = await identity.findUser({ email: EMAIL });
    const pending = await otp.createChallenge({
      user,
      subject: SUBJECT,
      email: EMAIL,
    });
    await otp.cancelChallenge(pending.token);

    await assert.rejects(
      () => otp.verifyChallenge({ token: pending.token, code: pending.code }),
      (error) => error.code === "otp_used" || error.code === "otp_missing",
    );
  });

  await t.test("expired challenges are purged, the newest one survives", async () => {
    const user = await identity.findUser({ email: EMAIL });
    const live = await otp.createChallenge({
      user,
      subject: SUBJECT,
      email: EMAIL,
    });

    await pool.query(
      `UPDATE ai_registry.login_challenges
          SET expires_at = NOW() - INTERVAL '2 days'
        WHERE token_hash <> $1`,
      [otp.hashForStorage(live.token)],
    );

    const removed = await otp.purgeExpiredChallenges();
    assert.ok(removed >= 1);

    const still = await otp.describeChallenge(live.token);
    assert.equal(still.pending, true);
  });
});
