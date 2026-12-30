"use strict";
const Store = require("../src/server/redis.cjs");
const Backend = require("../src/server/backend.cjs");

module.exports = async function handler(req, res) {
  const url = req && req.url ? new URL(req.url, "http://terminal") : null;
  const query = (req && req.query) || (url ? Object.fromEntries(url.searchParams.entries()) : {});
  return Backend.handleLedger(req, Backend.vercelResponder(res), Store, { query });
};
