const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Ledger = require("../../src/domain/ledger.js");
const I18n = require("../../src/client/i18n.js");

const APP_SOURCE = fs.readFileSync(path.join(__dirname, "../../src/client/app.js"), "utf8");
const I18N_SOURCE = fs.readFileSync(path.join(__dirname, "../../src/client/i18n.js"), "utf8");
const HTML_SOURCE = fs.readFileSync(path.join(__dirname, "../../src/client/index.html"), "utf8");

// Minimal zero-dependency DOM harness tailored to index.html + app.js
function createDomHarness({ persistence = "session", fetchImpl = async () => ({ ok: false, status: 503 }) } = {}) {
  const elementsById = new Map();
  const storage = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  let spokenUtterance = null;
  let printCount = 0;

  class ClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...names) { names.forEach(n => this.set.add(n)); }
    remove(...names) { names.forEach(n => this.set.delete(n)); }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name); else this.set.delete(name);
      return next;
    }
    contains(name) { return this.set.has(name); }
  }

  class MockElement {
    constructor(tag, id = "") {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.classList = new ClassList(this);
      this.style = {};
      this.listeners = new Map();
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.value = "";
      this._text = "";
      this._html = "";
      this.selectionStart = null;
      this.selectionEnd = null;
      this.offsetHeight = 30;
      this.files = [];
      if (id) elementsById.set(id, this);
    }
    get isConnected() { return true; }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join(" ");
      return this._text;
    }
    set textContent(v) {
      this._text = String(v ?? "");
      this._html = this._text;
      this.children = [];
    }
    get innerText() { return this.textContent; }
    get innerHTML() { return this._html; }
    set innerHTML(html) {
      this._html = String(html ?? "");
      this.children = parseFragment(this._html, this);
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") { this.id = String(v); elementsById.set(this.id, this); }
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter(c => c !== this);
      }
    }
    contains(target) {
      let cur = target;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    }
    focus() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return { top: 0, left: 0, width: 400, height: 320 }; }
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      let cur = this;
      while (cur) {
        const list = [];
        if (cur.listeners && cur.listeners.has(event.type)) list.push(...cur.listeners.get(event.type));
        if (typeof cur["on" + event.type] === "function") list.push(cur["on" + event.type]);
        for (const fn of list) fn.call(cur, event);
        if (!event.bubbles) break;
        cur = cur.parentNode;
      }
      return !event.defaultPrevented;
    }
    click() {
      if (this.disabled) return;
      const ev = new MockEvent("click", { bubbles: true });
      this.dispatchEvent(ev);
      if (this.tagName === "BUTTON" && this.getAttribute("type") === "submit") {
        const form = this.closest("form");
        if (form) form.requestSubmit();
      }
    }
    requestSubmit() {
      const ev = new MockEvent("submit", { bubbles: true });
      this.dispatchEvent(ev);
    }
    matches(selector) { return matchSelector(this, selector); }
    closest(selector) {
      let cur = this;
      while (cur) { if (matchSelector(cur, selector)) return cur; cur = cur.parentNode; }
      return null;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const out = [];
      const visit = node => {
        for (const child of node.children) {
          if (matchSelector(child, selector)) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    }
  }

  class MockEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = Boolean(opts.bubbles);
      this.key = opts.key || "";
      this.defaultPrevented = false;
      this.target = null;
    }
    preventDefault() { this.defaultPrevented = true; }
  }

  function decodeEntities(str) {
    return String(str)
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }

  function parseAttrs(el, attrText) {
    const attrRegex = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let m;
    while ((m = attrRegex.exec(attrText)) !== null) {
      const name = m[1], val = m[2] !== undefined ? decodeEntities(m[2]) : "";
      el.setAttribute(name, val);
      if (name === "value") el.value = val;
      if (name === "name") el.name = val;
      if (name === "type") el.type = val;
      if (name === "disabled") el.disabled = true;
      if (name === "hidden") el.hidden = true;
      if (name === "selected") el.selected = true;
      if (name === "class") val.split(/\s+/).filter(Boolean).forEach(c => el.classList.add(c));
    }
  }

  function parseFragment(html, parent) {
    const roots = [];
    const stack = [{ el: parent, list: roots }];
    const tokenRegex = /<\/([a-zA-Z0-9]+)>|<([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
    const voidTags = new Set(["INPUT", "BR", "HR", "IMG", "META", "LINK"]);
    let m;
    while ((m = tokenRegex.exec(html)) !== null) {
      if (m[1]) {
        if (stack.length > 1) stack.pop();
      } else if (m[2]) {
        const tag = m[2].toUpperCase();
        const el = new MockElement(tag);
        parseAttrs(el, m[3] || "");
        const top = stack[stack.length - 1];
        el.parentNode = top.el;
        top.list.push(el);
        if (!voidTags.has(tag) && !(m[3] || "").trim().endsWith("/")) {
          stack.push({ el, list: el.children });
        }
      } else if (m[4]) {
        const text = decodeEntities(m[4]);
        const top = stack[stack.length - 1];
        if (top.el && top.el !== parent) top.el._text += text;
      }
    }
    return roots;
  }

  function matchSelector(el, selector) {
    if (!el || !el.tagName) return false;
    if (selector === "form") return el.tagName === "FORM";
    const attrEq = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
    if (attrEq) return el.getAttribute(attrEq[1]) === attrEq[2];
    const attrHas = selector.match(/^\[([a-zA-Z0-9_-]+)\]$/);
    if (attrHas) return el.attributes.has(attrHas[1]);
    return false;
  }

  const body = new MockElement("BODY");
  const documentElement = { lang: "en" };

  // Seed all static IDs and keypad buttons from index.html
  const idMatches = HTML_SOURCE.matchAll(/<([a-zA-Z0-9]+)([^>]*\bid="([^"]+)"[^>]*)>/g);
  for (const match of idMatches) {
    const tag = match[1], attrs = match[2], id = match[3];
    const el = new MockElement(tag, id);
    parseAttrs(el, attrs);
    body.appendChild(el);
  }
  const keypad = elementsById.get("keypad");
  if (keypad) {
    keypad.children = [];
    const btnMatches = HTML_SOURCE.slice(HTML_SOURCE.indexOf('id="keypad"'), HTML_SOURCE.indexOf('<div class="cabinet"')).matchAll(/<button([^>]*)>([^<]*)<\/button>/g);
    for (const bm of btnMatches) {
      const btn = new MockElement("BUTTON");
      parseAttrs(btn, bm[1]);
      btn._text = bm[2];
      if (btn.id) elementsById.set(btn.id, btn);
      keypad.appendChild(btn);
    }
  }

  class MockFormData {
    constructor(form) {
      this.map = new Map();
      for (const el of form.querySelectorAll("[name]")) {
        if (el.tagName === "SELECT" && !el.value) {
          const opt = el.children.find(o => o.selected) || el.children[0];
          this.map.set(el.getAttribute("name"), opt ? opt.value : "");
        } else {
          this.map.set(el.getAttribute("name"), el.value);
        }
      }
    }
    get(k) { return this.map.has(k) ? this.map.get(k) : null; }
  }

  const speechVoices = [];
  const speechSynthesis = {
    getVoices: () => speechVoices,
    cancel() {},
    speak(u) { spokenUtterance = u; },
    addEventListener() {}
  };
  class SpeechSynthesisUtterance {
    constructor(text) { this.text = text; this.lang = ""; this.rate = 1; this.voice = null; }
  }

  const document = {
    documentElement,
    body,
    getElementById: id => elementsById.get(id) || null,
    createElement: tag => new MockElement(tag),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchKeydown(key) {
      const ev = new MockEvent("keydown");
      ev.key = key;
      for (const fn of (docListeners.get("keydown") || [])) fn(ev);
    }
  };

  const window = {
    ATM_RUNTIME: { persistence },
    ATMLedger: Ledger,
    ATMi18n: I18n,
    document,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v))
    },
    speechSynthesis,
    SpeechSynthesisUtterance,
    print() { printCount++; },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };

  const activeTimers = new Set();
  const mockSetTimeout = (fn, ms) => {
    const handle = setTimeout(() => {
      activeTimers.delete(handle);
      fn();
    }, ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    activeTimers.add(handle);
    return handle;
  };
  const mockClearTimeout = handle => {
    activeTimers.delete(handle);
    clearTimeout(handle);
  };

  const context = vm.createContext({
    window,
    document,
    localStorage: window.localStorage,
    speechSynthesis,
    SpeechSynthesisUtterance,
    FormData: MockFormData,
    Event: MockEvent,
    Blob: class { constructor(parts) { this.parts = parts; } },
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL() {} },
    crypto: require("node:crypto").webcrypto,
    AbortSignal,
    fetch: fetchImpl,
    setTimeout: mockSetTimeout,
    clearTimeout: mockClearTimeout,
    requestAnimationFrame: fn => mockSetTimeout(fn, 0)
  });

  vm.runInContext(APP_SOURCE, context);
  const flush = () => new Promise(resolve => setTimeout(resolve, 25));
  const cleanup = () => {
    for (const handle of activeTimers) clearTimeout(handle);
    activeTimers.clear();
  };

  return {
    window,
    document,
    elementsById,
    speechVoices,
    getSpoken: () => spokenUtterance,
    getPrintCount: () => printCount,
    MockEvent,
    flush,
    cleanup
  };
}

