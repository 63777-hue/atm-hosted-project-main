"use strict";
const crypto = require("node:crypto");
const Ledger = require("../domain/ledger.js");

const LEDGER_KEY = "atm-terminal:ledger:v1";
const BACKUP_KEY = "atm-terminal:ledger:v1:backup";
const GLOBAL_ATTEMPT_KEY = "atm-terminal:auth-attempts:global";
const REVOKED_PREFIX = "atm-terminal:revoked:";
const DEFAULT_MAX_BYTES = 900 * 1024;
const REQUEST_TIMEOUT_MS = 5000;

const STORE_SCRIPT = [
  "local current = redis.call('GET', KEYS[1])",
  "local force = tonumber(ARGV[3]) == 1",
  "if not force then",
  "  local revision = 0",
  "  if current then",
  "    local ok, parsed = pcall(cjson.decode, current)",
  "    if not ok or type(parsed) ~= 'table' or type(parsed.revision) ~= 'number' then",
  "      return redis.error_reply('CORRUPT_STORED_LEDGER')",
  "    end",
  "    revision = parsed.revision",
  "  end",
  "  if revision ~= tonumber(ARGV[1]) then return 0 end",
  "end",
  "if tonumber(ARGV[4]) == 1 and current then",
  "  redis.call('SET', KEYS[2], current)",
  "end",
  "redis.call('SET', KEYS[1], ARGV[2])",
  "return 1"
].join("\n");

const RATE_LIMIT_SCRIPT = [
  "local ipCount = redis.call('INCR', KEYS[1])",
  "local ipTtl = redis.call('TTL', KEYS[1])",
  "if ipCount == 1 or ipTtl < 0 then",
  "  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))",
  "end",
  "local globalCount = redis.call('INCR', KEYS[2])",
  "local globalTtl = redis.call('TTL', KEYS[2])",
  "if globalCount == 1 or globalTtl < 0 then",
  "  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[1]))",
  "end",
  "if ipCount > tonumber(ARGV[2]) or globalCount > tonumber(ARGV[3]) then",
  "  return 0",
  "end",
  "return 1"
].join("\n");

function maxLedgerBytes() {
  const configured = Number(process.env.MAX_LEDGER_BYTES);
  if (Number.isSafeInteger(configured) && configured >= 16384 && configured <= 5 * 1024 * 1024)
    return configured;
  return DEFAULT_MAX_BYTES;
}

function storageError(message, code, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function connection() {
  const endpoint = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!endpoint || !token)
    throw storageError("Ledger storage is not configured.", "STORAGE_NOT_CONFIGURED");
  let url;
  try { url = new URL(endpoint); }
  catch (cause) { throw storageError("Ledger storage URL is invalid.", "STORAGE_NOT_CONFIGURED", cause); }
  if (url.protocol !== "https:")
    throw storageError("Ledger storage URL must use HTTPS.", "STORAGE_NOT_CONFIGURED");
  return { url: url.toString().replace(/\/$/, ""), token };
}

function isConfigured() {
  try { connection(); return true; }
  catch (_) { return false; }
}

async function command(...args) {
  const { url, token } = connection();
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (cause) {
    const timedOut = cause && (cause.name === "TimeoutError" || cause.name === "AbortError");
    throw storageError(
      timedOut ? "Ledger storage request timed out." : "Ledger storage network request failed.",
      timedOut ? "STORAGE_TIMEOUT" : "STORAGE_UNAVAILABLE",
      cause
    );
  }
  let result;
  try { result = await response.json(); }
  catch (cause) { throw storageError("Invalid response from ledger storage.", "STORAGE_UNAVAILABLE", cause); }
  if (!response.ok || (result && result.error)) {
    const errText = String((result && result.error) || ("HTTP " + response.status));
    if (errText.includes("CORRUPT_STORED_LEDGER"))
      throw storageError("Stored ledger is invalid.", "STORAGE_CORRUPT");
    throw storageError("Ledger storage command failed (" + response.status + ").", "STORAGE_UNAVAILABLE");
  }
  return result.result;
}

async function loadLedger() {
  const stored = await command("GET", LEDGER_KEY);
  if (stored === null) return { revision: 0, ledger: Ledger.empty() };
  let record;
  try {
    record = JSON.parse(stored);
    if (!record || !Number.isSafeInteger(record.revision) || record.revision < 0)
      throw new Error("Invalid revision.");
    return { revision: record.revision, ledger: Ledger.validate(record.ledger) };
  } catch (cause) {
    const err = storageError("Stored ledger is invalid.", "STORAGE_CORRUPT", cause);
    err.raw = typeof stored === "string" ? stored : "";
    throw err;
  }
}

async function loadRawLedger() {
  const stored = await command("GET", LEDGER_KEY);
  return typeof stored === "string" ? stored : null;
}

async function saveLedger(revision, ledger, options = {}) {
  const validated = Ledger.validate(ledger);
  const force = Boolean(options && options.force);
  const backup = Boolean(options && options.backup) || force;
  const nextRevision = force ? Math.max(1, (Number.isSafeInteger(revision) && revision >= 0 ? revision : 0) + 1) : revision + 1;
  const next = { revision: nextRevision, ledger: validated };
  const serialized = JSON.stringify(next);
  if (Buffer.byteLength(serialized, "utf8") > maxLedgerBytes())
    throw storageError("Ledger exceeds maximum storage size.", "STORAGE_TOO_LARGE");
  const result = await command(
    "EVAL",
    STORE_SCRIPT,
    "2",
    LEDGER_KEY,
    BACKUP_KEY,
    String(revision ?? 0),
    serialized,
    force ? "1" : "0",
    backup ? "1" : "0"
  );
  return Number(result) === 1 ? next.revision : null;
}

function attemptKey(identity) {
  const digest = crypto.createHash("sha256").update(String(identity || "unknown")).digest("hex");
  return "atm-terminal:auth-attempts:" + digest;
}

async function allowAttempt(identity) {
  const key = attemptKey(identity);
  const allowed = await command("EVAL", RATE_LIMIT_SCRIPT, "2", key, GLOBAL_ATTEMPT_KEY, "900", "10", "50");
  return Number(allowed) === 1;
}

async function clearAttempts(identity) {
  await command("DEL", attemptKey(identity));
}

async function revokeSession(jti, ttlSeconds = 1800) {
  if (!jti) return;
  const ttl = Math.max(1, Math.ceil(ttlSeconds));
  await command("SET", REVOKED_PREFIX + jti, "1", "EX", String(ttl));
}

async function isSessionRevoked(jti) {
  if (!jti) return false;
  const value = await command("GET", REVOKED_PREFIX + jti);
  return value !== null && value !== undefined;
}

async function ping() {
  const pong = await command("PING");
  return pong === "PONG" || pong === "OK" || Boolean(pong);
}

module.exports = {
  LEDGER_KEY,
  BACKUP_KEY,
  maxLedgerBytes,
  isConfigured,
  loadLedger,
  loadRawLedger,
  saveLedger,
  allowAttempt,
  clearAttempts,
  revokeSession,
  isSessionRevoked,
  ping
};
