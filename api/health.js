"use strict";
const Store = require("../src/server/redis.cjs");
const Backend = require("../src/server/backend.cjs");

module.exports = async function handler(req, res) {
  return Backend.handleHealth(req, Backend.vercelResponder(res), Store);
};
