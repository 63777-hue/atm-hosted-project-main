"use strict";
const Ledger = require("../domain/ledger.js");
const Auth = require("./auth.cjs");

const AUTH_BODY_LIMIT = 1024;
const DEFAULT_LEDGER_BODY_LIMIT = 5 * 1024 * 1024;
const MUTATION_RETRY_LIMIT = 8;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()"
};

function logError(scope, err) {
  if (process.env.ATM_SILENT_LOGS === "1") return;
  const code = (err && err.code) || "INTERNAL_ERROR";
  const message = (err && err.message) || "Unknown error";
  console.error(JSON.stringify({
    level: "error",
    scope,
    code,
    message,
    at: new Date().toISOString()
  }));
}

function clientIdentity(req, trustVercelHeaders = false) {
  const headers = (req && req.headers) || {};
  if (trustVercelHeaders) {
    const vercelIp = headers["x-vercel-forwarded-for"] || headers["x-real-ip"];
    if (vercelIp) return String(vercelIp).split(",")[0].trim() || "unknown";
  }
  const socketIp = req && req.socket && req.socket.remoteAddress;
  if (socketIp) return String(socketIp).trim();
  if (trustVercelHeaders && headers["x-forwarded-for"])
    return String(headers["x-forwarded-for"]).split(",")[0].trim() || "unknown";
  return "unknown";
}

function hasJsonContentType(req) {
  const ct = String((req && req.headers && req.headers["content-type"]) || "").toLowerCase();
  if (!ct) return req && req.body && typeof req.body === "object";
  return ct.includes("application/json");
}

function parseJsonPayload(raw, maxBytes) {
  if (raw === undefined || raw === null) throw new Error("Empty body.");
  if (typeof raw === "string") {
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      const err = new Error("Payload too large.");
      err.code = "PAYLOAD_TOO_LARGE";
      throw err;
    }
    return JSON.parse(raw);
  }
  if (typeof raw === "object") {
    const serialized = JSON.stringify(raw);
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
      const err = new Error("Payload too large.");
      err.code = "PAYLOAD_TOO_LARGE";
      throw err;
    }
    return raw;
  }
  throw new Error("Invalid body.");
}

function applySecurityHeaders(responder, includeHsts = false) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) responder.setHeader(key, value);
  if (includeHsts) responder.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
}

async function checkAuthenticated(req, store) {
  let credentials;
  try { credentials = Auth.configuration(); }
  catch (_) { return { ok: false, reason: "unconfigured" }; }
  const token = Auth.sessionFromRequest(req);
  const parsed = Auth.parseSession(token, credentials.secret);
  if (!parsed) return { ok: false, reason: "unauthorized" };
  if (parsed.jti && store && typeof store.isSessionRevoked === "function") {
    try {
      if (await store.isSessionRevoked(parsed.jti)) return { ok: false, reason: "revoked" };
    } catch (err) {
      logError("auth.revocationCheck", err);
      return { ok: false, reason: "unavailable" };
    }
  }
  return { ok: true, session: parsed, credentials };
}

function applyMutation(state, command) {
  if (!command || typeof command !== "object") throw new Error("Invalid command.");
  const at = typeof command.at === "string" ? command.at : new Date().toISOString();
  switch (command.action) {
    case "createAccount":
      return Ledger.createAccount(state, command.name, command.opening, command.id, at);
    case "renameAccount":
      return Ledger.renameAccount(state, command.accountId, command.name);
    case "deleteAccount":
      return Ledger.deleteAccount(state, command.accountId);
    case "selectAccount":
      return Ledger.selectAccount(state, command.accountId);
    case "postEntry":
      return Ledger.post(state, command.accountId, command.transaction, command.id, at);
    case "preferences":
      return Ledger.preferences(state, command.preferences || {});
    default:
      throw new Error("Unsupported mutation action.");
  }
}

