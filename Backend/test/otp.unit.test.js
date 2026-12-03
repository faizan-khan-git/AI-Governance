/**
 * Unit tests for the emailed sign-in code: generation, storage hashing,
 * constant-time comparison and address masking.
 *
 * Run: node --test test/otp.unit.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";

// Config is assembled at import time; keep this deterministic and database-free.
Object.assign(process.env, {
  NODE_ENV: "test",
  LITELLM_BASE_URL: "http://gateway.invalid:4000",
  AUTH_JWT_SECRET: "unit-test-secret-unit-test-secret-0123456789",
  AUTH_OTP_SECRET: "unit-test-otp-secret-unit-test-otp-0123456789",
  LITELLM_DEV_TOKEN: "sk-dev-test",
  MAIL_TRANSPORT: "console",
});
delete process.env.AUTH_END_USER_KEY;

const { generateCode, hashForStorage, maskEmail, safeEqualHex } = await import(
  "../src/services/otp.service.js"
);

test("generated codes are always six decimal digits", () => {
  for (let i = 0; i < 500; i += 1) {
    const code = generateCode();
    assert.match(code, /^\d{6}$/, `unexpected code ${code}`);
  }
});

test("codes cover the whole range instead of a truncation bias", () => {
  const seen = new Set();
  for (let i = 0; i < 400; i += 1) seen.add(generateCode()[0]);
  // With 400 draws over 10 leading digits, every digit appearing is near-certain.
  assert.equal(seen.size, 10);
});

test("the stored hash is keyed and never contains the code", () => {
  const code = "123456";
  const hash = hashForStorage(code);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, code);
  // Deterministic for the same secret...
  assert.equal(hash, hashForStorage(code));
  // ...but different for a different value.
  assert.notEqual(hash, hashForStorage("123457"));
});

test("comparison accepts only the identical digest", () => {
  const a = hashForStorage("654321");
  assert.equal(safeEqualHex(a, hashForStorage("654321")), true);
  assert.equal(safeEqualHex(a, hashForStorage("654322")), false);
  assert.equal(safeEqualHex(a, ""), false);
  assert.equal(safeEqualHex("", a), false);
  assert.equal(safeEqualHex("zz", a), false);
});

test("email masking keeps the address recognisable but not readable", () => {
  assert.equal(maskEmail("faizan@gmail.com"), "fa••••@gmail.com");
  assert.equal(maskEmail("ab@example.org"), "a•••@example.org");
  assert.equal(maskEmail("a@example.org"), "a•••@example.org");
  assert.equal(maskEmail("someone@example.org"), "so•••••@example.org");
  // Nothing sensible to mask: never echoes the raw address.
  assert.equal(maskEmail("not-an-email"), "your registered email address");
  assert.equal(maskEmail(""), "your registered email address");
});

test("a masked address never contains the original local part", () => {
  const masked = maskEmail("faizan.khan@example.com");
  assert.ok(!masked.includes("faizan.khan"), masked);
  assert.ok(masked.endsWith("@example.com"), masked);
});
