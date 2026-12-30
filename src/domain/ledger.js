/* Ledger rules. All amounts are integer pesewas. */
(function (root, factory) {
  const ledger = factory();
  if (typeof module === "object" && module.exports) module.exports = ledger;
  else root.ATMLedger = ledger;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const VERSION = 1;
  const WITHDRAWAL_FEE = 200;
  const MAX_BALANCE = 100000000;
  const MAX_ENTRY = 10000000;
  const MAX_WITHDRAWAL = 100000;
  const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

  function fail(message, code) {
    const err = new Error(message);
    if (code) err.code = code;
    throw err;
  }

  const copy = value => JSON.parse(JSON.stringify(value));
  const integer = n => Number.isSafeInteger(n) && n >= 0;
  const validId = id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
  const validDate = value => typeof value === "string" && value.length <= 30 &&
    ISO_UTC_REGEX.test(value) && Number.isFinite(Date.parse(value));
  const validText = (value, max) => typeof value === "string" && value.trim() === value &&
    value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
  const normalizeName = value => String(value || "").trim().toLowerCase();

  function empty() {
    return {
      version: VERSION,
      accounts: [],
      activeAccountId: null,
      preferences: { language: "en", large: false, contrast: false }
    };
  }

  function parseMoney(value) {
    const text = String(value).trim();
    if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(text))
      fail("Enter an amount with up to two decimal places.", "ERR_MONEY_FORMAT");
    const [whole, fraction = ""] = text.split(".");
    const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
    if (!integer(minor) || minor > MAX_BALANCE)
      fail("Amount is outside the supported range.", "ERR_MONEY_RANGE");
    return minor;
  }

  function balance(account) {
    return account.entries.reduce((total, entry) => {
      if (entry.type === "opening" || entry.type === "deposit") return total + entry.amount;
      return total - entry.amount - entry.fee;
    }, 0);
  }

  function validate(input) {
    if (!input || input.version !== VERSION || !Array.isArray(input.accounts) || input.accounts.length > 100)
      fail("This file is not a supported ATM ledger.", "ERR_LEDGER_FORMAT");
    const output = empty();
    const p = input.preferences || {};
    if (!["en", "fr"].includes(p.language) || typeof p.large !== "boolean" || typeof p.contrast !== "boolean")
      fail("The ledger preferences are invalid.", "ERR_PREFERENCES");
    output.preferences = { language: p.language, large: p.large, contrast: p.contrast };
    const accountIds = new Set();
    const entryIds = new Set();
    let entryCount = 0;
    for (const a of input.accounts) {
      if (!a || !validId(a.id) || accountIds.has(a.id) || !validText(a.name, 40) ||
          !validDate(a.createdAt) || !Array.isArray(a.entries) || a.entries.length === 0)
        fail("An account record is invalid.", "ERR_ACCOUNT_RECORD");
      accountIds.add(a.id);
      const account = { id: a.id, name: a.name, createdAt: a.createdAt, entries: [] };
      let running = 0;
      for (let i = 0; i < a.entries.length; i++) {
        const e = a.entries[i];
        if (++entryCount > 10000 || !e || !validId(e.id) || entryIds.has(e.id) ||
            !validDate(e.at) || !["opening", "deposit", "withdrawal", "bill"].includes(e.type) ||
            !integer(e.amount) || !integer(e.fee) || typeof e.description !== "string")
          fail("A transaction record is invalid.", "ERR_ENTRY_RECORD");
        if ((i === 0) !== (e.type === "opening"))
          fail("An account must begin with one opening record.", "ERR_OPENING_REQUIRED");
        if (e.type === "opening" && (e.amount > MAX_BALANCE || e.fee !== 0 || e.description !== ""))
          fail("The opening record is invalid.", "ERR_OPENING_INVALID");
        if (e.type !== "opening" && (e.amount < 1 || e.amount > MAX_ENTRY))
          fail("A transaction amount is outside the supported range.", "ERR_ENTRY_RANGE");
        if (e.type === "withdrawal" && (e.amount > MAX_WITHDRAWAL || e.amount % 2000 !== 0 || e.fee !== WITHDRAWAL_FEE))
          fail("A withdrawal must be a multiple of GHS 20, up to GHS 1,000, with the standard fee.", "ERR_WITHDRAWAL_RULE");
        if (e.type !== "withdrawal" && e.fee !== 0)
          fail("This transaction cannot include a fee.", "ERR_FEE_INVALID");
        if (e.type === "bill" ? !validText(e.description, 60) : e.description !== "")
          fail("The transaction description is invalid.", "ERR_DESCRIPTION_INVALID");
        running += e.type === "opening" || e.type === "deposit" ? e.amount : -e.amount - e.fee;
        if (!integer(running) || running > MAX_BALANCE)
          fail("The account balance is outside the supported range.", "ERR_BALANCE_RANGE");
        entryIds.add(e.id);
        account.entries.push({ id: e.id, type: e.type, amount: e.amount, fee: e.fee, description: e.description, at: e.at });
      }
      output.accounts.push(account);
    }
    if (output.accounts.length === 0 ? input.activeAccountId !== null : !accountIds.has(input.activeAccountId))
      fail("The active account is invalid.", "ERR_ACTIVE_ACCOUNT");
    output.activeAccountId = input.activeAccountId;
    return output;
  }

  function createAccount(state, name, opening, id, at) {
    const next = validate(state);
    name = String(name ?? "").trim();
    if (!validText(name, 40)) fail("Enter an account name of 1 to 40 characters.", "ERR_ACCOUNT_NAME");
    if (next.accounts.some(a => normalizeName(a.name) === normalizeName(name)))
      fail("An account with this name already exists.", "ERR_ACCOUNT_DUPLICATE");
    if (!integer(opening) || opening > MAX_BALANCE) fail("Enter a valid opening balance.", "ERR_OPENING_RANGE");
    if (!validId(id) || !validDate(at)) fail("The account could not be created.", "ERR_ACCOUNT_CREATE");
    if (next.accounts.length >= 100) fail("The account limit has been reached.", "ERR_ACCOUNT_LIMIT");
    next.accounts.push({
      id,
      name,
      createdAt: at,
      entries: [{ id: id + "_open", type: "opening", amount: opening, fee: 0, description: "", at }]
    });
    next.activeAccountId = id;
    return validate(next);
  }

  function renameAccount(state, id, name) {
    const next = validate(state);
    const account = next.accounts.find(a => a.id === id);
    if (!account) fail("The account was not found.", "ERR_ACCOUNT_MISSING");
    name = String(name ?? "").trim();
    if (!validText(name, 40)) fail("Enter an account name of 1 to 40 characters.", "ERR_ACCOUNT_NAME");
    if (next.accounts.some(a => a.id !== id && normalizeName(a.name) === normalizeName(name)))
      fail("An account with this name already exists.", "ERR_ACCOUNT_DUPLICATE");
    account.name = name;
    return validate(next);
  }

  function deleteAccount(state, id) {
    const next = validate(state);
    const index = next.accounts.findIndex(a => a.id === id);
    if (index < 0) fail("The account was not found.", "ERR_ACCOUNT_MISSING");
    next.accounts.splice(index, 1);
    if (next.accounts.length === 0) next.activeAccountId = null;
    else if (next.activeAccountId === id) next.activeAccountId = next.accounts[0].id;
    return validate(next);
  }

  function selectAccount(state, id) {
    const next = validate(state);
    if (!next.accounts.some(a => a.id === id)) fail("The account was not found.", "ERR_ACCOUNT_MISSING");
    next.activeAccountId = id;
    return validate(next);
  }

  function post(state, accountId, transaction, id, at) {
    const next = validate(state);
    const account = next.accounts.find(a => a.id === accountId);
    if (!account) fail("Select an account first.", "ERR_ACCOUNT_REQUIRED");
    if (!transaction || !["deposit", "withdrawal", "bill"].includes(transaction.type))
      fail("Select a supported transaction.", "ERR_TRANSACTION_TYPE");
    const type = transaction.type;
    const amount = transaction.amount;
    const fee = type === "withdrawal" ? WITHDRAWAL_FEE : 0;
    if (!integer(amount) || amount < 1 || amount > MAX_ENTRY)
      fail("Enter a valid positive amount.", "ERR_ENTRY_RANGE");
    if (type === "withdrawal" && (amount > MAX_WITHDRAWAL || amount % 2000 !== 0))
      fail("Withdrawals must be multiples of GHS 20, up to GHS 1,000.", "ERR_WITHDRAWAL_RULE");
    if (type !== "deposit" && amount + fee > balance(account))
      fail("The account has insufficient funds.", "ERR_INSUFFICIENT_FUNDS");
    if (type === "deposit" && balance(account) + amount > MAX_BALANCE)
      fail("This deposit would exceed the maximum account balance.", "ERR_BALANCE_RANGE");
    const description = type === "bill" ? String(transaction.description || "").trim() : "";
    if (type === "bill" && !validText(description, 60))
      fail("The transaction description is invalid.", "ERR_DESCRIPTION_INVALID");
    account.entries.push({ id, type, amount, fee, description, at });
    return validate(next);
  }

  function preferences(state, patch) {
    const next = copy(state);
    next.preferences = { ...next.preferences, ...patch };
    return validate(next);
  }

  return {
    VERSION,
    WITHDRAWAL_FEE,
    MAX_BALANCE,
    MAX_ENTRY,
    MAX_WITHDRAWAL,
    empty,
    parseMoney,
    balance,
    validate,
    createAccount,
    renameAccount,
    deleteAccount,
    selectAccount,
    post,
    preferences
  };
});