async function handleAuth(req, responder, store, options = {}) {
  const secure = Auth.isSecureRequest(req);
  applySecurityHeaders(responder, secure);
  responder.setHeader("Cache-Control", "no-store");

  if (req.method === "GET") {
    const status = await checkAuthenticated(req, store);
    if (status.reason === "unavailable")
      return responder.json(503, { error: "Authentication service is unavailable." });
    return responder.json(200, { authenticated: status.ok });
  }

  if (req.method === "DELETE") {
    try {
      const credentials = Auth.configuration();
      const parsed = Auth.parseSession(Auth.sessionFromRequest(req), credentials.secret);
      if (parsed && parsed.jti && store && typeof store.revokeSession === "function") {
        const remaining = Math.max(1, Math.ceil((parsed.expiresAt - Date.now()) / 1000));
        await store.revokeSession(parsed.jti, remaining);
      }
    } catch (err) {
      if (err && err.code !== "AUTH_NOT_CONFIGURED") logError("auth.logout", err);
    }
    responder.setHeader("Set-Cookie", Auth.clearSessionCookie(secure));
    return responder.empty(204);
  }

  if (req.method !== "POST") {
    responder.setHeader("Allow", "GET, POST, DELETE");
    return responder.json(405, { error: "Method not allowed." });
  }

  let credentials;
  try {
    credentials = Auth.configuration();
  } catch (err) {
    logError("auth.config", err);
    return responder.json(503, { error: "Authentication is not configured." });
  }

  if (!hasJsonContentType(req))
    return responder.json(415, { error: "Content-Type must be application/json." });

  const identity = clientIdentity(req, Boolean(options.trustProxy));
  try {
    if (!await store.allowAttempt(identity)) {
      responder.setHeader("Retry-After", "900");
      return responder.json(429, { error: "Too many attempts. Try again later." });
    }
  } catch (err) {
    logError("auth.rateLimit", err);
    return responder.json(503, { error: "Authentication service is unavailable." });
  }

  let body;
  try {
    const raw = typeof options.readBody === "function" ? await options.readBody(AUTH_BODY_LIMIT) : req.body;
    body = parseJsonPayload(raw, AUTH_BODY_LIMIT);
    if (!body || typeof body !== "object") throw new Error("Invalid request.");
  } catch (err) {
    if (err && err.code === "PAYLOAD_TOO_LARGE")
      return responder.json(413, { error: "Request is too large." });
    return responder.json(400, { error: "Invalid request." });
  }

  try {
    if (!Auth.verifyPin(body.pin, credentials.pin))
      return responder.json(401, { error: "Incorrect PIN." });
    await store.clearAttempts(identity);
    responder.setHeader("Set-Cookie", Auth.sessionCookie(Auth.createSession(credentials.secret), secure));
    return responder.json(200, { authenticated: true });
  } catch (err) {
    logError("auth.login", err);
    return responder.json(503, { error: "Authentication service is unavailable." });
  }
}