test("EN and FR translation dictionaries have 100% key parity and no duplicate keys", () => {
  const enBlock = I18N_SOURCE.slice(I18N_SOURCE.indexOf("en: {"), I18N_SOURCE.indexOf("fr: {"));
  const frBlock = I18N_SOURCE.slice(I18N_SOURCE.indexOf("fr: {"));
  const extractKeys = block => [...block.matchAll(/^\s{6}([A-Za-z0-9_]+):/gm)].map(m => m[1]);
  const enKeys = extractKeys(enBlock);
  const frKeys = extractKeys(frBlock);

  assert.equal(new Set(enKeys).size, enKeys.length, "Duplicate keys found in i18n.en");
  assert.equal(new Set(frKeys).size, frKeys.length, "Duplicate keys found in i18n.fr");
  assert.deepEqual(enKeys.sort(), frKeys.sort(), "Mismatch between EN and FR translation keys");
});

test("static session mode requires demo PIN, enables End Session -> Card Collect -> PIN re-login, and supports keypad backspace & mid-string edits", async () => {
  const h = createDomHarness({ persistence: "session" });
  await h.flush();

  const screen = h.elementsById.get("screen");
  assert.match(screen.innerHTML, /Set up an account/);

  // Populate account setup form
  const inputs = screen.querySelectorAll("[name]");
  const nameInput = inputs.find(i => i.getAttribute("name") === "name");
  const openInput = inputs.find(i => i.getAttribute("name") === "opening");
  const pinInput = inputs.find(i => i.getAttribute("name") === "pin");

  assert.equal(openInput.value, "0.00");
  nameInput.value = "Checking";
  openInput.value = "500.00";
  pinInput.value = "654321";

  const form = screen.querySelector("form");
  form.requestSubmit();
  await h.flush();

  // Main menu shown and End session button is visible!
  assert.match(screen.innerHTML, /Please select a transaction/);
  const endBtn = h.elementsById.get("endButton");
  assert.equal(endBtn.hidden, false);

  // End session -> Take card -> Insert card -> PIN prompt
  endBtn.click();
  await h.flush();
  assert.match(screen.innerHTML, /Take your card/);
  screen.querySelector('[data-act="cardTaken"]').click();
  await h.flush();
  assert.match(screen.innerHTML, /Session ended/);
  screen.querySelector('[data-act="startSession"]').click();
  await h.flush();
  screen.querySelector('[data-act="insertCard"]').click();
  await h.flush();
  assert.match(screen.innerHTML, /Enter your PIN/);

  // Decimal button is disabled on PIN input, and cardSlot is disabled (card is already inserted)
  assert.equal(h.elementsById.get("keyDecimal").disabled, true);
  assert.equal(h.elementsById.get("cardSlot").disabled, true);

  // Enter PIN using keypad with mid-string insertion + backspace test
  const loginPinInput = screen.querySelector('[name="pin"]');
  loginPinInput.dispatchEvent(new h.MockEvent("focusin", { bubbles: true }));
  const press = k => h.elementsById.get("keypad").querySelector('[data-key="' + k + '"]').click();
  for (const d of ["6", "5", "9", "4", "3", "2", "1"]) press(d);
  // Move caret after "659" and press Backspace to delete "9" -> "654321"
  loginPinInput.setSelectionRange(3, 3);
  press("backspace");
  assert.equal(loginPinInput.value, "654321");
  press("enter");
  await h.flush();

  assert.match(screen.innerHTML, /Please select a transaction/);
});

