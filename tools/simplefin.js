#!/usr/bin/env node
// Read balances and transactions from SimpleFIN Bridge (read-only access). Needs Node 18+, no packages.
//   node tools/simplefin.js connect                      once: paste a setup token
//   node tools/simplefin.js pull                         list every connected account
//   node tools/simplefin.js pull --ledger backup.json    also compare balances with your ledger
// The access link and the downloaded data stay in your home folder, never in this repo.
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), vm = require("vm"), readline = require("readline");

// The Bridge warns above 45 days per request and allows about 24 requests a day.
const WINDOW = 44 * 86400;
const MAX_WINDOWS = 6;

function dirs() {
  return {
    config: path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "safe-to-spend"),
    data: path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "safe-to-spend")
  };
}
function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
// Tokens and access links are only ever sent to SimpleFIN over https.
function simplefinUrl(s) {
  let u;
  try { u = new URL(s); } catch { throw new Error("that is not a SimpleFIN token or link"); } // never echo it
  if (u.protocol !== "https:" || !(u.hostname === "simplefin.org" || u.hostname.endsWith(".simplefin.org"))) {
    throw new Error("not a SimpleFIN https address: " + u.hostname);
  }
  return u;
}

// A setup token is a base64 claim address that works once. Claiming it returns the lasting access link.
async function claim(token) {
  let url = simplefinUrl(Buffer.from(token.trim(), "base64").toString("utf8").trim());
  for (let hop = 0; hop < 3; hop++) {
    const res = await fetch(url, { method: "POST", redirect: "manual" });
    if ([301, 302, 307, 308].includes(res.status)) { url = simplefinUrl(new URL(res.headers.get("location"), url)); continue; }
    if (res.status === 403) throw new Error("token unknown or already used. If you didn't use it, disable it on the Bridge and make a new one.");
    if (!res.ok) throw new Error("claim failed with HTTP " + res.status);
    const access = (await res.text()).trim();
    simplefinUrl(access);
    return access;
  }
  throw new Error("too many redirects");
}

async function fetchAccounts(access, sinceEpoch, endEpoch) {
  const u = simplefinUrl(access);
  const auth = Buffer.from(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password)).toString("base64");
  u.username = ""; u.password = "";
  u.pathname = u.pathname.replace(/\/$/, "") + "/accounts";
  u.searchParams.set("version", "2");
  u.searchParams.set("pending", "1");
  u.searchParams.set("start-date", String(sinceEpoch));
  if (endEpoch) u.searchParams.set("end-date", String(endEpoch));
  const res = await fetch(u, { headers: { Authorization: "Basic " + auth } });
  if (res.status === 403) throw new Error("access refused (revoked?). Make a new setup token and run connect again.");
  if (res.status === 402) throw new Error("SimpleFIN says payment is required: check your subscription.");
  if (!res.ok) throw new Error("SimpleFIN returned HTTP " + res.status);
  return res.json();
}

// Longer histories are fetched one window at a time and stitched together by transaction id.
async function fetchHistory(access, since, now) {
  let all = null;
  for (let start = since; start < now; start += WINDOW) {
    const data = await fetchAccounts(access, start, start + WINDOW < now ? start + WINDOW : null);
    if (!all) { all = data; continue; }
    for (const a of data.accounts) {
      const have = all.accounts.find(x => x.id === a.id && x.conn_id === a.conn_id);
      if (!have) { all.accounts.push(a); continue; }
      have.balance = a.balance; have["balance-date"] = a["balance-date"]; // the last window is the current one
      const seen = new Set((have.transactions || []).map(t => t.id));
      have.transactions = [...(have.transactions || []), ...(a.transactions || []).filter(t => !seen.has(t.id))];
    }
    for (const key of ["errlist", "errors"]) {
      const known = new Set((all[key] || []).map(e => JSON.stringify(e)));
      all[key] = [...(all[key] || []), ...(data[key] || []).filter(e => !known.has(JSON.stringify(e)))];
    }
  }
  return all;
}

function loadEngine() {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(html.match(/<script>([\s\S]*?)<\/script>/)[1] + ";this.STS = STS;", ctx);
  return ctx.STS;
}

