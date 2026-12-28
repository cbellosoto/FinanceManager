#!/usr/bin/env node
// Read balances and transactions from SimpleFIN Bridge (read-only access). Needs Node 18+, no packages.
//   node tools/simplefin.js connect                      once: paste a setup token
//   node tools/simplefin.js pull                         list every connected account
//   node tools/simplefin.js pull --ledger backup.json    also compare balances with your ledger
//   node tools/simplefin.js import --ledger backup.json  write a copy of the ledger with bank activity added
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

// Banks often stamp a date-only transaction just after midnight US Eastern or Central, so read the UTC
// calendar date; local time would move it to the previous day further west.
const txnDay = epoch => new Date(epoch * 1000).toISOString().slice(0, 10);
const daysApart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
const PAYMENT = /payment|pymt|\bpmt\b|autopay|directpay|thank you/i;
const BOUNCED = /returned payment|payment returned|payment reversal/i;
const OWN_TRANSFER = /\btransfer (to|from) (checking|savings|money market)\b/i;
const REBALANCED = /rebalance: not verified/; // old scheduled rows that were set aside, not deleted

// Fold bank activity into a ledger, then make each connected balance equal the bank's. Safe to repeat:
// every row taken from the bank remembers its transaction id.
function merge(STS, db, accounts, map) {
  const today = STS.asOf(db);
  const known = new Set(db.ledger.map(e => e.bankId).filter(Boolean));
  let id = Math.max(db.nextId || 1, ...db.ledger.map(e => +e.id + 1));
  const report = [], targets = [];
  for (const a of accounts) {
    const name = map[a.id];
    if (!name) continue;
    const card = db.cards.find(x => x.name === name), account = db.accounts.find(x => x.name === name);
    if (!card && !account) { report.push({ name, missing: true }); continue; }
    const r = { name, added: [], confirmed: [], had: 0, pending: 0 };
    const txns = (a.transactions || []).map(t => ({ t, date: txnDay(t.transacted_at || t.posted) })).sort((x, y) => x.date.localeCompare(y.date));
    for (const { t, date } of txns) {
      if (t.pending || !t.posted) { r.pending++; continue; }
      const key = a.id + ":" + t.id;
      if (known.has(key)) { r.had++; continue; }
      const amount = STS.r2(+t.amount);
      if (!amount) continue; // e.g. monthly "interest charge 0.00" lines
      const text = t.description + " " + (t.payee || "");
      // a bounced payment is that payment in reverse, not a purchase
      const payment = !!card && (amount > 0 ? PAYMENT.test(text) : BOUNCED.test(text));
      const want = payment ? -amount : amount;
      const fits = e => !e.bankId && (e.status !== "Void" || REBALANCED.test(e.notes)) &&
        (card ? e.cardName === name && (e.type === "card_payment") === payment : e.source === name || e.dest === name) &&
        Math.abs(e.amount - want) < 0.005 && daysApart(e.date, date) <= (payment ? 10 : 5);
      const rank = e => ["Cleared", "Pending", "Void"].indexOf(e.status);
      const match = db.ledger.filter(fits).sort((x, y) => rank(x) - rank(y) || daysApart(x.date, date) - daysApart(y.date, date))[0];
      if (match) {
        match.bankId = key;
        if (match.status === "Cleared") { r.had++; continue; }
        // a bill that also pays down a debt is two rows; confirm both
        const pair = match.recurringId ? db.ledger.filter(e => e !== match && e.recurringId === match.recurringId && e.date === match.date && !e.cashImpact) : [];
        for (const e of [match, ...pair]) { e.status = "Cleared"; e.date = date; e.notes = "confirmed by bank"; }
        r.confirmed.push(match);
        continue;
      }
      const row = { id: id++, date, description: t.payee || t.description, category: "", source: "", dest: "", payMethod: "", cardName: "",
        mandatory: false, status: "Cleared", inSTS: !payment, recurringId: "", notes: "bank: " + t.description, bankId: key };
      if (payment) Object.assign(row, { type: "card_payment", amount: want, source: card.payFrom || "", dest: name, cardName: name, payMethod: "ACH", cashImpact: true, category: "Transfer" });
      else if (card) Object.assign(row, { type: amount > 0 ? "refund" : "card_purchase", amount, dest: name, cardName: name, payMethod: "Card", cashImpact: false });
      else Object.assign(row, { type: amount > 0 ? "income" : "cash_expense", amount, [amount > 0 ? "dest" : "source"]: name, payMethod: amount > 0 ? "ACH" : "Debit", cashImpact: true });
      if (account && OWN_TRANSFER.test(text)) row.category = "Transfer";
      db.ledger.push(row);
      r.added.push(row);
      // a charge for a bill that pays down a debt, with no scheduled row to confirm, still pays the debt
      const bill = card && amount < 0 && db.recurring.find(b => b.payDownDebt && b.payMethod === name && Math.abs(b.amount + amount) < 0.005);
      if (bill) {
        Object.assign(row, { type: "recurring", recurringId: bill.id, description: bill.name });
        db.ledger.push({ id: id++, ...STS.debtPaydownEvent(bill, date), status: "Cleared" });
      }
    }
    report.push(r);
    targets.push({ a, r, card, account });
  }
  db.nextId = id;
  // Balances last, so a payment added for one account is already there when another is anchored.
  for (const { a, r, card, account } of targets) {
    const asOf = day(a["balance-date"]);
    if (daysApart(asOf, today) > 3) { r.stale = asOf; continue; } // don't overwrite with an old figure
    const target = card || account;
    target.reconciledThrough = today;
    target.balance = 0;
    const activity = card ? STS.cardOwedNow(db, card) : STS.accountBalanceNow(db, account);
    target.balance = STS.r2((card ? -a.balance : +a.balance) - activity); // today's rows are inside the bank figure
  }
  return report;
}

