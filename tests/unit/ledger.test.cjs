const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../../src/domain/ledger.js");

const at = "2026-12-23T10:00:00.000Z";
const base = () => L.createAccount(L.empty(), "Main", L.parseMoney("1000.00"), "account1", at);
const account = state => state.accounts.find(a => a.id === state.activeAccountId);

test("amounts use integer pesewas and emit typed error codes", () => {
  assert.equal(L.parseMoney("12.34"), 1234);
  assert.equal(L.parseMoney("0.01"), 1);
  assert.equal(L.parseMoney("0"), 0);
  for (const value of ["", "-1", "1.234", "1,000", "1e3", "1000001"]) {
    assert.throws(() => L.parseMoney(value), err => Boolean(err.code));
  }
});

test("account creation and posting preserve the previous state", () => {
  const original = base();
  const next = L.post(original, "account1", { type: "withdrawal", amount: 10000 }, "entry1", at);
  assert.equal(L.balance(account(original)), 100000);
  assert.equal(L.balance(account(next)), 89800);
  assert.equal(account(next).entries[1].fee, 200);
});

test("deposits and bill records update the ledger", () => {
  let state = base();
  state = L.post(state, "account1", { type: "deposit", amount: 1250 }, "entry1", at);
  state = L.post(state, "account1", { type: "bill", amount: 4000, description: "Water" }, "entry2", at);
  assert.equal(L.balance(account(state)), 97250);
  assert.equal(account(state).entries[2].description, "Water");
});

test("invalid entries, non-ISO dates, and overdrafts are rejected", () => {
  const state = base();
  assert.throws(() => L.post(state, "account1", { type: "withdrawal", amount: 10100 }, "e1", at), { code: "ERR_WITHDRAWAL_RULE" });
  assert.throws(() => L.post(state, "account1", { type: "withdrawal", amount: 100000 }, "e1", at), { code: "ERR_INSUFFICIENT_FUNDS" });
  assert.throws(() => L.post(state, "account1", { type: "bill", amount: 100, description: "" }, "e1", at), { code: "ERR_DESCRIPTION_INVALID" });
  assert.throws(() => L.post(state, "account1", { type: "deposit", amount: 0 }, "e1", at), { code: "ERR_ENTRY_RANGE" });
  assert.throws(() => L.post(state, "account1", { type: "deposit", amount: 100 }, "account1_open", at), { code: "ERR_ENTRY_RECORD" });
  // Non-ISO V8 quirks like "Main 1" must be rejected
  assert.throws(() => L.createAccount(L.empty(), "BadDate", 0, "acc_bad", "Main 1"), { code: "ERR_ACCOUNT_CREATE" });
});

test("duplicate account names are prevented and accounts can be renamed and deleted", () => {
  let state = base();
  assert.throws(() => L.createAccount(state, "main", 0, "account2", at), { code: "ERR_ACCOUNT_DUPLICATE" });
  state = L.createAccount(state, "Second", 5000, "account2", at);
  assert.equal(account(state).name, "Second");

  assert.throws(() => L.renameAccount(state, "account2", "MAIN"), { code: "ERR_ACCOUNT_DUPLICATE" });
  state = L.renameAccount(state, "account2", "Savings");
  assert.equal(account(state).name, "Savings");

  state = L.deleteAccount(state, "account2");
  assert.equal(state.accounts.length, 1);
  assert.equal(state.activeAccountId, "account1");

  state = L.deleteAccount(state, "account1");
  assert.equal(state.accounts.length, 0);
  assert.equal(state.activeAccountId, null);
});

test("accounts can be selected independently", () => {
  let state = L.createAccount(base(), "Second", 0, "account2", at);
  assert.equal(account(state).name, "Second");
  state = L.selectAccount(state, "account1");
  assert.equal(L.balance(account(state)), 100000);
  assert.throws(() => L.selectAccount(state, "missing"), { code: "ERR_ACCOUNT_MISSING" });
});

test("backup validation rejects corrupt or inconsistent records", () => {
  const state = base();
  const invalid = JSON.parse(JSON.stringify(state));
  invalid.accounts[0].entries.push({ id: "bad", type: "bill", amount: 9999999, fee: 0, description: "Bill", at });
  assert.throws(() => L.validate(invalid));
  assert.throws(() => L.validate({ version: 99, accounts: [] }));
  assert.deepEqual(L.validate(JSON.parse(JSON.stringify(state))), state);
});

test("preferences are validated", () => {
  assert.equal(L.preferences(base(), { language: "fr", large: true }).preferences.large, true);
  assert.throws(() => L.preferences(base(), { language: "unknown" }), { code: "ERR_PREFERENCES" });
});
