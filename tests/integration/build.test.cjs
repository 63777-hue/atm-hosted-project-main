const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

test("production and static builds clean dist/, emit self-contained index.html, and sync exact SHA-256 CSP hashes", () => {
  const root = path.resolve(__dirname, "../..");
  const buildScript = path.join(root, "scripts", "build.cjs");
  const distDir = path.join(root, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const staleFile = path.join(distDir, "stale-artifact.txt");
  fs.writeFileSync(staleFile, "stale", "utf8");

  // Static build cleans stale files and uses session persistence
  const staticRes = spawnSync(process.execPath, [buildScript], { encoding: "utf8" });
  assert.equal(staticRes.status, 0, staticRes.stderr || staticRes.stdout);
  assert.equal(fs.existsSync(staleFile), false);
  const staticHtml = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  assert.match(staticHtml, /persistence: "session"/);

  // Server build emits self-contained homepage and updates vercel.json CSP hashes
  const result = spawnSync(process.execPath, [buildScript, "--server"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  assert.match(html, /<title>ATM Terminal<\/title>/);
  assert.match(html, /persistence: "server"/);
  assert.match(html, /\/api\/auth/);
  assert.doesNotMatch(html, /<script src="(?:runtime|ledger|i18n|app)\.js"><\/script>/);
  assert.doesNotMatch(html, /Demo PIN|1234/);
  assert.equal(fs.existsSync(path.join(distDir, "atm.html")), false);

  const config = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  assert.equal(config.outputDirectory, "dist");
  const cspHeader = config.headers[0].headers.find(h => h.key === "Content-Security-Policy");
  assert.ok(cspHeader, "Content-Security-Policy header must exist in vercel.json");

  // Verify every inline <script> block in dist/index.html matches a SHA-256 hash in CSP
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 4);
  for (const scriptBody of scripts) {
    const hash = "'sha256-" + crypto.createHash("sha256").update(scriptBody, "utf8").digest("base64") + "'";
    assert.ok(cspHeader.value.includes(hash), "Missing CSP script hash: " + hash);
  }
});