test("hosted mode keeps display options enabled before PIN login, never leaks secret env names on 503, hydrates active sessions, and shows recovery view on 422", async () => {
  let authenticated = false;
  let ledgerStatus = 503;

  const h1 = createDomHarness({
    persistence: "server",
    fetchImpl: async (url, opts = {}) => {
      if (url === "/api/auth" && (!opts.method || opts.method === "GET"))
        return { ok: true, status: 200, json: async () => ({ authenticated }) };
      if (url === "/api/auth" && opts.method === "POST")
        return { ok: false, status: 503, json: async () => ({ error: "Authentication is not configured." }) };
      return { ok: false, status: ledgerStatus, json: async () => ({ error: "Corrupt" }) };
    }
  });
  await h1.flush();

  // Language, Large Text, and Contrast controls MUST NOT be disabled on Insert Card screen
  assert.equal(h1.elementsById.get("language").disabled, false);
  assert.equal(h1.elementsById.get("largeButton").disabled, false);
  assert.equal(h1.elementsById.get("contrastButton").disabled, false);

  // Switch to French before inserting card
  const langSelect = h1.elementsById.get("language");
  langSelect.value = "fr";
  langSelect.onchange({ target: langSelect });
  assert.match(h1.elementsById.get("screen").innerHTML, /Insérez votre carte/);
  assert.equal(h1.elementsById.get("keyClear").textContent, "Effacer");

  // Insert card and submit PIN against 503 server -> verify NO env variable names leak
  h1.elementsById.get("screen").querySelector('[data-act="insertCard"]').click();
  await h1.flush();
  const pinInput = h1.elementsById.get("screen").querySelector('[name="pin"]');
  pinInput.value = "123456";
  h1.elementsById.get("screen").querySelector("form").requestSubmit();
  await h1.flush();

  const html503 = h1.elementsById.get("screen").innerHTML;
  assert.doesNotMatch(html503, /ATM_PIN|ATM_SESSION_SECRET|UPSTASH_REDIS/);

  // Now simulate page refresh with active cookie + 422 corrupt ledger -> boots straight into Recovery UI!
  authenticated = true;
  ledgerStatus = 422;
  const h2 = createDomHarness({
    persistence: "server",
    fetchImpl: async url => {
      if (url === "/api/auth") return { ok: true, status: 200, json: async () => ({ authenticated: true }) };
      return { ok: false, status: 422, json: async () => ({ code: "STORAGE_CORRUPT" }) };
    }
  });
  await h2.flush();
  assert.match(h2.elementsById.get("screen").innerHTML, /Ledger needs recovery/);
  assert.ok(h2.elementsById.get("screen").querySelector('[data-act="exportRaw"]'));
});

test("Read aloud works when getVoices() initially returns empty array and Settings menu closes on Escape", async () => {
  const h = createDomHarness({ persistence: "session" });
  await h.flush();

  const readBtn = h.elementsById.get("readButton");
  readBtn.click();
  assert.equal(readBtn.getAttribute("aria-pressed"), "true");
  assert.ok(h.getSpoken());
  assert.equal(h.getSpoken().lang, "en-GB");

  const settings = h.elementsById.get("settingsMenu");
  settings.open = true;
  h.document.dispatchKeydown("Escape");
  assert.equal(settings.open, false);
});