// Compare what the bank says with what the app calculates. `map` is { simplefinAccountId: ledger name }.
// SimpleFIN counts money owed as negative; the ledger stores what a card owes as positive.
function compare(STS, db, accounts, map) {
  const rows = [], covered = new Set();
  for (const a of accounts) {
    const name = map[a.id];
    if (!name) continue;
    const account = db.accounts.find(x => x.name === name), card = db.cards.find(x => x.name === name);
    if (!account && !card) { rows.push({ name, missing: true }); continue; }
    covered.add(name);
    const app = account ? STS.accountBalanceNow(db, account) : STS.cardOwedNow(db, card);
    const bank = STS.r2(account ? +a.balance : -a.balance);
    rows.push({ name, kind: account ? "account" : "card", bank, app, diff: STS.r2(bank - app) });
  }
  const uncovered = [
    ...db.accounts.filter(x => !covered.has(x.name) && STS.accountBalanceNow(db, x)).map(x => x.name),
    ...db.cards.filter(x => !covered.has(x.name) && STS.cardOwedNow(db, x)).map(x => x.name)
  ];
  return { rows, uncovered };
}

function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.resolve(fs.readFileSync(0, "utf8"));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise(resolve => {
    rl.question(question, answer => { rl.close(); process.stdout.write("\n"); resolve(answer); });
    rl._writeToOutput = () => {}; // don't show the token as it is pasted
  });
}

const day = epoch => new Date(epoch * 1000).toLocaleDateString("sv-SE"); // local YYYY-MM-DD
const money = v => (+v).toFixed(2).padStart(11);

async function main(argv) {
  const [command, ...rest] = argv;
  const option = name => { const i = rest.indexOf(name); return i < 0 ? null : rest[i + 1]; };
  const accessFile = path.join(dirs().config, "simplefin-access");

  if (command === "connect") {
    const token = await askHidden("Paste the SimpleFIN setup token (it stays hidden), then press Enter: ");
    writePrivate(accessFile, await claim(token));
    console.log("Connected. Access link saved to " + accessFile + " (readable only by you).");
    return;
  }

  if (command === "pull") {
    if (!fs.existsSync(accessFile)) throw new Error("not connected yet: run  node tools/simplefin.js connect");
    const now = Math.floor(Date.now() / 1000);
    const since = option("--since") ? Math.floor(Date.parse(option("--since") + "T00:00:00Z") / 1000) : now - WINDOW;
    if (!Number.isFinite(since) || since >= now) throw new Error("--since needs a past date like 2026-10-01");
    if (now - since > MAX_WINDOWS * WINDOW) throw new Error("--since can reach back " + (MAX_WINDOWS * 44) + " days at most");
    const data = await fetchHistory(fs.readFileSync(accessFile, "utf8").trim(), since, now);
    const out = path.join(dirs().data, "simplefin-latest.json");
    writePrivate(out, JSON.stringify(data, null, 2));

    for (const e of data.errlist || []) console.log("SimpleFIN says: " + e.msg);
    for (const e of data.errors || []) console.log("SimpleFIN says: " + e);
    const bankName = a => ((data.connections || []).find(c => c.conn_id === a.conn_id) || {}).name || "?";
    console.log("\n    balance  as of       txns  bank / account  [id]");
    for (const a of data.accounts) {
      console.log(`${money(a.balance)}  ${day(a["balance-date"])}  ${String((a.transactions || []).length).padStart(4)}  ${bankName(a)} / ${a.name}  [${a.id}]`);
    }
    console.log("\nSaved to " + out);

    const ledger = option("--ledger");
    if (!ledger) return;
    const mapFile = path.join(dirs().config, "accounts.json");
    if (!fs.existsSync(mapFile)) {
      console.log('\nTo compare, list which account is which in ' + mapFile + ' as { "id": "ledger name", ... }');
      return;
    }
    const { rows, uncovered } = compare(loadEngine(), JSON.parse(fs.readFileSync(ledger, "utf8")), data.accounts, JSON.parse(fs.readFileSync(mapFile, "utf8")));
    console.log("\n       bank     ledger  difference");
    for (const r of rows) console.log(r.missing ? `  no ledger account or card named "${r.name}"` : `${money(r.bank)}${money(r.app)}${money(r.diff)}  ${r.name}`);
    if (uncovered.length) console.log("\nNot checked against a bank: " + uncovered.join(", "));
    return;
  }

  console.log("usage: node tools/simplefin.js connect | pull [--since YYYY-MM-DD] [--ledger backup.json]");
}

module.exports = { claim, fetchAccounts, fetchHistory, compare, loadEngine, main };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error("Error: " + e.message); process.exit(1); });
