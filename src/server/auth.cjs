"use strict";
const crypto = require("node:crypto");

const COOKIE = "atm_session";
const SESSION_TTL_SECONDS = 30 * 60;

function configuration() {
  const pin = process.env.ATM_PIN;
  const secret = process.env.ATM_SESSION_SECRET;
  if (!/^\d{6,12}$/.test(pin || "") || Buffer.byteLength(secret || "") < 32) {
    const err = new Error("Authentication is not configured.");
    err.code = "AUTH_NOT_CONFIGURED";
    throw err;
  }
  return { pin, secret };
}

function verifyPin(candidate, expected) {
  const candidateHash = crypto.createHash("sha256").update(String(candidate || "")).digest();
  const expectedHash = crypto.createHash("sha256").update(String(expected || "")).digest();
  return /^\d{6,12}$/.test(String(candidate || "")) && crypto.timingSafeEqual(candidateHash, expectedHash);
}

function createSession(secret, now = Date.now(), jti = crypto.randomBytes(16).toString("base64url")) {
  const payload = Buffer.from(JSON.stringify({
    jti,
    expiresAt: now + SESSION_TTL_SECONDS * 1000
  })).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return payload + "." + signature;
}

function parseSession(token, secret, now = Date.now()) {
  if (typeof token !== "string" || !secret) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac("sha256", secret).update(payload).digest();
  let actual;
  try { actual = Buffer.from(signature, "base64url"); } catch (_) { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!Number.isSafeInteger(data.expiresAt) || data.expiresAt <= now) return null;
    if (data.jti !== undefined && (typeof data.jti !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(data.jti)))
      return null;
    return { jti: data.jti || null, expiresAt: data.expiresAt };
  } catch (_) {
    return null;
  }
}

function validSession(token, secret, now = Date.now()) {
  return parseSession(token, secret, now) !== null;
}

function sessionFromRequest(req) {
  const cookies = String((req && req.headers && req.headers.cookie) || "").split(";");
  const pair = cookies.map(value => value.trim()).find(value => value.startsWith(COOKIE + "="));
  return pair ? pair.slice(COOKIE.length + 1) : "";
}

function isAuthenticated(req, secret = process.env.ATM_SESSION_SECRET) {
  return Boolean(secret && validSession(sessionFromRequest(req), secret));
}

function isSecureRequest(req) {
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  if (process.env.VERCEL === "1") return true;
  if (req && req.headers) {
    const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (proto === "https") return true;
    if (proto === "http") return false;
  }
  if (req && req.socket && req.socket.encrypted) return true;
  if (req) return false;
  return process.env.NODE_ENV === "production";
}

function sessionCookie(token, secure) {
  const useSecure = typeof secure === "boolean" ? secure : process.env.NODE_ENV === "production";
  return COOKIE + "=" + token + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + SESSION_TTL_SECONDS + (useSecure ? "; Secure" : "");
}

function clearSessionCookie(secure) {
  const useSecure = typeof secure === "boolean" ? secure : process.env.NODE_ENV === "production";
  return COOKIE + "=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" + (useSecure ? "; Secure" : "");
}

module.exports = {
  COOKIE,
  SESSION_TTL_SECONDS,
  configuration,
  verifyPin,
  createSession,
  parseSession,
  validSession,
  sessionFromRequest,
  isAuthenticated,
  isSecureRequest,
  sessionCookie,
  clearSessionCookie
};
