const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Ledger = require("../../src/domain/ledger.js");
const authHandler = require("../../api/auth.js");
const ledgerHandler = require("../../api/ledger.js");
const healthHandler = require("../../api/health.js");

function response() {
  return {
    headers: {},
    statusCode: 0,
    body: null,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { return this; }
  };
}

test("Vercel handlers support login, session check, atomic mutations, logout revocation, recovery, and health", async () => {
  const old = {
    pin: process.env.ATM_PIN,
    secret: process.env.ATM_SESSION_SECRET,
    redisUrl: process.env.UPSTASH_REDIS_REST_URL,
    redisToken: process.env.UPSTASH_REDIS_REST_TOKEN,
    silent: process.env.ATM_SILENT_LOGS,
    fetch: global.fetch
  };
  const pin = String(crypto.randomInt(100000, 1000000));
  process.env.ATM_PIN = pin;
  process.env.ATM_SESSION_SECRET = crypto.randomBytes(32).toString("base64url");
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
  process.env.ATM_SILENT_LOGS = "1";

  const kv = new Map();
  global.fetch = async (_url, options) => {
    const [operation, ...args] = JSON.parse(options.body);
    let result = null;
    if (operation === "PING") result = "PONG";
    else if (operation === "GET") result = kv.has(args[0]) ? kv.get(args[0]) : null;
    else if (operation === "SET") { kv.set(args[0], args[1]); result = "OK"; }
    else if (operation === "DEL") { kv.delete(args[0]); result = 1; }
    else if (operation === "EVAL") {
      const script = args[0];
      if (script.includes("globalCount")) {
        const ipKey = args[2], globalKey = args[3];
        const ipLimit = Number(args[5]), globalLimit = Number(args[6]);
        const ipCount = Number(kv.get(ipKey) || 0) + 1;
        const globalCount = Number(kv.get(globalKey) || 0) + 1;
        kv.set(ipKey, String(ipCount));
        kv.set(globalKey, String(globalCount));
        result = (ipCount <= ipLimit && globalCount <= globalLimit) ? 1 : 0;
      } else {
        const ledgerKey = args[2], backupKey = args[3];
        const expectedRevision = Number(args[4]);
        const payload = args[5];
        const force = args[6] === "1", backup = args[7] === "1";
        const stored = kv.get(ledgerKey) || null;
        if (!force) {
          const currentRevision = stored ? JSON.parse(stored).revision : 0;
          if (expectedRevision !== currentRevision) return { ok: true, status: 200, json: async () => ({ result: 0 }) };
        }
        if (backup && stored) kv.set(backupKey, stored);
        kv.set(ledgerKey, payload);
        result = 1;
      }
    } else throw new Error("Unexpected Redis command: " + operation);
    return { ok: true, status: 200, json: async () => ({ result }) };
  };

  try {
    // Health check passes
    const health = response();
    await healthHandler({ method: "GET", headers: {} }, health);
    assert.equal(health.statusCode, 200);
    assert.equal(health.body.status, "ok");

    // Unauthenticated session probe returns false, ledger returns 401
    const unauthCheck = response();
    await authHandler({ method: "GET", headers: {} }, unauthCheck);
    assert.equal(unauthCheck.statusCode, 200);
    assert.equal(unauthCheck.body.authenticated, false);

    const denied = response();
    await ledgerHandler({ method: "GET", headers: {} }, denied);
    assert.equal(denied.statusCode, 401);

    // Wrong Content-Type rejected with 415
    const badType = response();
    await authHandler({ method: "POST", headers: { "content-type": "text/plain" }, body: "raw" }, badType);
    assert.equal(badType.statusCode, 415);

    // Bad PIN returns 401
    const badLogin = response();
    await authHandler({ method: "POST", headers: { "x-real-ip": "198.51.100.9", "content-type": "application/json" }, body: { pin: "000000" } }, badLogin);
    assert.equal(badLogin.statusCode, 401);

    // Good PIN issues session cookie
    const login = response();
    await authHandler({ method: "POST", headers: { "x-real-ip": "198.51.100.9", "content-type": "application/json" }, body: { pin } }, login);
    assert.equal(login.statusCode, 200);
    const cookie = login.headers["set-cookie"].split(";")[0];

    // Session status endpoint confirms active cookie
    const authCheck = response();
    await authHandler({ method: "GET", headers: { cookie } }, authCheck);
    assert.equal(authCheck.body.authenticated, true);

    // Atomic POST /api/ledger mutations succeed sequentially without sending full snapshots
    const created = response();
    await ledgerHandler({
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: { action: "createAccount", name: "Primary", opening: 20000, id: "acc_1", at: "2026-12-28T00:00:00.000Z" }
    }, created);
    assert.equal(created.statusCode, 200);
    assert.equal(created.body.revision, 1);

    const posted = response();
    await ledgerHandler({
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: { action: "postEntry", accountId: "acc_1", transaction: { type: "withdrawal", amount: 4000 }, id: "tx_1", at: "2026-12-28T00:01:00.000Z" }
    }, posted);
    assert.equal(posted.statusCode, 200);
    assert.equal(posted.body.revision, 2);
    assert.equal(Ledger.balance(posted.body.ledger.accounts[0]), 15800);

    // Stale PUT rejected with 409
    const stale = response();
    await ledgerHandler({
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: { revision: 0, ledger: posted.body.ledger }
    }, stale);
    assert.equal(stale.statusCode, 409);

    // Corrupt stored ledger returns 422 and can be force-restored
    kv.set("atm-terminal:ledger:v1", "{corrupt");
    const corruptGet = response();
    await ledgerHandler({ method: "GET", headers: { cookie } }, corruptGet);
    assert.equal(corruptGet.statusCode, 422);

    const rawGet = response();
    await ledgerHandler({ method: "GET", url: "/api/ledger?raw=1", headers: { cookie } }, rawGet);
    assert.equal(rawGet.statusCode, 200);
    assert.equal(rawGet.body.raw, "{corrupt");

    const recovered = response();
    await ledgerHandler({
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: { revision: 0, force: true, ledger: posted.body.ledger }
    }, recovered);
    assert.equal(recovered.statusCode, 200);

    // DELETE /api/auth revokes the session token server-side immediately
    const logout = response();
    await authHandler({ method: "DELETE", headers: { cookie } }, logout);
    assert.equal(logout.statusCode, 204);

    const afterLogout = response();
    await ledgerHandler({ method: "GET", headers: { cookie } }, afterLogout);
    assert.equal(afterLogout.statusCode, 401);
  } finally {
    if (old.pin === undefined) delete process.env.ATM_PIN; else process.env.ATM_PIN = old.pin;
    if (old.secret === undefined) delete process.env.ATM_SESSION_SECRET; else process.env.ATM_SESSION_SECRET = old.secret;
    if (old.redisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = old.redisUrl;
    if (old.redisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = old.redisToken;
    if (old.silent === undefined) delete process.env.ATM_SILENT_LOGS; else process.env.ATM_SILENT_LOGS = old.silent;
    global.fetch = old.fetch;
  }
});
