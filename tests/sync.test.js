// Server-sync regression tests. Run: node tests/sync.test.js
// Loads the real scripts from index.html against a fake server that mirrors api/data.php's version check.
const fs = require("fs"), path = require("path"), vm = require("vm");
const html = fs.readFileSync(process.argv[2] || path.join(__dirname, "..", "index.html"), "utf8");
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

let passed = 0, failed = 0;
const ok = (name, cond) => { if (cond) passed++; else { failed++; console.log("FAIL: " + name); } };

// Test entries use ids far above the sample data's, so "is it there?" can't be satisfied by a seed row.
const BASE = 90000;

function world() {
  const server = { version: 0, data: null, posts: 0, offline: false, loseReply: false, hold: null };
  const store = {};
  return { server, store, open: () => openPage(server, store) };
}

function openPage(server, store) {
  const handlers = {}, timers = [], els = {}, downloads = [];
  const el = () => ({ classList: { on: false, add() { this.on = true; }, remove() { this.on = false; }, toggle() {} }, innerHTML: "", textContent: "" });
  const ctx = {
    console, Blob,
    URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    localStorage: { getItem: k => k in store ? store[k] : null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    document: {
      visibilityState: "visible", querySelectorAll: () => [],
      getElementById: id => els[id] || (els[id] = el()),
      addEventListener: (n, f) => { handlers[n] = f; },
      createElement: () => ({ click() { downloads.push(this.download); } })
    },
    window: { addEventListener: (n, f) => { handlers[n] = f; }, matchMedia: () => ({ matches: false }) },
    setTimeout: f => { timers.push(f); return timers.length; },
    clearTimeout: () => { timers.length = 0; },
    fetch: async (url, o = {}) => {
      const res = (status, body) => ({ status, ok: status < 300, json: async () => body });
      if (server.offline) throw new Error("offline");
      const copy = v => v === null ? null : JSON.parse(JSON.stringify(v));
      if (o.method !== "POST") return res(200, { data: copy(server.data), version: server.version, me: "t@example.com" });
      server.posts++;
      const b = JSON.parse(o.body);
      if (server.hold) await server.hold;
      if (b.baseVersion !== server.version) return res(409, { error: "conflict", data: copy(server.data), version: server.version });
      server.data = b.data; server.version++;
      if (server.loseReply) { server.loseReply = false; throw new Error("reply lost"); }
      return res(200, { version: server.version });
    }
  };
  vm.createContext(ctx);
  scripts.forEach(s => vm.runInContext(s, ctx));
  vm.runInContext("render = () => {}; bindSettings = () => {}; switchTab = () => {};", ctx);
  const run = code => vm.runInContext(code, ctx);
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
  const settle = async () => { for (let i = 0; i < 3; i++) { await tick(); timers.splice(0).forEach(f => f()); } await tick(); };
  return {
    run, tick, settle, downloads,
    boot: async () => { await run("boot()"); await settle(); },
    hide: async () => { ctx.document.visibilityState = "hidden"; handlers.visibilitychange(); await tick(); ctx.document.visibilityState = "visible"; },
    add: id => run(`DB.ledger.push({ id: ${BASE + id}, date: "2026-12-27", description: "entry ${id}", amount: -1, status: "Cleared" }); save()`),
    has: id => run(`DB.ledger.some(e => e.id === ${BASE + id})`),
    banner: () => (els.syncBanner && els.syncBanner.classList.on) ? els.syncBannerInner.innerHTML : ""
  };
}
const onServer = (w, id) => w.server.data.ledger.some(e => e.id === BASE + id);
const dirty = w => w.store["safeToSpend.v1.dirty"] === "1";

(async () => {
  { // switching tabs with nothing to save must not write to the server
    const w = world(), p = w.open(); await p.boot();
    const posts = w.server.posts;
    await p.hide();
    ok("hiding an unchanged tab sends nothing", w.server.posts === posts);
    p.add(1); await p.settle();
    ok("edit after a tab switch saves", onServer(w, 1) && !p.banner() && !dirty(w));
  }
  { // hiding the tab before the debounce fires flushes and records the new version
    const w = world(), p = w.open(); await p.boot();
    p.add(1); await p.hide();
    ok("pending edit is flushed on hide", onServer(w, 1));
    p.add(2); await p.settle();
    ok("edit after a flush saves", onServer(w, 2) && !p.banner());
  }
  { // an edit made while a save is in flight stays unsaved until it is really sent
    const w = world(), p = w.open(); await p.boot();
    let release; w.server.hold = new Promise(r => { release = r; });
    p.add(1); await p.hide();
    p.add(2);
    w.server.hold = null; release(); await p.tick();
    ok("still marked unsaved after the first reply", dirty(w) && !onServer(w, 2));
    await p.settle();
    ok("second edit reaches the server", onServer(w, 2) && !dirty(w));
  }
  { // server accepted a save but the reply was lost
    const w = world(); let p = w.open(); await p.boot();
    w.server.loseReply = true;
    p.add(1); await p.settle();
    p = w.open(); await p.boot();
    ok("lost reply reconciles without a conflict", !p.banner() && !dirty(w));
    p.add(2); await p.settle();
    ok("saves normally afterwards", onServer(w, 2));
  }
  { // real conflict between two devices
    const w = world(), a = w.open(); await a.boot();
    const b = openPage(w.server, {}); await b.boot();
    b.add(100); await b.settle();
    a.add(1); await a.settle();
    ok("conflict does not overwrite the other device", onServer(w, 100) && !onServer(w, 1));
    ok("conflict offers a way out", a.banner().includes("takeServerCopy()"));
    a.run("typeof takeServerCopy === 'function' && takeServerCopy()");
    ok("local copy is downloaded and kept", a.downloads.length === 1 && (w.store["safeToSpend.v1.conflict"] || "").includes("entry 1"));
    ok("latest copy is loaded", a.has(100) && !a.has(1) && !dirty(w));
    a.add(2); await a.settle();
    ok("saving works again", onServer(w, 2) && onServer(w, 100) && !a.banner());
  }
  { // offline load must not turn an old copy into one that can overwrite newer data
    const w = world(); let a = w.open(); await a.boot();
    const b = openPage(w.server, {}); await b.boot();
    b.add(100); await b.settle();
    w.server.offline = true;
    a = w.open(); await a.boot(); a.add(1); await a.settle();
    w.server.offline = false;
    a = w.open(); await a.boot();
    ok("offline edit does not overwrite the other device", onServer(w, 100));
    ok("offline edit is kept and flagged", a.has(1) && a.banner().includes("takeServerCopy()"));
  }
  console.log(`ok ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
