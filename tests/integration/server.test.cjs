const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { createTerminalServer } = require("../../src/server/server.cjs");
const L = require("../../src/domain/ledger.js");

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const close = server => new Promise(resolve => server.close(resolve));

test("hosted local server persists, enforces CSP/security headers, supports concurrent mutations, revokes sessions, and recovers corrupt files", async () => {
  const dir = await fs.mkdtemp(path.join(__dirname, ".test-ledger-"));
  const file = path.join(dir, "ledger.json");
  const previousPin = process.env.ATM_PIN, previousSecret = process.env.ATM_SESSION_SECRET, previousSilent = process.env.ATM_SILENT_LOGS;
  const pin = String(crypto.randomInt(100000, 1000000));
  process.env.ATM_PIN = pin;
  process.env.ATM_SESSION_SECRET = crypto.randomBytes(32).toString("base64url");
  process.env.ATM_SILENT_LOGS = "1";
  let server;
  try {
    server = await createTerminalServer(file);
    await listen(server);
    let base = "http://127.0.0.1:" + server.address().port;

    // Asset + security header verification
    const homeRes = await fetch(base + "/");
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get("content-security-policy") || "", /script-src 'self'/);
    assert.equal(homeRes.headers.get("x-frame-options"), "DENY");
    assert.equal(homeRes.headers.get("x-content-type-options"), "nosniff");

    // Health check endpoint
    const health = await (await fetch(base + "/api/health")).json();
    assert.equal(health.status, "ok");

    // 405 Method Not Allowed parity with Vercel handlers
    const wrongMethod = await fetch(base + "/api/auth", { method: "PUT" });
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.get("allow") || "", /POST/);

    // Oversized auth payload rejected with 413
    const hugeAuth = await fetch(base + "/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "1".repeat(2048) })
    });
    assert.equal(hugeAuth.status, 413);

    const runtime = await (await fetch(base + "/runtime.js")).text();
    assert.match(runtime, /server/);
    assert.equal((await fetch(base + "/api/ledger")).status, 401);

    const login = await fetch(base + "/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const headers = { Cookie: cookie };

    const first = await (await fetch(base + "/api/ledger", { headers })).json();
    assert.equal(first.revision, 0);

    const ledger = L.createAccount(first.ledger, "Test account", 50000, "test1", "2026-01-01T00:00:00.000Z");
    const put = () => fetch(base + "/api/ledger", {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ revision: 0, ledger })
    });
    assert.equal((await put()).status, 200);
    assert.equal((await put()).status, 409);

    // Concurrent atomic POST mutations (Windows fsync + rename stress check)
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        fetch(base + "/api/ledger", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "postEntry",
            accountId: "test1",
            transaction: { type: "deposit", amount: 100 },
            id: "dep_" + idx,
            at: "2026-01-02T00:00:00.000Z"
          })
        })
      )
    );
    assert.ok(concurrent.every(r => r.status === 200));

    await close(server);
    server = null;

    // Reload and verify all 10 concurrent deposits persisted cleanly
    server = await createTerminalServer(file);
    await listen(server);
    base = "http://127.0.0.1:" + server.address().port;
    const restored = await (await fetch(base + "/api/ledger", { headers })).json();
    assert.equal(restored.revision, 11);
    assert.equal(L.balance(restored.ledger.accounts[0]), 51000);

    // Logout revokes token server-side
    const delRes = await fetch(base + "/api/auth", { method: "DELETE", headers });
    assert.equal(delRes.status, 204);
    assert.equal((await fetch(base + "/api/ledger", { headers })).status, 401);

    await close(server);
    server = null;

    // Corrupt file startup does not crash server; returns 422 for authenticated recovery
    await fs.writeFile(file, "{corrupt-disk-data", "utf8");
    server = await createTerminalServer(file);
    await listen(server);
    base = "http://127.0.0.1:" + server.address().port;

    const login2 = await fetch(base + "/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin })
    });
    const headers2 = { Cookie: login2.headers.get("set-cookie").split(";")[0] };
    assert.equal((await fetch(base + "/api/ledger", { headers: headers2 })).status, 422);

    const forceRecover = await fetch(base + "/api/ledger", {
      method: "PUT",
      headers: { ...headers2, "Content-Type": "application/json" },
      body: JSON.stringify({ revision: 0, force: true, ledger })
    });
    assert.equal(forceRecover.status, 200);
    assert.equal((await fetch(base + "/api/ledger", { headers: headers2 })).status, 200);
  } finally {
    if (server) await close(server);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    if (previousPin === undefined) delete process.env.ATM_PIN; else process.env.ATM_PIN = previousPin;
    if (previousSecret === undefined) delete process.env.ATM_SESSION_SECRET; else process.env.ATM_SESSION_SECRET = previousSecret;
    if (previousSilent === undefined) delete process.env.ATM_SILENT_LOGS; else process.env.ATM_SILENT_LOGS = previousSilent;
  }
});
