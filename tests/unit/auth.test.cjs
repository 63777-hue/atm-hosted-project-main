const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Auth = require("../../src/server/auth.cjs");

const pin = String(crypto.randomInt(100000, 1000000));
const secret = crypto.randomBytes(32).toString("base64url");

test("PIN verification accepts only the configured 6-12 digit value", () => {
  assert.equal(Auth.verifyPin(pin, pin), true);
  assert.equal(Auth.verifyPin("invalid", pin), false);
  assert.equal(Auth.verifyPin(pin.slice(1), pin), false);
  assert.equal(Auth.verifyPin("12345", "12345"), false);
});

test("signed sessions embed jti, expire after 30m, and reject tampering", () => {
  const now = Date.now();
  const session = Auth.createSession(secret, now);
  const parsed = Auth.parseSession(session, secret, now + 1000);
  assert.ok(parsed);
  assert.ok(parsed.jti && parsed.jti.length >= 16);
  assert.equal(Auth.validSession(session, secret, now + 1000), true);
  assert.equal(Auth.validSession(session, secret, now + 30 * 60 * 1000), false);
  assert.equal(Auth.validSession(session + "x", secret, now), false);
  assert.equal(Auth.validSession(session, crypto.randomBytes(32).toString("base64url"), now), false);
});

test("isSecureRequest detects HTTPS proxies, Vercel runtime, and plain local HTTP", () => {
  const prevVercel = process.env.VERCEL;
  const prevOverride = process.env.COOKIE_SECURE;
  delete process.env.VERCEL;
  delete process.env.COOKIE_SECURE;
  try {
    assert.equal(Auth.isSecureRequest({ headers: { "x-forwarded-proto": "https" } }), true);
    assert.equal(Auth.isSecureRequest({ headers: { "x-forwarded-proto": "http" } }), false);
    assert.equal(Auth.isSecureRequest({ headers: {}, socket: { encrypted: false } }), false);
    process.env.VERCEL = "1";
    assert.equal(Auth.isSecureRequest({ headers: {} }), true);
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = prevVercel;
    if (prevOverride === undefined) delete process.env.COOKIE_SECURE; else process.env.COOKIE_SECURE = prevOverride;
  }
});
