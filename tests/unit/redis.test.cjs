const test = require("node:test");
const assert = require("node:assert/strict");
const Store = require("../../src/server/redis.cjs");
const Ledger = require("../../src/domain/ledger.js");

function withMockRedis(fn) {
  return async () => {
    const oldUrl = process.env.UPSTASH_REDIS_REST_URL;
    const oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const oldMax = process.env.MAX_LEDGER_BYTES;
    const oldFetch = global.fetch;

    process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
    process.env.UPSTASH_REDIS_REST_TOKEN = "mock-token";
    delete process.env.MAX_LEDGER_BYTES;

    const kv = new Map();
    const ttls = new Map();
    const calls = [];

    global.fetch = async (_url, options) => {
      const cmd = JSON.parse(options.body);
      calls.push(cmd);
      const [op, ...args] = cmd;
      let result = null;

      if (op === "PING") result = "PONG";
      else if (op === "GET") result = kv.has(args[0]) ? kv.get(args[0]) : null;
      else if (op === "SET") {
        kv.set(args[0], args[1]);
        if (args[2] === "EX") ttls.set(args[0], Number(args[3]));
        result = "OK";
      } else if (op === "DEL") {
        kv.delete(args[0]);
        ttls.delete(args[0]);
        result = 1;
      } else if (op === "EVAL") {
        const script = args[0];
        if (script.includes("GLOBAL_ATTEMPT") || script.includes("globalCount")) {
          const ipKey = args[2], globalKey = args[3];
          const ttl = Number(args[4]), ipLimit = Number(args[5]), globalLimit = Number(args[6]);
          const ipCount = (Number(kv.get(ipKey) || 0)) + 1;
          kv.set(ipKey, String(ipCount));
          if (ipCount === 1 || !ttls.has(ipKey)) ttls.set(ipKey, ttl);
          const globalCount = (Number(kv.get(globalKey) || 0)) + 1;
          kv.set(globalKey, String(globalCount));
          if (globalCount === 1 || !ttls.has(globalKey)) ttls.set(globalKey, ttl);
          result = (ipCount <= ipLimit && globalCount <= globalLimit) ? 1 : 0;
        } else {
          const ledgerKey = args[2], backupKey = args[3];
          const expectedRev = Number(args[4]), payload = args[5];
          const force = args[6] === "1", backup = args[7] === "1";
          const current = kv.get(ledgerKey) || null;
          if (!force && current) {
            let parsed;
            try { parsed = JSON.parse(current); } catch (_) {
              return { ok: true, json: async () => ({ error: "ERR CORRUPT_STORED_LEDGER" }) };
            }
            if (typeof parsed.revision !== "number")
              return { ok: true, json: async () => ({ error: "ERR CORRUPT_STORED_LEDGER" }) };
            if (parsed.revision !== expectedRev) {
              result = 0;
              return { ok: true, json: async () => ({ result }) };
            }
          } else if (!force && expectedRev !== 0) {
            result = 0;
            return { ok: true, json: async () => ({ result }) };
          }
          if (backup && current) kv.set(backupKey, current);
          kv.set(ledgerKey, payload);
          result = 1;
        }
      }
      return { ok: true, status: 200, json: async () => ({ result }) };
    };

    try {
      await fn({ kv, ttls, calls });
    } finally {
      if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
      if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
      if (oldMax === undefined) delete process.env.MAX_LEDGER_BYTES; else process.env.MAX_LEDGER_BYTES = oldMax;
      global.fetch = oldFetch;
    }
  };
}

test("allowAttempt executes atomic single-roundtrip Lua EVAL with self-healing TTL", withMockRedis(async ({ ttls, calls }) => {
  for (let i = 1; i <= 10; i++) {
    assert.equal(await Store.allowAttempt("203.0.113.5"), true);
  }
  assert.equal(await Store.allowAttempt("203.0.113.5"), false);
  // Every rate-limit check is 1 single EVAL request (no separate INCR + EXPIRE race)
  assert.equal(calls.length, 11);
  assert.ok(calls.every(c => c[0] === "EVAL"));
  assert.equal([...ttls.values()][0], 900);
}));

test("corrupt Redis JSON throws STORAGE_CORRUPT and supports force-restore with backup snapshot", withMockRedis(async ({ kv }) => {
  kv.set(Store.LEDGER_KEY, "{not-valid-json");
  await assert.rejects(() => Store.loadLedger(), { code: "STORAGE_CORRUPT" });
  assert.equal(await Store.loadRawLedger(), "{not-valid-json");

  const clean = Ledger.createAccount(Ledger.empty(), "Recovered", 2500, "acc1", "2026-12-28T00:00:00.000Z");
  const rev = await Store.saveLedger(0, clean, { force: true, backup: true });
  assert.equal(rev, 1);
  assert.equal(kv.get(Store.BACKUP_KEY), "{not-valid-json");

  const loaded = await Store.loadLedger();
  assert.equal(loaded.revision, 1);
  assert.equal(loaded.ledger.accounts[0].name, "Recovered");
}));

test("saveLedger enforces MAX_LEDGER_BYTES limit and session revocation works", withMockRedis(async () => {
  process.env.MAX_LEDGER_BYTES = "16384";
  let state = Ledger.createAccount(Ledger.empty(), "Big", 5000000, "acc1", "2026-12-28T00:00:00.000Z");
  for (let i = 0; i < 160; i++) {
    state = Ledger.post(state, "acc1", { type: "bill", amount: 100, description: "Monthly utility bill entry number " + i }, "e" + i, "2026-12-28T00:00:00.000Z");
  }
  await assert.rejects(() => Store.saveLedger(0, state), { code: "STORAGE_TOO_LARGE" });

  assert.equal(await Store.isSessionRevoked("jti_abc12345"), false);
  await Store.revokeSession("jti_abc12345", 600);
  assert.equal(await Store.isSessionRevoked("jti_abc12345"), true);
}));

test("aborted or timed-out fetch maps to STORAGE_TIMEOUT", async () => {
  const oldUrl = process.env.UPSTASH_REDIS_REST_URL;
  const oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const oldFetch = global.fetch;
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "mock-token";
  global.fetch = async () => {
    const err = new Error("Timed out");
    err.name = "TimeoutError";
    throw err;
  };
  try {
    await assert.rejects(() => Store.ping(), { code: "STORAGE_TIMEOUT" });
  } finally {
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
    global.fetch = oldFetch;
  }
});