function printMerge(report) {
  for (const r of report) {
    if (r.missing) { console.log(`  no ledger account or card named "${r.name}"`); continue; }
    console.log(`\n${r.name}: ${r.added.length} added, ${r.confirmed.length} scheduled items confirmed, ${r.had} already there, ${r.pending} still pending at the bank`);
    for (const e of r.confirmed) console.log(`  confirmed ${e.date} ${money(e.amount)}  ${e.description}`);
    if (r.stale) console.log(`  balance NOT updated: the bank's figure is from ${r.stale}. Reconnect on the Bridge.`);
  }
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

  if (command === "pull" || command === "import") {
    if (command === "import" && !option("--ledger")) throw new Error("import needs --ledger with a fresh export from the app");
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
    if (command === "import") {
      if (!fs.existsSync(mapFile)) throw new Error("say which account is which in " + mapFile + " first");
      const STS = loadEngine(), db = JSON.parse(fs.readFileSync(ledger, "utf8"));
      const before = STS.computeAll(db).sts;
      printMerge(merge(STS, db, data.accounts, JSON.parse(fs.readFileSync(mapFile, "utf8"))));
      const stamp = new Date().toLocaleString("sv-SE").replace(" ", "-").replace(/:/g, "").slice(0, 15);
      const target = option("--out") || path.join(path.dirname(path.resolve(ledger)), `safe-to-spend-simplefin-${stamp}.json`);
      fs.writeFileSync(target, JSON.stringify(db, null, 2), { flag: "wx", mode: 0o600 }); // never overwrites
      console.log(`\nSafe to Spend: ${before.toFixed(2)} before, ${STS.computeAll(db).sts.toFixed(2)} after`);
      console.log("Wrote " + target + "\nReview it, then load it in the app with Backup > Import from JSON.");
      return;
    }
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

  console.log("usage: node tools/simplefin.js connect | pull [--since YYYY-MM-DD] [--ledger backup.json] | import --ledger backup.json [--since YYYY-MM-DD]");
}

module.exports = { claim, fetchAccounts, fetchHistory, compare, merge, loadEngine, main };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error("Error: " + e.message); process.exit(1); });
