/* Single-instance host for the terminal and its shared ledger. */
"use strict";
const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const Ledger = require("../domain/ledger.js");
const Auth = require("./auth.cjs");
const Backend = require("./backend.cjs");

const CLIENT_DIR = path.resolve(__dirname, "../client");
const DOMAIN_DIR = path.resolve(__dirname, "../domain");
const MAX_ATTEMPT_RECORDS = 10000;
const GLOBAL_WINDOW_LIMIT = 50;

const assets = new Map([
  ["/", [path.join(CLIENT_DIR, "index.html"), "text/html; charset=utf-8"]],
  ["/index.html", [path.join(CLIENT_DIR, "index.html"), "text/html; charset=utf-8"]],
  ["/styles.css", [path.join(CLIENT_DIR, "styles.css"), "text/css; charset=utf-8"]],
  ["/ledger.js", [path.join(DOMAIN_DIR, "ledger.js"), "text/javascript; charset=utf-8"]],
  ["/i18n.js", [path.join(CLIENT_DIR, "i18n.js"), "text/javascript; charset=utf-8"]],
  ["/app.js", [path.join(CLIENT_DIR, "app.js"), "text/javascript; charset=utf-8"]]
]);

const STATIC_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function atomicWriteFile(file, content, previousRaw = null, keepBackup = false) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (keepBackup && previousRaw !== null) {
    await fs.writeFile(file + ".bak", previousRaw, "utf8").catch(() => {});
  }
  const tmp = file + ".tmp";
  const handle = await fs.open(tmp, "w");
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (let i = 0; i < 4; i++) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (err) {
      const retryable = err && ["EPERM", "EACCES", "EBUSY"].includes(err.code);
      if (!retryable || i === 3) throw err;
      await sleep(25 * (i + 1));
    }
  }
}

async function readStreamBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error("Request is too large.");
      err.code = "PAYLOAD_TOO_LARGE";
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function httpResponder(res) {
  const headers = { "Cache-Control": "no-store" };
  return {
    setHeader(name, value) { headers[name] = value; },
    json(status, body) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    },
    empty(status) {
      res.writeHead(status, headers);
      res.end();
    }
  };
}

function replyAsset(req, res, status, body, type = "application/json; charset=utf-8") {
  const headers = {
    ...Backend.SECURITY_HEADERS,
    "Content-Security-Policy": STATIC_CSP,
    "Content-Type": type,
    "Cache-Control": "no-store"
  };
  if (Auth.isSecureRequest(req))
    headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload";
  res.writeHead(status, headers);
  res.end(type.startsWith("application/json") ? JSON.stringify(body) : body);
}

