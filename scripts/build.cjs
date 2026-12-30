"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..");
const clientDir = path.join(root, "src", "client");
const domainDir = path.join(root, "src", "domain");
const serverMode = process.argv.includes("--server");

let html = fs.readFileSync(path.join(clientDir, "index.html"), "utf8");
const css = fs.readFileSync(path.join(clientDir, "styles.css"), "utf8");

function replaceOnce(source, search, replacement) {
  const index = source.indexOf(search);
  if (index < 0 || source.indexOf(search, index + search.length) >= 0)
    throw new Error("Expected exactly one build marker: " + search);
  return source.slice(0, index) + replacement + source.slice(index + search.length);
}

function sha256Csp(content) {
  return "'sha256-" + crypto.createHash("sha256").update(content, "utf8").digest("base64") + "'";
}

const styleBody = "\n" + css + "\n";
html = replaceOnce(html, '<link rel="stylesheet" href="styles.css">', "<style>" + styleBody + "</style>");

const scriptSources = [
  ["runtime.js", path.join(clientDir, "runtime.js")],
  ["ledger.js", path.join(domainDir, "ledger.js")],
  ["i18n.js", path.join(clientDir, "i18n.js")],
  ["app.js", path.join(clientDir, "app.js")]
];

const scriptHashes = [];
for (const [markerName, filePath] of scriptSources) {
  const rawCode = markerName === "runtime.js" && serverMode
    ? 'window.ATM_RUNTIME = { persistence: "server" };'
    : fs.readFileSync(filePath, "utf8");
  const scriptBody = "\n" + rawCode.replace(/<\/script/gi, "<\\/script") + "\n";
  scriptHashes.push(sha256Csp(scriptBody));
  html = replaceOnce(html, '<script src="' + markerName + '"></script>', "<script>" + scriptBody + "</script>");
}

const output = path.join(root, "dist");
fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, "index.html"), html, "utf8");

if (serverMode) {
  const vercelPath = path.join(root, "vercel.json");
  const vercelConfig = JSON.parse(fs.readFileSync(vercelPath, "utf8"));
  const csp = [
    "default-src 'none'",
    "script-src " + scriptHashes.join(" "),
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ");
  vercelConfig.headers = [
    {
      source: "/(.*)",
      headers: [
        { key: "Content-Security-Policy", value: csp },
        { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "no-referrer" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" }
      ]
    }
  ];
  fs.writeFileSync(vercelPath, JSON.stringify(vercelConfig, null, 2) + "\n", "utf8");
}

console.log("Built dist/index.html (" + (serverMode ? "server" : "session") + " mode)");
