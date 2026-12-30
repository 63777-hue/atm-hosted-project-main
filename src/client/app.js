/* Browser interface for the ATM terminal. */
(function () {
  "use strict";
  const L = window.ATMLedger;
  const $ = id => document.getElementById(id);
  const hosted = Boolean(window.ATM_RUNTIME && window.ATM_RUNTIME.persistence === "server");
  const PREFS_KEY = "atm-terminal:display-prefs:v1";
  const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
  const FETCH_TIMEOUT_MS = 10000;

  const labels = window.ATMi18n;

  function readLocalPrefs() {
    try {
      const saved = JSON.parse(window.localStorage.getItem(PREFS_KEY) || "null");
      if (saved && ["en", "fr"].includes(saved.language) && typeof saved.large === "boolean" && typeof saved.contrast === "boolean")
        return { language: saved.language, large: saved.large, contrast: saved.contrast, activeAccountId: saved.activeAccountId || null };
    } catch (_) {}
    return { language: "en", large: false, contrast: false, activeAccountId: null };
  }

  function writeLocalPrefs(prefs, activeAccountId = localActiveAccountId) {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify({
        language: prefs.language,
        large: prefs.large,
        contrast: prefs.contrast,
        activeAccountId
      }));
    } catch (_) {}
  }

  const initialPrefs = readLocalPrefs();
  let displayPrefs = { language: initialPrefs.language, large: initialPrefs.large, contrast: initialPrefs.contrast };
  let localActiveAccountId = initialPrefs.activeAccountId;

  let state = L.empty(), revision = 0, storageReady = false, storageCorrupt = false, busy = false;
  let view = "setup", fields = {}, stack = [], error = "", draft = null;
  let receiptId = "", receiptAccount = "", page = 0, pendingRestore = null, speaking = false;
  let cardInserted = false;
  let pinAuthenticated = false;
  let demoPin = "";
  let numberTarget = null;
  let syncScheduled = false;
  let idleTimer = null;

  const t = key => labels[displayPrefs.language][key] || labels.en[key] || key;
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);

  function makeId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
      return crypto.randomUUID();
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    }
    return Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 12);
  }

  const now = () => new Date().toISOString();
  const money = amount => "GHS " + (amount / 100).toLocaleString(
    displayPrefs.language === "fr" ? "fr-FR" : "en-GH",
    { minimumFractionDigits: 2, maximumFractionDigits: 2 }
  );
  const date = value => new Date(value).toLocaleString(
    displayPrefs.language === "fr" ? "fr-FR" : "en-GB",
    { dateStyle: "medium", timeStyle: "short" }
  );

  function active() {
    if (localActiveAccountId) {
      const preferred = state.accounts.find(a => a.id === localActiveAccountId);
      if (preferred) return preferred;
    }
    return state.accounts.find(a => a.id === state.activeAccountId) || state.accounts[0] || undefined;
  }

  const kind = type => t({ opening: "openingType", deposit: "deposit", withdrawal: "withdrawal", bill: "bill" }[type] || "type");

  function localizeError(err, fallbackKey = "error") {
    if (!err) return t(fallbackKey);
    if (err.code && labels[displayPrefs.language][err.code]) return t(err.code);
    return err.message || t(fallbackKey);
  }

  async function apiFetch(url, options = {}) {
    const controller = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
      : undefined;
    return fetch(url, { cache: "no-store", ...(controller ? { signal: controller } : {}), ...options });
  }

  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!pinAuthenticated) return;
    idleTimer = setTimeout(async () => {
      if (!pinAuthenticated) return;
      cardInserted = false;
      pinAuthenticated = false;
      draft = null;
      stack = [];
      fields = {};
      if (hosted) await apiFetch("/api/auth", { method: "DELETE" }).catch(() => {});
      view = "insertCard";
      error = t("authExpired");
      render();
    }, IDLE_TIMEOUT_MS);
  }

  async function load() {
    if (!hosted) {
      state = L.preferences(state, displayPrefs);
      storageReady = true;
      storageCorrupt = false;
      return;
    }
    try {
      const response = await apiFetch("/api/ledger");
      if (response.status === 401) {
        pinAuthenticated = false;
        storageReady = false;
        storageCorrupt = false;
        return;
      }
      if (response.status === 422) {
        storageReady = false;
        storageCorrupt = true;
        return;
      }
      if (!response.ok) throw new Error("Service unavailable");
      const result = await response.json();
      if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error("Invalid revision");
      state = L.validate(result.ledger);
      revision = result.revision;
      if (!localActiveAccountId || !state.accounts.some(a => a.id === localActiveAccountId)) {
        localActiveAccountId = state.activeAccountId;
        writeLocalPrefs(displayPrefs, localActiveAccountId);
      }
      storageReady = true;
      storageCorrupt = false;
    } catch (_) {
      storageReady = false;
      storageCorrupt = false;
    }
  }

  function initialView() {
    if (storageCorrupt && pinAuthenticated) return "recovery";
    if (!storageReady) return hosted ? (pinAuthenticated ? "storageError" : (cardInserted ? "pin" : "insertCard")) : "storageError";
    if (hosted && !pinAuthenticated) return cardInserted ? "pin" : "insertCard";
    if (!hosted && active() && demoPin && !pinAuthenticated) return cardInserted ? "pin" : "insertCard";
    return active() ? "menu" : "setup";
  }

  function defaultFieldsFor(targetView) {
    if (targetView === "setup" || targetView === "create") return { opening: "0.00" };
    if (targetView === "rename" && active()) return { name: active().name };
    if (targetView === "switch" && active()) return { account: active().id };
    return {};
  }

  async function mutate(command) {
    if (!hosted) {
      let next = state;
      const at = command.at || now();
      if (command.action === "createAccount") next = L.createAccount(state, command.name, command.opening, command.id, at);
      else if (command.action === "renameAccount") next = L.renameAccount(state, command.accountId, command.name);
      else if (command.action === "deleteAccount") next = L.deleteAccount(state, command.accountId);
      else if (command.action === "selectAccount") next = L.selectAccount(state, command.accountId);
      else if (command.action === "postEntry") next = L.post(state, command.accountId, command.transaction, command.id, at);
      state = L.preferences(next, displayPrefs);
      localActiveAccountId = state.activeAccountId;
      writeLocalPrefs(displayPrefs, localActiveAccountId);
      return;
    }

    let response;
    try {
      response = await apiFetch("/api/ledger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command)
      });
    } catch (_) {
      throw new Error(t("noSave"));
    }

    if (response.status === 401) {
      cardInserted = true;
      pinAuthenticated = false;
      view = "pin";
      stack = [];
      fields = {};
      draft = null;
      throw new Error(t("authExpired"));
    }
    if (response.status === 409) {
      await load();
      view = initialView();
      stack = [];
      fields = defaultFieldsFor(view);
      draft = null;
      throw new Error(t("changed"));
    }
    if (response.status === 413) throw new Error(t("tooLargeSave"));
    if (response.status === 422) {
      storageCorrupt = true;
      storageReady = false;
      view = "recovery";
      stack = [];
      throw new Error(t("recoveryText"));
    }
    if (response.status === 400) {
      let body = null;
      try { body = await response.json(); } catch (_) {}
      if (body && body.code) {
        const err = new Error(body.error || t("error"));
        err.code = body.code;
        throw err;
      }
      throw new Error((body && body.error) || t("error"));
    }
    if (!response.ok) throw new Error(t("noSave"));
    const result = await response.json();
    state = L.validate(result.ledger);
    revision = result.revision;
    if (command.action === "createAccount" || command.action === "selectAccount" || command.action === "deleteAccount") {
      localActiveAccountId = state.activeAccountId;
      writeLocalPrefs(displayPrefs, localActiveAccountId);
    }
  }

  async function saveSnapshot(next, options = {}) {
    const force = Boolean(options.force);
    if (!storageReady && !force) throw new Error(t("unavailable"));
    const withPrefs = L.preferences(L.validate(next), displayPrefs);
    if (hosted) {
      let response;
      try {
        response = await apiFetch("/api/ledger", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revision, ledger: withPrefs, force, backup: Boolean(options.backup) || force })
        });
      } catch (_) {
        throw new Error(t("noSave"));
      }
      if (response.status === 409) {
        await load();
        view = initialView();
        stack = [];
        fields = defaultFieldsFor(view);
        throw new Error(t("changed"));
      }
      if (response.status === 401) {
        cardInserted = true;
        pinAuthenticated = false;
        view = "pin";
        stack = [];
        fields = {};
        draft = null;
        throw new Error(t("authExpired"));
      }
      if (response.status === 413) throw new Error(t("tooLargeSave"));
      if (!response.ok) throw new Error(t("noSave"));
      const result = await response.json();
      revision = result.revision;
      storageReady = true;
      storageCorrupt = false;
    }
    state = withPrefs;
    localActiveAccountId = state.activeAccountId;
    writeLocalPrefs(displayPrefs, localActiveAccountId);
  }

  function nav(next, values, reset = false) {
    if (reset) stack = [];
    else stack.push({ view, fields: { ...fields }, page });
    view = next;
    fields = values !== undefined ? { ...values } : defaultFieldsFor(next);
    error = "";
    numberTarget = null;
    render();
  }

  function menu() {
    const target = initialView();
    nav(target, defaultFieldsFor(target), true);
  }

  function endSession() {
    if (cardInserted) nav("collectCard", {}, true);
    else menu();
  }

  function hardwareAction(which) {
    if (which === "card" && view === "insertCard") return act("insertCard", "");
    if (which === "card" && view === "collectCard") return act("cardTaken", "");
    if (which === "cash" && view === "collectCash") return act("cashTaken", "");
    if (which === "receipt" && view === "receiptReady") return act("receiptTaken", "");
  }

  function back() {
    const previous = stack.pop();
    if (!previous) return menu();
    view = previous.view;
    fields = previous.fields;
    page = previous.page;
    error = "";
    render();
  }

  function announce(message) { $("announcer").textContent = message; }

  function parseAmount(value, type) {
    const text = String(value ?? "").trim();
    const range = type === "opening" ? "openingRange" : type === "withdrawal" ? "withdrawHint" : "entryRange";
    if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(text)) throw new Error(t("amountFormat"));
    let amount;
    try { amount = L.parseMoney(text); } catch (_) { throw new Error(t(range)); }
    if (type === "opening") return amount;
    if (amount < 1 || amount > L.MAX_ENTRY) throw new Error(t(range));
    if (type === "withdrawal" && (amount > L.MAX_WITHDRAWAL || amount % 2000 !== 0)) throw new Error(t("withdrawHint"));
    return amount;
  }

  async function run(fn) {
    if (busy) return;
    busy = true;
    resetIdleTimer();
    $("screen").setAttribute("aria-busy", "true");
    try {
      await fn();
    } catch (e) {
      error = localizeError(e);
      render();
    } finally {
      busy = false;
      $("screen").removeAttribute("aria-busy");
    }
  }

  const heading = (title, text = "") => '<div class="screen-heading"><h2 id="screenTitle" tabindex="-1">' +
    esc(title) + "</h2>" + (text ? "<p>" + esc(text) + "</p>" : "") + "</div>";

  const action = (label, name, value = "", styleKind = "", fdk = "") => {
    const isLeft = fdk && fdk.startsWith("L");
    const isRight = fdk && fdk.startsWith("R");
    const inner = isLeft
      ? '<span class="chevron" aria-hidden="true">‹</span><span>' + esc(label) + "</span>"
      : isRight
        ? "<span>" + esc(label) + '</span><span class="chevron" aria-hidden="true">›</span>'
        : "<span>" + esc(label) + "</span>";
    return '<button type="button" class="action' + (styleKind ? " " + styleKind : "") +
      (isLeft ? " fdk-left" : isRight ? " fdk-right" : "") + '" data-act="' + esc(name) +
      '" data-value="' + esc(value) + '"' + (fdk ? ' data-fdk="' + fdk + '"' : "") + ">" + inner + "</button>";
  };

  function options(title, text, items) {
    return heading(title, text) + '<div class="options">' + items.map(([label, name, side, slot, value = ""]) =>
      '<button type="button" class="option" data-side="' + side + '" data-slot="' + slot + '" data-fdk="' +
      (side === "left" ? "L" : "R") + slot + '" data-act="' + esc(name) + '" data-value="' + esc(value) +
      '"><span>' + esc(label) + '</span><span class="chevron" aria-hidden="true">' +
      (side === "left" ? "‹" : "›") + "</span></button>").join("") + "</div>";
  }

  const row = (label, value, total = false) => '<div class="summary-row' + (total ? " total" : "") +
    '"><span>' + esc(label) + "</span><strong>" + esc(value) + "</strong></div>";
  const box = content => '<div class="summary-box">' + content + "</div>";
  const actions = content => '<div class="actions">' + content + "</div>";

  function field(name, label, numeric = false, max = 60, placeholder = "") {
    const errAttr = error ? ' aria-describedby="screenError"' : "";
    return '<label class="field-label">' + esc(label) + '<input class="field" name="' + name +
      '" data-field="' + name + '"' + (numeric ? ' data-number inputmode="decimal" autocomplete="off"' : ' autocomplete="off"') +
      (placeholder ? ' placeholder="' + esc(placeholder) + '"' : "") +
      ' maxlength="' + max + '" value="' + esc(fields[name] ?? "") + '"' + errAttr + "></label>";
  }

  const submit = label => '<button class="action fdk-right" type="submit" data-fdk="R3"><span>' + esc(label) + '</span><span class="chevron" aria-hidden="true">›</span></button>';
  const form = (name, content) => '<form class="form" data-form="' + name + '" novalidate>' + content + "</form>";

  function currentReceipt() {
    const account = state.accounts.find(a => a.id === receiptAccount);
    const index = account ? account.entries.findIndex(e => e.id === receiptId) : -1;
    if (!account || index < 0) return null;
    return { account, entry: account.entries[index], after: L.balance({ entries: account.entries.slice(0, index + 1) }) };
  }

  function scheduleSyncKeys() {
    if (syncScheduled) return;
    syncScheduled = true;
    const exec = () => {
      syncScheduled = false;
      syncKeys();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(exec);
    else setTimeout(exec, 0);
  }

  function render(focus = true) {
    document.documentElement.lang = displayPrefs.language;
    document.body.classList.toggle("large", displayPrefs.large);
    document.body.classList.toggle("contrast", displayPrefs.contrast);

    const textIds = {
      modeLabel: "mode",
      languageLabel: "language",
      largeButton: "large",
      contrastButton: "contrast",
      readButton: "read",
      backButton: "back",
      endButton: "endSession",
      helpButton: "help",
      cardLabel: "card",
      receiptLabel: "receiptOutlet",
      cashLabel: "cashOutlet",
      keypadLabel: "keypad",
      keyClear: "keyClear",
      keyEnter: "keyEnter",
      serviceMark: "serviceMark",
      notesTitle: "notesTitle",
      notesP1: "notesP1",
      notesP2: "notesP2",
      helpTitle: "helpTitle",
      helpText: "helpText",
      closeHelp: "close",
      settingsSummary: "options"
    };
    for (const [element, key] of Object.entries(textIds)) {
      const node = $(element);
      if (node) node.textContent = t(key);
    }

    const ariaIds = {
      machineSection: "ariaMachine",
      leftKeys: "ariaLeftKeys",
      rightKeys: "ariaRightKeys",
      screen: "ariaScreen",
      hardwareRail: "ariaHardware",
      keyDecimal: "keyDecimal",
      keyBackspace: "keyBackspace"
    };
    for (const [element, key] of Object.entries(ariaIds)) {
      const node = $(element);
      if (node) node.setAttribute("aria-label", t(key));
    }

    const cardReady = view === "insertCard" || view === "collectCard";
    const cardLit = cardReady || view === "pin";
    const cashReady = view === "collectCash", receiptReady = view === "receiptReady";
    $("cardStatus").textContent = t(
      view === "insertCard" ? "insertCard" :
      view === "pin" ? "enterPin" :
      view === "collectCard" ? "cardSign" :
      cardInserted ? "cardIn" : "cardReady"
    );
    $("cashStatus").textContent = t(cashReady ? "cashSign" : "cashNote");
    $("receiptStatus").textContent = t(receiptReady ? "receiptSign" : "receiptIdle");

    for (const [slot, panel, clickable, lit, label] of [
      ["cardSlot", "reader", cardReady, cardLit, view === "collectCard" ? "takeCard" : view === "pin" ? "cardIn" : "insertBtn"],
      ["cashSlot", "cashTray", cashReady, cashReady, cashReady ? "takeCash" : "cashOutlet"],
      ["receiptSlot", "printer", receiptReady, receiptReady, receiptReady ? "takeReceipt" : "receiptIdle"]
    ]) {
      $(slot).disabled = !clickable;
      $(slot).setAttribute("aria-label", t(label));
      $(panel).classList.toggle("ready", lit);
    }

    // Display options are stored locally per visitor and remain accessible on insertCard & pin views!
    $("language").value = displayPrefs.language;
    $("language").disabled = false;
    $("largeButton").disabled = false;
    $("contrastButton").disabled = false;
    $("largeButton").setAttribute("aria-pressed", String(displayPrefs.large));
    $("contrastButton").setAttribute("aria-pressed", String(displayPrefs.contrast));
    $("readButton").setAttribute("aria-pressed", String(speaking));

    $("storageStatus").textContent = storageCorrupt
      ? t("recovery")
      : (!storageReady && (!hosted || pinAuthenticated))
        ? t("unavailable")
        : hosted
          ? t("saved")
          : t("sessionOnly");

    const physicalFlow = ["insertCard", "pin", "collectCash", "receiptChoice", "receiptReady", "collectCard", "ended", "recovery", "storageError"].includes(view);
    const hasInlineBack = ["receipt", "rename", "deleteAccount", "switch", "deposit", "withdrawal", "bill", "review", "create", "activity"].includes(view);
    $("backButton").hidden = !stack.length || view === "menu" || physicalFlow || hasInlineBack;
    $("endButton").hidden = !cardInserted || physicalFlow;
    $("reader").classList.toggle("card-in", cardInserted && !cardReady);

    const a = active();
    let html = "";
    switch (view) {
      case "insertCard":
        html = heading(t("insertCard"), t("insertText")) +
          actions(action(t("insertBtn"), "insertCard", "", "", "R3"));
        break;
      case "pin":
        html = heading(t("enterPin"), t("pinText")) + form("pin",
          '<label class="field-label">' + esc(t("pin")) +
          '<input class="field" type="password" inputmode="numeric" autocomplete="off" maxlength="12" name="pin" data-field="pin" data-pin data-number value="' +
          esc(fields.pin || "") + '"' + (error ? ' aria-invalid="true" aria-describedby="screenError"' : "") + "></label>" +
          actions(submit(t("pinContinue"))));
        break;
      case "collectCash": {
        const r = currentReceipt();
        html = heading(t("collectCash"), t("cashReady")) +
          (r ? box(
            row(t("active"), r.account.name) +
            row(t("amount"), money(r.entry.amount)) +
            (r.entry.fee ? row(t("fee"), money(r.entry.fee)) : "") +
            row(t("after"), money(r.after), true)
          ) : "") +
          actions(action(t("takeCash"), "cashTaken", "", "", "R3"));
        break;
      }
      case "receiptChoice":
        html = heading(t("receiptChoice"), t("receiptQuestion")) +
          actions(action(t("noReceipt"), "skipReceipt", "", "secondary", "L3") +
            action(t("printBtn"), "printNew", "", "", "R3"));
        break;
      case "receiptReady":
        html = heading(t("receiptReady"), t("receiptTextReady")) +
          actions(action(t("reprint"), "printNew", "", "secondary", "L3") +
            action(t("takeReceipt"), "receiptTaken", "", "", "R3"));
        break;
      case "collectCard":
        html = heading(t("collectCard"), t("cardTextReady")) +
          actions(action(t("takeCard"), "cardTaken", "", "", "R3"));
        break;
      case "ended":
        html = heading(t("ended"), t("endedText")) +
          actions(action(t("startSession"), "startSession", "", "", "R3"));
        break;
      case "setup":
      case "create":
        html = heading(t(view === "setup" ? "setup" : "create"), t("setupText")) +
          form("create",
            field("name", t("name"), false, 40) +
            field("opening", t("opening"), true, 12, "0.00") +
            (!hosted && !demoPin
              ? '<label class="field-label">' + esc(t("pinSetup")) +
                '<input class="field" type="password" inputmode="numeric" autocomplete="new-password" maxlength="12" name="pin" data-field="pin" data-pin data-number value="' +
                esc(fields.pin || "") + '"></label><p>' + esc(t("pinSetupText")) + "</p>"
              : "") +
            actions((view === "create" && a ? action(t("cancel"), "back", "", "secondary", "L3") : "") + submit(t("createBtn"))));
        break;
      case "menu":
        html = (a
          ? '<div class="account-strip"><div class="account-strip-meta"><span class="account-strip-label">' + esc(t("active")) +
            '</span><strong class="account-strip-name">' + esc(a.name) + '</strong></div><div class="account-strip-bal"><span class="account-strip-label">' +
            esc(t("available")) + '</span><strong class="account-strip-amount">' + esc(money(L.balance(a))) + "</strong></div></div>"
          : "") +
          options(t("select"), t("selectText"), [
            [t("account"), "account", "left", 0], [t("more"), "more", "left", 1],
            [t("deposit"), "deposit", "left", 2], [t("settings"), "settings", "left", 3],
            [t("balance"), "balance", "right", 0], [t("withdrawal"), "withdrawal", "right", 1],
            [t("fast"), "fast", "right", 2], [t("bill"), "bill", "right", 3]
          ]);
        break;
      case "account":
        html = options(t("account"), t("accountText"), [
          [t("activity"), "activity", "left", 0], [t("switch"), "switch", "left", 1],
          [t("rename"), "rename", "left", 2], [t("menu"), "menu", "left", 3],
          [t("balance"), "balance", "right", 0], [t("deleteAccount"), "deleteAccount", "right", 2]
        ]);
        break;
      case "more":
        html = options(t("more"), t("moreText"), [
          [t("activity"), "activity", "left", 0], [t("backup"), "backup", "left", 1],
          [t("restore"), "restore", "right", 0], [t("menu"), "menu", "left", 3]
        ]);
        break;
      case "settings":
        html = options(t("settings"), t("settingsText"), [
          [t("create"), "create", "left", 0], [t("switch"), "switch", "left", 1],
          [t("rename"), "rename", "left", 2], [t("menu"), "menu", "left", 3],
          [t("backup"), "backup", "right", 0], [t("restore"), "restore", "right", 1],
          [t("display"), "display", "right", 2], [t("deleteAccount"), "deleteAccount", "right", 3]
        ]);
        break;
      case "rename":
        if (!a) { view = initialView(); return render(focus); }
        html = heading(t("rename"), t("renameText")) +
          form("rename", field("name", t("name"), false, 40) +
            actions(action(t("cancel"), "back", "", "secondary", "L3") + submit(t("renameBtn"))));
        break;
      case "deleteAccount":
        if (!a) { view = initialView(); return render(focus); }
        html = heading(t("deleteAccount"), t("deleteText")) +
          box(row(t("active"), a.name) + row(t("available"), money(L.balance(a)), true)) +
          actions(action(t("cancel"), "back", "", "secondary", "L3") + action(t("deleteBtn"), "confirmDelete", "", "danger", "R3"));
        break;
      case "switch":
        html = heading(t("selectAccount"), t("settingsText")) + form("switch",
          '<label class="field-label">' + esc(t("active")) + '<select class="field" name="account" data-field="account">' +
          state.accounts.map(account => '<option value="' + esc(account.id) + '"' +
            (account.id === (fields.account || (a && a.id)) ? " selected" : "") + ">" +
            esc(account.name + " (" + money(L.balance(account)) + ")") + "</option>").join("") +
          "</select></label>" + actions(action(t("cancel"), "back", "", "secondary", "L3") + submit(t("switchBtn"))));
        break;
      case "balance":
        if (!a) { view = initialView(); return render(focus); }
        html = heading(t("balance"), t("balanceText")) + box(row(t("active"), a.name) +
          row(t("available"), money(L.balance(a)), true)) +
          actions(action(t("activity"), "activity", "", "secondary", "L3") + action(t("menu"), "menu", "", "", "R3"));
        break;
      case "deposit":
      case "withdrawal":
      case "bill": {
        const hint = view === "deposit" ? "depositHint" : view === "withdrawal" ? "withdrawHint" : "billText";
        html = heading(t(view), t(hint)) + form("transaction",
          (view === "bill" ? field("description", t("biller"), false, 60) + "<p>" + esc(t("billHint")) + "</p>" : "") +
          field("amount", t("amount"), true, 12, "0.00") +
          actions(action(t("cancel"), "back", "", "secondary", "L3") + submit(t("reviewBtn"))));
        break;
      }
      case "review": {
        if (!a || !draft) { view = initialView(); return render(focus); }
        const fee = draft.type === "withdrawal" ? L.WITHDRAWAL_FEE : 0;
        const after = L.balance(a) + (draft.type === "deposit" ? draft.amount : -draft.amount - fee);
        html = heading(t("review"), t("recordText")) + box(row(t("active"), a.name) + row(t("type"), kind(draft.type)) +
          (draft.type === "bill" ? row(t("biller"), draft.description) : "") + row(t("amount"), money(draft.amount)) +
          (fee ? row(t("fee"), money(fee)) : "") + row(t("after"), money(after), true)) +
          actions(action(t("cancel"), "back", "", "secondary", "L3") + action(t("confirm"), "confirm", "", "", "R3"));
        break;
      }
      case "activity": {
        if (!a) { view = initialView(); return render(focus); }
        const entries = a.entries.slice().reverse(), size = 6;
        const maxPage = Math.max(0, Math.ceil(entries.length / size) - 1);
        page = Math.min(page, maxPage);
        html = heading(t("activity"), t("historyText")) + '<div class="activity-list">' +
          entries.slice(page * size, (page + 1) * size).map(e => {
            const isCredit = e.type === "deposit" || e.type === "opening";
            return '<button type="button" class="activity-entry" data-act="entry" data-value="' + esc(e.id) + '"><span>' +
              esc(kind(e.type)) + "<small>" + esc(date(e.at)) + '</small></span><strong class="entry-amount ' +
              (isCredit ? "credit" : "debit") + '">' + (isCredit ? "+" : "−") + esc(money(e.amount)) +
              "</strong></button>";
          }).join("") + "</div>" +
          '<div class="actions actions-split"><div class="actions-left">' +
            action(t("menu"), "menu", "", "secondary", "L2") +
            (page > 0 ? action(t("previous"), "previous", "", "secondary", "L3") : "") +
          '</div><div class="actions-right"><p class="page-indicator">' + esc(t("page") + " " + (page + 1) + " / " + (maxPage + 1)) + "</p>" +
            (page < maxPage ? action(t("next"), "next", "", "secondary", "R3") : "") +
          "</div></div>";
        break;
      }
      case "receipt": {
        const r = currentReceipt();
        if (!r) { view = initialView(); stack = []; return render(focus); }
        html = heading(t("receipt"), t("recorded")) + box(row(t("active"), r.account.name) +
          row(t("type"), kind(r.entry.type)) + (r.entry.type === "bill" ? row(t("biller"), r.entry.description) : "") +
          row(t("amount"), money(r.entry.amount)) + (r.entry.fee ? row(t("fee"), money(r.entry.fee)) : "") +
          row(t("after"), money(r.after), true) + row(t("date"), date(r.entry.at)) +
          '<div class="summary-row ref-row"><span>' + esc(t("reference")) + '</span><code class="ref-code">' + esc(r.entry.id) + "</code></div>") +
          '<div class="actions actions-split"><div class="actions-left">' +
            action(t("back"), "back", "", "secondary", "L2") +
            action(t("print"), "print", "", "secondary", "L3") +
          '</div><div class="actions-right">' +
            action(t("download"), "receiptDownload", "", "", "R3") +
          "</div></div>";
        break;
      }
      case "restoreReview":
        html = heading(t("restoreTitle"), t("backupConfirm")) +
          box(row(t("accountsCount"), String(pendingRestore ? pendingRestore.accounts.length : 0), true)) +
          actions(action(t("cancel"), "cancelRestore", "", "secondary", "L3") + action(t("restoreBtn"), "confirmRestore", "", "", "R3"));
        break;
      case "recovery":
        html = heading(t("recovery"), t("recoveryText")) +
          actions(
            action(t("original"), "exportRaw", "", "secondary", "L3") +
            action(t("restore"), "restore", "", "", "R3") +
            action(t("retry"), "retry", "", "secondary", "L2")
          );
        break;
      case "storageError":
        html = heading(t("storage"), t("unavailable")) + actions(action(t("retry"), "retry", "", "", "R3"));
        break;
    }

    if (error) html += '<p class="notice" role="alert" tabindex="-1" id="screenError">' + esc(error) + "</p>";
    $("screen").innerHTML = html;
    $("screen").classList.toggle("menu", ["menu", "account", "more", "settings"].includes(view));

    numberTarget = $("screen").querySelector("[data-number]");
    const isPinField = Boolean(numberTarget && numberTarget.dataset.pin !== undefined);
    for (const button of document.querySelectorAll("[data-key]")) {
      if (button.dataset.key === "enter") button.disabled = !$("screen").querySelector("form");
      else if (button.dataset.key === "decimal") button.disabled = !numberTarget || isPinField;
      else button.disabled = !numberTarget;
    }

    scheduleSyncKeys();
    if (focus) {
      const target = $("screenError") || $("screenTitle");
      if (target) target.focus({ preventScroll: !error });
      speak();
    }
  }

  function buildKeys() {
    for (const [id, prefix, arrow] of [["leftKeys", "L", "›"], ["rightKeys", "R", "‹"]]) {
      for (let i = 0; i < 4; i++) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = arrow;
        b.dataset.sideKey = prefix + i;
        b.disabled = true;
        b.addEventListener("click", () => {
          const target = $("screen").querySelector('[data-fdk="' + prefix + i + '"]');
          if (target) target.click();
        });
        $(id).appendChild(b);
      }
    }
  }

  function syncKeys() {
    const screen = $("screen");
    for (const [railId, prefix, labelKey] of [["leftKeys", "L", "leftBtn"], ["rightKeys", "R", "rightBtn"]]) {
      const rail = $(railId), keys = [...rail.children];
      for (let i = 0; i < 4; i++) {
        const target = screen.querySelector('[data-fdk="' + prefix + i + '"]'), key = keys[i];
        key.disabled = !target;
        key.classList.toggle("active", Boolean(target));
        const cleanLabel = target ? target.textContent.replace(/[‹›]/g, "").replace(/\s+/g, " ").trim() : "";
        key.setAttribute("aria-label", t(labelKey) + " " + (i + 1) + (cleanLabel ? " — " + cleanLabel : ""));
      }
    }
  }

  function download(name, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    announce(t("downloadDone"));
  }

  function receiptText() {
    const r = currentReceipt();
    if (!r) throw new Error(t("error"));
    return [
      "ATM TERMINAL",
      t("receipt"),
      "",
      t("active") + "  " + r.account.name,
      t("type") + "  " + kind(r.entry.type),
      ...(r.entry.type === "bill" ? [t("biller") + "  " + r.entry.description] : []),
      t("amount") + "  " + money(r.entry.amount),
      ...(r.entry.fee ? [t("fee") + "  " + money(r.entry.fee)] : []),
      t("after") + "  " + money(r.after),
      t("date") + "  " + date(r.entry.at),
      t("reference") + "  " + r.entry.id
    ].join("\n");
  }

  function triggerPrint() {
    if (typeof window.print !== "function") return;
    const invoke = () => { try { window.print(); } catch (_) {} };
    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(() => setTimeout(invoke, 30));
    else setTimeout(invoke, 30);
  }

  function showEntry(accountId, entryId) {
    receiptAccount = accountId;
    receiptId = entryId;
    nav("receipt");
  }

  function reviewTransaction(type, amount, description = "") {
    const a = active();
    if (!a) throw new Error(t("setup"));
    const fee = type === "withdrawal" ? L.WITHDRAWAL_FEE : 0;
    if (amount < 1 || amount > L.MAX_ENTRY) throw new Error(t("entryRange"));
    if (type === "withdrawal" && (amount > L.MAX_WITHDRAWAL || amount % 2000 !== 0)) throw new Error(t("withdrawHint"));
    if (type === "bill" && (!description.trim() || description.trim().length > 60)) throw new Error(t("ERR_DESCRIPTION_INVALID"));
    if (type !== "deposit" && amount + fee > L.balance(a)) throw new Error(t("insufficient") + " · " + money(L.balance(a)));
    if (type === "deposit" && L.balance(a) + amount > L.MAX_BALANCE) throw new Error(t("balanceLimit"));
    draft = { type, amount, description, accountId: a.id };
    nav("review");
  }

  async function act(name, value) {
    switch (name) {
      case "menu": return menu();
      case "back": return back();
      case "account": case "more": case "settings": case "balance": case "switch":
      case "create": case "rename": case "deleteAccount":
      case "deposit": case "withdrawal": case "bill":
        return nav(name);
      case "activity": page = 0; return nav("activity");
      case "previous": page--; return render();
      case "next": page++; return render();
      case "entry": return showEntry(active().id, value);
      case "fast": return reviewTransaction("withdrawal", 10000);
      case "display":
        $("settingsMenu").open = true;
        $("language").focus();
        return;
      case "confirmDelete": {
        const a = active();
        if (!a) return menu();
        await mutate({ action: "deleteAccount", accountId: a.id });
        return menu();
      }
      case "confirm": {
        const a = active();
        if (view !== "review" || !draft || !a || draft.accountId !== a.id) throw new Error(t("changed"));
        const entryId = makeId(), accountId = draft.accountId;
        await mutate({ action: "postEntry", accountId, transaction: draft, id: entryId, at: now() });
        const type = draft.type;
        draft = null;
        receiptAccount = accountId;
        receiptId = entryId;
        return nav(type === "withdrawal" ? "collectCash" : "receiptChoice", {}, true);
      }
      case "insertCard":
        cardInserted = true;
        pinAuthenticated = false;
        return nav("pin", {}, true);
      case "cashTaken": return nav("receiptChoice", {}, true);
      case "skipReceipt": return nav("collectCard", {}, true);
      case "printNew":
        $("printReceipt").textContent = receiptText();
        if (view !== "receiptReady") nav("receiptReady", {}, true);
        triggerPrint();
        return;
      case "receiptTaken": return nav("collectCard", {}, true);
      case "cardTaken":
        cardInserted = false;
        pinAuthenticated = false;
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (hosted) await apiFetch("/api/auth", { method: "DELETE" }).catch(() => {});
        return nav("ended", {}, true);
      case "startSession": return nav("insertCard", {}, true);
      case "backup": {
        const exportPayload = L.preferences(state, displayPrefs);
        return download("atm-ledger-" + now().slice(0, 10) + ".json", JSON.stringify(exportPayload, null, 2), "application/json");
      }
      case "exportRaw": {
        if (!hosted) return download("atm-ledger-raw.json", JSON.stringify(state, null, 2), "application/json");
        const res = await apiFetch("/api/ledger?raw=1");
        if (!res.ok) throw new Error(t("unavailable"));
        const data = await res.json();
        return download("atm-ledger-corrupt-" + now().slice(0, 10) + ".txt", String(data.raw || ""), "text/plain;charset=utf-8");
      }
      case "restore":
        $("restoreFile").value = "";
        $("restoreFile").click();
        return;
      case "cancelRestore":
        pendingRestore = null;
        return menu();
      case "confirmRestore":
        if (!pendingRestore) throw new Error(t("error"));
        await saveSnapshot(pendingRestore, { force: storageCorrupt, backup: true });
        pendingRestore = null;
        menu();
        announce(t("restored"));
        return;
      case "retry":
        await load();
        return nav(initialView(), defaultFieldsFor(initialView()), true);
      case "print":
        $("printReceipt").textContent = receiptText();
        triggerPrint();
        return;
      case "receiptDownload":
        return download("atm-receipt-" + receiptId + ".txt", receiptText(), "text/plain;charset=utf-8");
    }
  }

  $("screen").addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (b) run(() => act(b.dataset.act, b.dataset.value));
  });

  $("screen").addEventListener("input", e => {
    resetIdleTimer();
    if (e.target.dataset.field) fields[e.target.dataset.field] = e.target.value;
    if (e.target.matches("[data-number]")) numberTarget = e.target;
    if (error) {
      error = "";
      e.target.removeAttribute("aria-invalid");
      const notice = $("screenError");
      if (notice) notice.remove();
    }
  });

  $("screen").addEventListener("focusin", e => {
    if (e.target.matches("[data-number]")) {
      numberTarget = e.target;
      const isPin = e.target.dataset.pin !== undefined;
      $("keyDecimal").disabled = isPin;
    }
  });

  $("screen").addEventListener("submit", e => {
    e.preventDefault();
    run(async () => {
      const data = new FormData(e.target), formName = e.target.dataset.form;
      if (formName === "create") {
        const needsDemoPin = !hosted && !demoPin;
        const newDemoPin = needsDemoPin ? String(data.get("pin") || "") : "";
        if (needsDemoPin && !/^\d{6,12}$/.test(newDemoPin)) throw new Error(t("pinLength"));
        const rawOpening = String(data.get("opening") ?? "").trim();
        const opening = parseAmount(rawOpening === "" ? "0" : rawOpening, "opening");
        const accountId = makeId();
        await mutate({ action: "createAccount", name: data.get("name"), opening, id: accountId, at: now() });
        localActiveAccountId = accountId;
        writeLocalPrefs(displayPrefs, localActiveAccountId);
        if (needsDemoPin) {
          demoPin = newDemoPin;
          cardInserted = true;
          pinAuthenticated = true;
          resetIdleTimer();
        }
        return menu();
      }
      if (formName === "rename") {
        const a = active();
        if (!a) return menu();
        await mutate({ action: "renameAccount", accountId: a.id, name: data.get("name") });
        return menu();
      }
      if (formName === "pin") {
        const candidatePin = String(data.get("pin") || "");
        if (!/^\d{6,12}$/.test(candidatePin)) {
          fields.pin = "";
          throw new Error(t("pinLength"));
        }
        if (hosted) {
          let response;
          try {
            response = await apiFetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ pin: candidatePin })
            });
          } catch (_) {
            fields.pin = "";
            throw new Error(t("authUnavailable"));
          }
          if (response.status === 401) { fields.pin = ""; throw new Error(t("wrongPin")); }
          if (response.status === 429) { fields.pin = ""; throw new Error(t("pinLocked")); }
          if (!response.ok) {
            fields.pin = "";
            throw new Error(t("authUnavailable"));
          }
        } else if (candidatePin !== demoPin) {
          fields.pin = "";
          throw new Error(t("wrongPin"));
        }
        pinAuthenticated = true;
        cardInserted = true;
        resetIdleTimer();
        if (hosted) {
          await load();
          if (!storageReady && !storageCorrupt) {
            pinAuthenticated = false;
            throw new Error(t("unavailable"));
          }
        }
        return menu();
      }
      if (formName === "switch") {
        const chosen = String(data.get("account") || "");
        if (!state.accounts.some(a => a.id === chosen)) throw new Error(t("ERR_ACCOUNT_MISSING"));
        localActiveAccountId = chosen;
        writeLocalPrefs(displayPrefs, localActiveAccountId);
        if (!hosted) state = L.selectAccount(state, chosen);
        return menu();
      }
      if (formName === "transaction")
        return reviewTransaction(view, parseAmount(data.get("amount"), view), String(data.get("description") || "").trim());
    });
  });

  $("keypad").addEventListener("click", e => {
    const b = e.target.closest("[data-key]");
    if (!b || b.disabled) return;
    resetIdleTimer();
    const key = b.dataset.key;
    if (key === "enter") {
      const f = $("screen").querySelector("form");
      if (f) f.requestSubmit();
      return;
    }
    if (!numberTarget || !numberTarget.isConnected) return;
    const input = numberTarget;
    input.focus();
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    if (key === "clear") {
      input.value = "";
      input.setSelectionRange(0, 0);
    } else if (key === "backspace") {
      if (start !== end) {
        const next = input.value.slice(0, start) + input.value.slice(end);
        input.value = next;
        input.setSelectionRange(start, start);
      } else if (start > 0) {
        const next = input.value.slice(0, start - 1) + input.value.slice(end);
        input.value = next;
        input.setSelectionRange(start - 1, start - 1);
      }
    } else {
      const insert = key === "decimal" ? "." : key;
      const value = input.value.slice(0, start) + insert + input.value.slice(end);
      if (input.dataset.pin !== undefined) {
        if (!/^\d{0,12}$/.test(value)) return;
      } else if (!/^\d{0,7}(\.\d{0,2})?$/.test(value)) {
        return;
      }
      const nextCaret = start + insert.length;
      input.value = value;
      input.setSelectionRange(nextCaret, nextCaret);
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

  $("backButton").onclick = () => run(back);
  $("endButton").onclick = () => run(endSession);
  $("cardSlot").onclick = () => run(() => hardwareAction("card"));
  $("cashSlot").onclick = () => run(() => hardwareAction("cash"));
  $("receiptSlot").onclick = () => run(() => hardwareAction("receipt"));
  $("helpButton").onclick = () => $("helpDialog").showModal();
  $("closeHelp").onclick = () => $("helpDialog").close();
  $("helpDialog").addEventListener("click", e => {
    if (e.target === $("helpDialog")) $("helpDialog").close();
  });

  // Light-dismiss for Display options popover on outside click and Escape
  document.addEventListener("click", e => {
    const settings = $("settingsMenu");
    if (settings && settings.open && !settings.contains(e.target)) settings.open = false;
  });
  document.addEventListener("keydown", e => {
    resetIdleTimer();
    if (e.key === "Escape") {
      const settings = $("settingsMenu");
      if (settings && settings.open) {
        settings.open = false;
        $("settingsSummary").focus();
      }
    }
  });

  function updateDisplayPref(patch) {
    displayPrefs = { ...displayPrefs, ...patch };
    writeLocalPrefs(displayPrefs, localActiveAccountId);
    if (!hosted) state = L.preferences(state, displayPrefs);
    render(false);
  }

  $("language").onchange = e => updateDisplayPref({ language: e.target.value });
  $("largeButton").onclick = () => updateDisplayPref({ large: !displayPrefs.large });
  $("contrastButton").onclick = () => updateDisplayPref({ contrast: !displayPrefs.contrast });

  function selectVoice(lang) {
    if (!("speechSynthesis" in window) || typeof speechSynthesis.getVoices !== "function") return null;
    const voices = speechSynthesis.getVoices() || [];
    const prefix = lang.toLowerCase();
    return voices.find(v => v.localService && String(v.lang || "").toLowerCase().startsWith(prefix)) ||
      voices.find(v => String(v.lang || "").toLowerCase().startsWith(prefix)) ||
      null;
  }

  function speak() {
    if (!speaking) return;
    if (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
      speaking = false;
      $("voiceNote").hidden = false;
      $("voiceNote").textContent = t("speechUnavailable");
      $("readButton").setAttribute("aria-pressed", "false");
      return;
    }
    speechSynthesis.cancel();
    const voices = typeof speechSynthesis.getVoices === "function" ? speechSynthesis.getVoices() : [];
    const voice = selectVoice(displayPrefs.language);
    if (voices && voices.length > 0 && !voice) {
      speaking = false;
      $("voiceNote").hidden = false;
      $("voiceNote").textContent = t("speechUnavailable");
      $("readButton").setAttribute("aria-pressed", "false");
      return;
    }
    const utterance = new SpeechSynthesisUtterance($("screen").innerText || $("screen").textContent || "");
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    } else {
      utterance.lang = displayPrefs.language === "fr" ? "fr-FR" : "en-GB";
    }
    utterance.rate = 0.9;
    utterance.onerror = () => {
      speaking = false;
      $("voiceNote").hidden = false;
      $("voiceNote").textContent = t("speechUnavailable");
      $("readButton").setAttribute("aria-pressed", "false");
    };
    $("voiceNote").hidden = true;
    speechSynthesis.speak(utterance);
  }

  if ("speechSynthesis" in window && typeof speechSynthesis.addEventListener === "function") {
    speechSynthesis.addEventListener("voiceschanged", () => {
      if (speaking) speak();
    });
  }

  $("readButton").onclick = () => {
    speaking = !speaking;
    $("readButton").setAttribute("aria-pressed", String(speaking));
    if (speaking && (!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined")) {
      speaking = false;
      $("voiceNote").hidden = false;
      $("voiceNote").textContent = t("speechUnavailable");
      $("readButton").setAttribute("aria-pressed", "false");
    } else if (speaking) {
      speak();
    } else if ("speechSynthesis" in window) {
      speechSynthesis.cancel();
      $("voiceNote").hidden = true;
    }
  };

  $("restoreFile").onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const limitBytes = hosted ? 900 * 1024 : 5 * 1024 * 1024;
      if (file.size > limitBytes) throw new Error(t("backupTooLarge"));
      pendingRestore = L.validate(JSON.parse(await file.text()));
      nav("restoreReview");
    } catch (err) {
      error = localizeError(err);
      render();
    }
  };

  window.addEventListener("resize", scheduleSyncKeys);
  buildKeys();
  $("screen").textContent = "Loading terminal…";

  async function bootstrap() {
    if (hosted) {
      try {
        const authRes = await apiFetch("/api/auth");
        if (authRes.ok) {
          const status = await authRes.json();
          if (status && status.authenticated) {
            cardInserted = true;
            pinAuthenticated = true;
            await load();
            resetIdleTimer();
          }
        }
      } catch (_) {}
      view = initialView();
      fields = defaultFieldsFor(view);
      render(false);
    } else {
      await load();
      view = initialView();
      fields = defaultFieldsFor(view);
      render(false);
    }
  }

  bootstrap();
  if ("ResizeObserver" in window) new ResizeObserver(scheduleSyncKeys).observe($("screen"));
})();
