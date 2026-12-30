"use strict";
const Store = require("../src/server/redis.cjs");
const Backend = require("../src/server/backend.cjs");

module.exports = async function handler(req, res) {
  const trustProxy = process.env.VERCEL === "1" || Boolean(req && req.headers && (req.headers["x-vercel-forwarded-for"] || req.headers["x-real-ip"] || req.headers["x-forwarded-for"]));
  return Backend.handleAuth(req, Backend.vercelResponder(res), Store, { trustProxy });
};