async function createTerminalServer(dataFile) {
  if (!dataFile) throw new Error("Set DATA_FILE to a persistent storage path.");
  const file = path.resolve(dataFile);
  let current = { revision: 0, ledger: Ledger.empty() };
  let corruptRaw = null;

  try {
    const raw = await fs.readFile(file, "utf8");
    try {
      const saved = JSON.parse(raw);
      if (!saved || !Number.isSafeInteger(saved.revision) || saved.revision < 0)
        throw new Error("Invalid ledger revision.");
      current = { revision: saved.revision, ledger: Ledger.validate(saved.ledger) };
    } catch (parseErr) {
      corruptRaw = raw;
      Backend.logError("server.startupCorruptLedger", parseErr);
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  const attempts = new Map();
  const revokedSessions = new Map();
  let globalAttempts = { count: 0, expiresAt: 0 };
  let writes = Promise.resolve();

  function pruneMaps(now) {
    for (const [key, entry] of attempts) {
      if (entry.expiresAt <= now) attempts.delete(key);
    }
    while (attempts.size >= MAX_ATTEMPT_RECORDS) {
      const oldestKey = attempts.keys().next().value;
      if (oldestKey === undefined) break;
      attempts.delete(oldestKey);
    }
    for (const [jti, expiresAt] of revokedSessions) {
      if (expiresAt <= now) revokedSessions.delete(jti);
    }
  }

  const store = {
    maxLedgerBytes() {
      const configured = Number(process.env.MAX_LEDGER_BYTES);
      if (Number.isSafeInteger(configured) && configured >= 16384 && configured <= 5 * 1024 * 1024)
        return configured;
      return 5 * 1024 * 1024;
    },
    isConfigured() { return Boolean(file); },
    async ping() {
      await fs.mkdir(path.dirname(file), { recursive: true });
      return true;
    },
    async allowAttempt(identity) {
      const now = Date.now();
      pruneMaps(now);
      if (globalAttempts.expiresAt <= now) globalAttempts = { count: 0, expiresAt: now + 900000 };
      globalAttempts.count++;
      const recent = attempts.get(identity) || { count: 0, expiresAt: now + 900000 };
      if (recent.expiresAt <= now) {
        recent.count = 0;
        recent.expiresAt = now + 900000;
      }
      recent.count++;
      attempts.set(identity, recent);
      return recent.count <= 10 && globalAttempts.count <= GLOBAL_WINDOW_LIMIT;
    },
    async clearAttempts(identity) {
      attempts.delete(identity);
    },
    async revokeSession(jti, ttlSeconds = 1800) {
      if (!jti) return;
      pruneMaps(Date.now());
      revokedSessions.set(jti, Date.now() + ttlSeconds * 1000);
    },
    async isSessionRevoked(jti) {
      if (!jti) return false;
      const exp = revokedSessions.get(jti);
      if (!exp) return false;
      if (exp <= Date.now()) {
        revokedSessions.delete(jti);
        return false;
      }
      return true;
    },
    async loadLedger() {
      if (corruptRaw !== null) {
        const err = new Error("Stored ledger is invalid.");
        err.code = "STORAGE_CORRUPT";
        throw err;
      }
      return current;
    },
    async loadRawLedger() {
      if (corruptRaw !== null) return corruptRaw;
      return JSON.stringify(current, null, 2);
    },
    async mutateLedger(transform) {
      const maxBytes = store.maxLedgerBytes();
      const update = writes.then(async () => {
        if (corruptRaw !== null) {
          const err = new Error("Stored ledger is invalid.");
          err.code = "STORAGE_CORRUPT";
          throw err;
        }
        const nextLedger = Ledger.validate(transform(current.ledger));
        const next = { revision: current.revision + 1, ledger: nextLedger };
        const serialized = JSON.stringify(next);
        if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
          const err = new Error("Ledger exceeds maximum storage size.");
          err.code = "STORAGE_TOO_LARGE";
          throw err;
        }
        await atomicWriteFile(file, serialized);
        current = next;
        return { revision: next.revision, ledger: nextLedger };
      });
      writes = update.catch(() => {});
      return update;
    },
    async saveLedger(revision, ledger, options = {}) {
      const force = Boolean(options && options.force);
      const backup = Boolean(options && options.backup) || force;
      const validated = Ledger.validate(ledger);
      const maxBytes = store.maxLedgerBytes();
      const update = writes.then(async () => {
        if (!force && corruptRaw !== null) {
          const err = new Error("Stored ledger is invalid.");
          err.code = "STORAGE_CORRUPT";
          throw err;
        }
        if (!force && revision !== current.revision) return null;
        const nextRevision = force ? Math.max(1, current.revision + 1) : current.revision + 1;
        const next = { revision: nextRevision, ledger: validated };
        const serialized = JSON.stringify(next);
        if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
          const err = new Error("Ledger exceeds maximum storage size.");
          err.code = "STORAGE_TOO_LARGE";
          throw err;
        }
        const previousRaw = corruptRaw !== null ? corruptRaw : JSON.stringify(current);
        await atomicWriteFile(file, serialized, previousRaw, backup);
        corruptRaw = null;
        current = next;
        return next.revision;
      });
      writes = update.catch(() => {});
      return update;
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://terminal");
      const pathname = url.pathname;
      const responder = httpResponder(res);
      const readBody = limit => readStreamBody(req, limit);

      if (pathname === "/runtime.js") {
        if (req.method !== "GET") {
          res.setHeader("Allow", "GET");
          return replyAsset(req, res, 405, { error: "Method not allowed." });
        }
        return replyAsset(req, res, 200, 'window.ATM_RUNTIME = { persistence: "server" };', "text/javascript; charset=utf-8");
      }

      if (pathname === "/api/auth") {
        return await Backend.handleAuth(req, responder, store, { readBody, trustProxy: false });
      }
      if (pathname === "/api/ledger") {
        const query = Object.fromEntries(url.searchParams.entries());
        return await Backend.handleLedger(req, responder, store, { readBody, query });
      }
      if (pathname === "/api/health") {
        return await Backend.handleHealth(req, responder, store);
      }

      if (assets.has(pathname)) {
        if (req.method !== "GET") {
          res.setHeader("Allow", "GET");
          return replyAsset(req, res, 405, { error: "Method not allowed." });
        }
        const [filePath, type] = assets.get(pathname);
        return replyAsset(req, res, 200, await fs.readFile(filePath), type);
      }

      replyAsset(req, res, 404, { error: "Not found." });
    } catch (err) {
      Backend.logError("server.unhandled", err);
      if (!res.headersSent) replyAsset(req, res, 500, { error: "The request could not be completed." });
      else res.end();
    }
  });

  server.drainWrites = () => writes;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
  createTerminalServer(process.env.DATA_FILE).then(server => {
    server.listen(port, "0.0.0.0", () => console.log("ATM Terminal listening on port " + port));
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      server.close(async () => {
        await server.drainWrites();
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { createTerminalServer };