async function handleLedger(req, responder, store, options = {}) {
  const secure = Auth.isSecureRequest(req);
  applySecurityHeaders(responder, secure);
  responder.setHeader("Cache-Control", "no-store");

  if (!["GET", "PUT", "POST"].includes(req.method)) {
    responder.setHeader("Allow", "GET, POST, PUT");
    return responder.json(405, { error: "Method not allowed." });
  }

  const authStatus = await checkAuthenticated(req, store);
  if (authStatus.reason === "unavailable")
    return responder.json(503, { error: "Authentication service is unavailable." });
  if (!authStatus.ok)
    return responder.json(401, { error: "Authentication required." });

  const maxBytes = typeof store.maxLedgerBytes === "function" ? store.maxLedgerBytes() : DEFAULT_LEDGER_BODY_LIMIT;
  const envelopeLimit = Math.min(DEFAULT_LEDGER_BODY_LIMIT, maxBytes + 65536);

  if (req.method === "GET") {
    const query = options.query || (req.query || {});
    if (query.raw === "1" && typeof store.loadRawLedger === "function") {
      try {
        const raw = await store.loadRawLedger();
        return responder.json(200, { raw });
      } catch (err) {
        logError("ledger.loadRaw", err);
        return responder.json(503, { error: "Ledger storage is unavailable." });
      }
    }
    try {
      return responder.json(200, await store.loadLedger());
    } catch (err) {
      logError("ledger.load", err);
      if (err && err.code === "STORAGE_CORRUPT")
        return responder.json(422, { error: "Stored ledger is corrupted.", code: "STORAGE_CORRUPT" });
      return responder.json(503, { error: "Ledger storage is unavailable." });
    }
  }

  if (!hasJsonContentType(req))
    return responder.json(415, { error: "Content-Type must be application/json." });

  let body;
  try {
    const raw = typeof options.readBody === "function" ? await options.readBody(envelopeLimit) : req.body;
    body = parseJsonPayload(raw, envelopeLimit);
    if (!body || typeof body !== "object") throw new Error("Invalid payload.");
  } catch (err) {
    if (err && err.code === "PAYLOAD_TOO_LARGE")
      return responder.json(413, { error: "Ledger exceeds maximum storage size." });
    return responder.json(400, { error: "Invalid ledger." });
  }

  if (req.method === "POST") {
    if (typeof store.mutateLedger === "function") {
      try {
        const result = await store.mutateLedger(ledger => applyMutation(ledger, body));
        return responder.json(200, result);
      } catch (err) {
        if (err && err.code && err.code.startsWith("ERR_"))
          return responder.json(400, { error: err.message || "Invalid mutation.", code: err.code });
        logError("ledger.mutateDirect", err);
        if (err && err.code === "STORAGE_TOO_LARGE")
          return responder.json(413, { error: "Ledger exceeds maximum storage size." });
        if (err && err.code === "STORAGE_CORRUPT")
          return responder.json(422, { error: "Stored ledger is corrupted.", code: "STORAGE_CORRUPT" });
        return responder.json(400, { error: (err && err.message) || "Invalid mutation.", code: "ERR_VALIDATION" });
      }
    }
    for (let attempt = 0; attempt < MUTATION_RETRY_LIMIT; attempt++) {
      let current;
      try {
        current = await store.loadLedger();
      } catch (err) {
        logError("ledger.mutateLoad", err);
        if (err && err.code === "STORAGE_CORRUPT")
          return responder.json(422, { error: "Stored ledger is corrupted.", code: "STORAGE_CORRUPT" });
        return responder.json(503, { error: "Ledger storage is unavailable." });
      }
      let nextLedger;
      try {
        nextLedger = applyMutation(current.ledger, body);
      } catch (err) {
        return responder.json(400, { error: err.message || "Invalid mutation.", code: err.code || "ERR_VALIDATION" });
      }
      try {
        const revision = await store.saveLedger(current.revision, nextLedger);
        if (revision !== null)
          return responder.json(200, { revision, ledger: nextLedger });
      } catch (err) {
        logError("ledger.mutateSave", err);
        if (err && err.code === "STORAGE_TOO_LARGE")
          return responder.json(413, { error: "Ledger exceeds maximum storage size." });
        if (err && err.code === "STORAGE_CORRUPT")
          return responder.json(422, { error: "Stored ledger is corrupted.", code: "STORAGE_CORRUPT" });
        return responder.json(503, { error: "Ledger storage is unavailable." });
      }
    }
    return responder.json(409, { error: "Ledger changed." });
  }

  // PUT /api/ledger (full snapshot save or backup restore)
  const force = Boolean(body.force);
  const backup = Boolean(body.backup) || force;
  let validatedLedger;
  try {
    if (!force && (!Number.isSafeInteger(body.revision) || body.revision < 0))
      throw new Error("Invalid revision.");
    validatedLedger = Ledger.validate(body.ledger);
  } catch (err) {
    return responder.json(400, { error: "Invalid ledger.", code: (err && err.code) || "ERR_LEDGER_FORMAT" });
  }

  try {
    const revision = await store.saveLedger(force ? (Number.isSafeInteger(body.revision) ? body.revision : 0) : body.revision, validatedLedger, { force, backup });
    return revision === null
      ? responder.json(409, { error: "Ledger changed." })
      : responder.json(200, { revision, ledger: validatedLedger });
  } catch (err) {
    logError("ledger.putSave", err);
    if (err && err.code === "STORAGE_TOO_LARGE")
      return responder.json(413, { error: "Ledger exceeds maximum storage size." });
    if (err && err.code === "STORAGE_CORRUPT")
      return responder.json(422, { error: "Stored ledger is corrupted.", code: "STORAGE_CORRUPT" });
    return responder.json(503, { error: "Ledger storage is unavailable." });
  }
}

async function handleHealth(req, responder, store) {
  const secure = Auth.isSecureRequest(req);
  applySecurityHeaders(responder, secure);
  responder.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    responder.setHeader("Allow", "GET");
    return responder.json(405, { error: "Method not allowed." });
  }

  let authConfigured = false;
  try { Auth.configuration(); authConfigured = true; } catch (_) { authConfigured = false; }

  const storageConfigured = store && typeof store.isConfigured === "function" ? store.isConfigured() : true;
  let storageReachable = false;
  if (storageConfigured && store && typeof store.ping === "function") {
    try { storageReachable = Boolean(await store.ping()); }
    catch (err) { logError("health.ping", err); storageReachable = false; }
  }

  const healthy = authConfigured && storageConfigured && storageReachable;
  return responder.json(healthy ? 200 : 503, {
    status: healthy ? "ok" : "degraded",
    authConfigured,
    storageConfigured,
    storageReachable
  });
}

function vercelResponder(res) {
  return {
    setHeader(name, value) { res.setHeader(name, value); },
    json(status, body) { return res.status(status).json(body); },
    empty(status) { return res.status(status).end(); }
  };
}

module.exports = {
  AUTH_BODY_LIMIT,
  DEFAULT_LEDGER_BODY_LIMIT,
  SECURITY_HEADERS,
  applySecurityHeaders,
  handleAuth,
  handleLedger,
  handleHealth,
  vercelResponder,
  logError
};
