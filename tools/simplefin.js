#!/usr/bin/env node
// Gather bank activity into a copy of your ledger. Needs Node 18+, no packages.
//   node tools/simplefin.js connect                      once: paste a SimpleFIN setup token (read-only access)
//   node tools/simplefin.js pull                         list every account SimpleFIN can see
//   node tools/simplefin.js pull --ledger backup.json    also compare balances with your ledger
//   node tools/simplefin.js import --ledger backup.json [--csv file]...   write a copy with activity added
//   node tools/simplefin.js gather --folder DIR          same, using the newest export and every CSV in DIR
//   (import and gather take --balance "Name=1234.56" for accounts with no feed, and --robinhood card.json;
//    gather picks up robinhood-card.json from the folder)
//   node tools/simplefin.js bills --ledger backup.json [--days 45] [--json]   what is due, and what runs short
// The access link, your account map, your rules and the downloaded data stay in your home folder, never in this repo.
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

const ruleFits = (rule, text, amount) => new RegExp(rule.match, "i").test(text) && (rule.amount == null || Math.abs(Math.abs(amount) - rule.amount) < 0.005);
const nearest = (rows, date) => rows.sort((x, y) => daysApart(x.date, date) - daysApart(y.date, date))[0];

// A returned payment you recorded yourself, which the bank hasn't listed yet. Its balance can't include it.
function unpostedReversal(db, card, today) {
  const back = db.ledger.filter(e => e.type === "card_payment" && e.cardName === card && e.amount > 0 && e.status === "Cleared");
  return back.find(e => !e.bankId && daysApart(e.date, today) <= 45 &&
    !back.some(x => x.bankId && Math.abs(x.amount - e.amount) < 0.005 && daysApart(x.date, e.date) <= 30));
}

// Fold bank activity into a ledger, then make each reported balance equal the bank's. Safe to repeat:
// every row taken from a bank remembers its transaction id.
// rules.payments: [{ match, amount?, card }] names a card payment the card itself can't report.
// rules.bills:    [{ match, amount?, bill }] ties a debit or deposit to a recurring bill or paycheck.
function merge(STS, db, accounts, map, rules = {}) {
  const today = STS.asOf(db);
  const known = new Set(db.ledger.flatMap(e => [e.bankId, e.paidKey]).filter(Boolean));
  let id = Math.max(db.nextId || 1, ...db.ledger.map(e => +e.id + 1));
  const report = [], targets = [];
  // cards first, so their payments are there when the paying account is read
  const isCard = a => db.cards.some(c => c.name === map[a.id]);
  for (const a of [...accounts].sort((x, y) => isCard(y) - isCard(x))) {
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
      known.add(key); // two files can overlap
      const amount = STS.r2(+t.amount);
      if (!amount) continue; // e.g. monthly "interest charge 0.00" lines
      const text = t.description + " " + (t.payee || "");
      // a bounced payment is that payment in reverse, not a purchase
      const payment = !!card && (amount > 0 ? PAYMENT.test(text) : BOUNCED.test(text));
      const want = payment ? -amount : amount;
      if (account && amount < 0) { // money leaving for a card payment the card already reported
        const paid = nearest(db.ledger.filter(e => e.type === "card_payment" && e.cashImpact && e.status === "Cleared" && e.source === name && e.bankId && !e.paidKey &&
          Math.abs(e.amount - amount) < 0.005 && daysApart(e.date, date) <= 6), date);
        if (paid) { paid.paidKey = key; r.had++; continue; }
      }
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
      const billRule = account && (rules.bills || []).find(x => ruleFits(x, text, amount));
      if (billRule) { // the scheduled row may be days off, or (for pay) a different amount
        const due = nearest(db.ledger.filter(e => !e.bankId && e.recurringId === billRule.bill && e.cashImpact && Math.sign(e.amount) === Math.sign(amount) &&
          (e.status === "Pending" || (e.status === "Void" && REBALANCED.test(e.notes))) &&
          STS.daysBetween(e.date, date) >= -5 && STS.daysBetween(e.date, date) <= 15), date);
        if (due) {
          Object.assign(due, { bankId: key, status: "Cleared", date, amount, notes: "confirmed by bank", [amount > 0 ? "dest" : "source"]: name });
          r.confirmed.push(due);
          continue;
        }
      }
      const row = { id: id++, date, description: t.payee || t.description, category: "", source: "", dest: "", payMethod: "", cardName: "",
        mandatory: false, status: "Cleared", inSTS: !payment, recurringId: "", notes: "bank: " + t.description, bankId: key };
      if (payment) Object.assign(row, { type: "card_payment", amount: want, source: card.payFrom || "", dest: name, cardName: name, payMethod: "ACH", cashImpact: true, category: "Transfer" });
      else if (card) Object.assign(row, { type: amount > 0 ? "refund" : "card_purchase", amount, dest: name, cardName: name, payMethod: "Card", cashImpact: false });
      else Object.assign(row, { type: amount > 0 ? "income" : "cash_expense", amount, [amount > 0 ? "dest" : "source"]: name, payMethod: amount > 0 ? "ACH" : "Debit", cashImpact: true });
      if (account && OWN_TRANSFER.test(text)) row.category = "Transfer";
      const toCard = account && amount < 0 && (rules.payments || []).find(x => ruleFits(x, text, amount));
      if (toCard) Object.assign(row, { type: "card_payment", description: toCard.card + " payment", dest: toCard.card, cardName: toCard.card, payMethod: "ACH", category: "Transfer", inSTS: false });
      const billed = billRule && db.recurring.find(b => b.id === billRule.bill);
      if (billed) Object.assign(row, { type: amount > 0 ? "income" : "recurring", recurringId: billed.id, description: billed.name, category: billed.category || row.category });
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
    if (a.balance == null) continue; // a file with history only: the ledger's own balance stands
    const asOf = day(a["balance-date"]);
    if (daysApart(asOf, today) > (a.maxAge || 3)) { r.stale = asOf; continue; } // don't overwrite with an old figure
    const held = card && a.kind !== "manual" && unpostedReversal(db, card.name, today); // a typed balance still wins
    if (held) { r.held = { date: held.date, amount: held.amount, bank: STS.r2(-a.balance), ledger: STS.cardOwedNow(db, card) }; continue; }
    const target = card || account;
    target.reconciledThrough = today;
    target.balance = 0;
    const activity = card ? STS.cardOwedNow(db, card) : STS.accountBalanceNow(db, account);
    target.balance = STS.r2((card ? -a.balance : +a.balance) - activity); // today's rows are inside the bank figure
    r.set = true;
  }
  return report;
}

// Banks SimpleFIN can't reach: the CSV they let you download. Returns a feed shaped like SimpleFIN's.
function csvFeed(STS, text) {
  const [head, ...body] = STS.parseCSV(text.replace(/^\uFEFF/, ""));
  const rows = body.map(x => Object.fromEntries(head.map((k, i) => [k.trim(), (x[i] || "").trim()])));
  const has = (...names) => names.every(n => head.map(h => h.trim()).includes(n));
  const num = v => +String(v).replace(/[$,]/g, "");
  const noon = d => Date.parse(d + "T12:00:00Z") / 1000;
  const seen = new Map();
  const unique = key => { const n = (seen.get(key) || 0) + 1; seen.set(key, n); return n > 1 ? key + "#" + n : key; };
  const tx = (id, date, amount, description) => ({ id, posted: noon(date), amount: String(amount), description, payee: description });

  if (has("Date", "Description", "Current balance")) { // SoFi
    const posted = rows.filter(x => x.Status === "Posted");
    const newest = posted.reduce((best, x) => (!best || x.Date > best.Date ? x : best), null); // file is newest first
    return { kind: "sofi", id: "csv-sofi", balance: newest && String(num(newest["Current balance"])), "balance-date": newest && noon(newest.Date), maxAge: 7,
      from: posted.reduce((min, x) => (x.Date < min ? x.Date : min), "9999"),
      transactions: posted.map(x => tx(unique([x.Date, x.Amount, x["Current balance"]].join("|")), x.Date, num(x.Amount), x.Description)) };
  }
  if (has("Date", "Amount", "Merchant", "Card Last Four")) { // Coinbase card
    return { kind: "coinbase", id: "csv-coinbase", transactions: rows.filter(x => x.Status === "SETTLED").map(x =>
      tx(unique([x.Date, x.Type, x.Amount, x.Merchant].join("|")), x.Date, x.Type === "PURCHASE" ? -num(x.Amount) : num(x.Amount), x.Type === "PAYMENT" ? "Payment" : x.Merchant)) };
  }
  if (has("Date", "Name", "Gross", "Balance Impact")) { // PayPal: only what was bought on PayPal's credit line
    const iso = d => d.slice(6) + "-" + d.slice(0, 2) + "-" + d.slice(3, 5);
    const onCredit = new Set(rows.filter(x => x.Type === "PayPal Buyer Credit Payment Funding").map(x => x["Reference Txn ID"]));
    const paidBack = rows.filter(x => x.Type === "General Buyer Credit Payment").map(x => x.Date + "|" + -num(x.Gross));
    const wanted = rows.filter(x => x.Status === "Completed" && ((onCredit.has(x["Transaction ID"]) && num(x.Gross) < 0) ||
      (x.Type === "Payment Refund" && paidBack.includes(x.Date + "|" + num(x.Gross)))));
    return { kind: "paypal", id: "csv-paypalcredit", transactions: wanted.map(x => tx(x["Transaction ID"], iso(x.Date), num(x.Gross), x.Name)) };
  }
  throw new Error("unknown CSV layout (SoFi, Coinbase card and PayPal are understood)");
}

const CARD_FILE = "robinhood-card.json";

// The inputs waiting in a folder: your newest app export and every bank CSV.
function folderInputs(dir, anyAge) {
  const files = ext => fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith(ext) && !f.startsWith("safe-to-spend-ready-") && f !== CARD_FILE).map(f => path.join(dir, f));
  const [ledger] = files(".json").sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  if (!ledger) throw new Error("no app export in " + dir + ": in the app use Backup > Export, and put that file there");
  const age = (Date.now() - fs.statSync(ledger).mtimeMs) / 86400000;
  if (age > 2 && !anyAge) { // loading the result replaces what is in the app
    throw new Error(`the newest export is ${Math.floor(age)} days old. Loading a copy built on it would undo anything you changed in the app since. Export again (or pass --old-export).`);
  }
  const card = path.join(dir, CARD_FILE);
  return { ledger, csv: files(".csv").sort(), robinhood: fs.existsSync(card) ? card : null };
}

// The Robinhood card: what its MCP server answered, saved as it came (see tools/hermes-robinhood.py).
function robinhoodFeed(saved) {
  if (saved.source !== "robinhood-card" || !Array.isArray(saved.transactions)) throw new Error("not a Robinhood card file");
  const noon = d => Date.parse(d + "T12:00:00Z") / 1000;
  return { kind: "robinhood", id: "robinhood-card", balance: saved.balance == null ? null : String(-saved.balance), "balance-date": saved.fetchedAt,
    transactions: saved.transactions.filter(t => t.status !== "DECLINED").map(t => ({ // charges arrive positive
      id: t.id, posted: noon(t.date.slice(0, 10)), pending: t.status === "PENDING", amount: String(-t.amount), description: t.description, payee: t.merchant })) };
}

// Payments a card says it received that never left the paying account: usually a bounced autopay.
function missingDebits(STS, db, feed, name) {
  if (!feed.from) return [];
  const rows = db.ledger.filter(e => e.type === "card_payment" && e.cashImpact && e.status === "Cleared" && e.source === name);
  const reversed = e => rows.some(x => x.cardName === e.cardName && Math.abs(x.amount + e.amount) < 0.005 && daysApart(x.date, e.date) <= 10);
  // give a recent payment time to show up, and don't judge days the file doesn't reach
  const recent = STS.addDays(STS.asOf(db), -3), covered = feed["balance-date"] ? STS.addDays(day(feed["balance-date"]), -1) : recent;
  const until = covered < recent ? covered : recent;
  return rows.filter(e => e.amount < 0 && e.date >= feed.from && e.date <= until && e.bankId && !e.paidKey && !e.bankId.startsWith(feed.id + ":") && !reversed(e));
}

// Balances you read off the bank yourself, as "Name=1234.56" (for a card: what you owe).
function manualFeeds(db, entries) {
  return entries.map(entry => {
    const [, name, value] = /^(.+?)=\$?(-?[\d,]+(?:\.\d+)?)$/.exec(entry || "") || [];
    const card = db.cards.some(c => c.name === name);
    if (!name || !(card || db.accounts.some(a => a.name === name))) throw new Error(`--balance needs "Name=amount" with a name from the ledger, not "${entry}"`);
    const amount = +value.replace(/,/g, "");
    return { kind: "manual", name, id: "manual:" + name, balance: String(card ? -amount : amount), "balance-date": Math.floor(Date.now() / 1000), transactions: [] };
  });
}

// What leaves or enters your spending accounts in the coming days, and where each one runs short.
function forecast(STS, db, days) {
  const today = STS.asOf(db), end = STS.addDays(today, days);
  const scheduled = db.ledger.filter(e => e.cashImpact && e.status === "Pending" && e.date <= end);
  const unscheduled = STS.missingRecurring(db, today, days).flatMap(m => STS.instanceEvents(db, m.template, m.date)).filter(e => e.cashImpact);
  const items = [...scheduled, ...unscheduled].map(e => ({ id: (e.recurringId || e.cardName || "row" + e.id) + ":" + e.date, date: e.date, amount: e.amount, account: e.amount < 0 ? e.source : e.dest, name: e.description,
    kind: e.type === "card_payment" ? "card payment" : e.amount > 0 ? "income" : "bill", overdue: e.date < today }))
    .sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const accounts = db.accounts.filter(a => a.spendable).map(a => {
    let balance = STS.accountBalanceNow(db, a), lowest = balance, lowestDate = today, firstShort = balance < 0 ? today : null;
    const now = balance;
    for (const i of items.filter(i => i.account === a.name)) {
      balance = STS.r2(balance + i.amount);
      if (balance < 0 && !firstShort) firstShort = i.date < today ? today : i.date;
      if (balance < lowest) { lowest = balance; lowestDate = i.date; }
    }
    return { name: a.name, balance: now, lowest, lowestDate, firstShort };
  });
  const unpaid = db.cards.map(c => ({ card: c.name, amount: STS.cardUnfunded(db, c) })).filter(x => x.amount > 0);
  return { today, days, safeToSpend: STS.computeAll(db).sts, items, accounts, unpaid };
}

function printBalances(STS, db, fresh) {
  const line = (name, amount) => console.log(`  ${fresh.has(name) ? "*" : " "}${money(amount)}  ${name}`);
  console.log("\nBalances in the copy (* = updated in this run; check the others)");
  for (const a of db.accounts) line(a.name, STS.accountBalanceNow(db, a));
  console.log("  owed on cards and debts");
  for (const c of db.cards) line(c.name, STS.cardOwedNow(db, c));
}

function printForecast(f) {
  console.log(`Due in the next ${f.days} days`);
  for (const i of f.items) console.log(`  ${i.date}${money(i.amount)}  ${String(i.account).padEnd(18)} ${i.name}${i.overdue ? "  (overdue)" : ""}`);
  console.log("");
  for (const a of f.accounts) console.log(`${a.name}: ${a.balance.toFixed(2)} now` + (a.firstShort ? `, short from ${a.firstShort}, lowest ${a.lowest.toFixed(2)} on ${a.lowestDate}` : ", stays above zero"));
  if (f.unpaid.length) console.log("Owed with no payment scheduled: " + f.unpaid.map(x => `${x.card} ${x.amount.toFixed(2)}`).join(", "));
  console.log("Safe to Spend: " + f.safeToSpend.toFixed(2));
}

function printMerge(report) {
  for (const r of report) {
    if (r.missing) { console.log(`  no ledger account or card named "${r.name}"`); continue; }
    console.log(`\n${r.name}: ${r.added.length} added, ${r.confirmed.length} scheduled items confirmed, ${r.had} already there, ${r.pending} still pending at the bank`);
    for (const e of r.confirmed) console.log(`  confirmed ${e.date} ${money(e.amount)}  ${e.description}`);
    if (r.stale) console.log(`  balance NOT updated: the bank's figure is from ${r.stale}. Reconnect on the Bridge.`);
    if (r.held) console.log(`  balance NOT updated: your ledger has a returned payment of ${r.held.amount.toFixed(2)} on ${r.held.date} that the bank has not posted.\n` +
      `  The bank says ${r.held.bank.toFixed(2)}, your ledger says ${r.held.ledger.toFixed(2)}. If it did not bounce after all, delete that row in the app.`);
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
  let [command, ...rest] = argv;
  const option = name => { const i = rest.indexOf(name); return i < 0 ? null : rest[i + 1]; };
  const accessFile = path.join(dirs().config, "simplefin-access");

  if (command === "connect") {
    const token = await askHidden("Paste the SimpleFIN setup token (it stays hidden), then press Enter: ");
    writePrivate(accessFile, await claim(token));
    console.log("Connected. Access link saved to " + accessFile + " (readable only by you).");
    return;
  }

  const settings = name => { const f = path.join(dirs().config, name); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null; };
  const rules = settings("rules.json") || {};
  if (rules.timezone) process.env.TZ = rules.timezone; // dates follow you, not the machine's clock
  let ledger = option("--ledger");
  let csvFiles = rest.flatMap((a, i) => (a === "--csv" ? [rest[i + 1]] : []));
  let target = option("--out");
  let robinhood = option("--robinhood");
  const stamp = new Date().toLocaleString("sv-SE").replace(" ", "-").replace(/:/g, "").slice(0, 17);
  const folder = option("--folder");
  if (command === "gather") {
    if (!folder) throw new Error("gather needs --folder");
    const found = folderInputs(folder, rest.includes("--old-export"));
    ({ ledger, csv: csvFiles } = found);
    robinhood = robinhood || found.robinhood;
    target = target || path.join(folder, `safe-to-spend-ready-${stamp}.json`);
    const bankFiles = [...csvFiles, ...(robinhood ? [robinhood] : [])];
    console.log("Ledger: " + path.basename(ledger) + (bankFiles.length ? "\nBank files: " + bankFiles.map(f => path.basename(f)).join(", ") : ""));
    command = "import";
  }

  if (command === "bills") {
    if (!ledger) throw new Error("bills needs --ledger");
    const days = +(option("--days") || 45);
    const f = forecast(loadEngine(), JSON.parse(fs.readFileSync(ledger, "utf8")), days);
    if (rest.includes("--json")) console.log(JSON.stringify(f, null, 2)); else printForecast(f);
    return;
  }

  if (command === "pull" || command === "import") {
    if (command === "import" && !ledger) throw new Error("import needs --ledger with a fresh export from the app");
    const connected = fs.existsSync(accessFile) && !rest.includes("--no-bank");
    if (!connected && !(command === "import" && (csvFiles.length || robinhood || rest.includes("--balance")))) throw new Error("not connected yet: run  node tools/simplefin.js connect");

    let data = { accounts: [] };
    if (connected) {
      const now = Math.floor(Date.now() / 1000);
      const since = option("--since") ? Math.floor(Date.parse(option("--since") + "T00:00:00Z") / 1000) : now - WINDOW;
      if (!Number.isFinite(since) || since >= now) throw new Error("--since needs a past date like 2026-10-01");
      if (now - since > MAX_WINDOWS * WINDOW) throw new Error("--since can reach back " + (MAX_WINDOWS * 44) + " days at most");
      data = await fetchHistory(fs.readFileSync(accessFile, "utf8").trim(), since, now);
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
    }

    if (!ledger) return;
    const map = settings("accounts.json");
    if (command === "import") {
      if (!map) throw new Error("say which account is which in " + path.join(dirs().config, "accounts.json") + " first");
      const STS = loadEngine(), db = JSON.parse(fs.readFileSync(ledger, "utf8"));
      const before = STS.computeAll(db).sts;
      const feeds = csvFiles.map(f => csvFeed(STS, fs.readFileSync(f, "utf8")));
      if (robinhood) feeds.push(robinhoodFeed(JSON.parse(fs.readFileSync(robinhood, "utf8"))));
      const csvSince = option("--since") || rules.since; // files often reach further back than wanted
      if (csvSince) {
        const from = Date.parse(csvSince + "T00:00:00Z") / 1000;
        for (const f of feeds) f.transactions = f.transactions.filter(t => t.posted >= from);
      }
      feeds.sort((a, b) => (a["balance-date"] || 0) - (b["balance-date"] || 0)); // the newest file's balance wins
      for (const f of feeds) {
        const key = f.kind === "robinhood" ? f.id : "csv:" + f.kind;
        if (!map[key]) throw new Error(`add "${key}": "ledger name" to accounts.json`);
        map[f.id] = map[key];
      }
      feeds.push(...manualFeeds(db, rest.flatMap((a, i) => (a === "--balance" ? [rest[i + 1]] : []))));
      for (const f of feeds) if (f.kind === "manual") map[f.id] = f.name;
      const report = merge(STS, db, [...data.accounts, ...feeds], map, rules);
      printMerge(report);
      for (const f of feeds) {
        for (const e of missingDebits(STS, db, f, map[f.id])) console.log(`\nCHECK: ${e.cardName} shows ${money(-e.amount).trim()} paid on ${e.date}, but it never left ${map[f.id]}. It may have bounced.`);
      }
      target = target || path.join(path.dirname(path.resolve(ledger)), `safe-to-spend-ready-${stamp}.json`);
      fs.writeFileSync(target, JSON.stringify(db, null, 2), { flag: "wx", mode: 0o600 }); // never overwrites
      printBalances(STS, db, new Set(report.filter(r => r.set).map(r => r.name)));
      console.log(`\nSafe to Spend: ${before.toFixed(2)} before, ${STS.computeAll(db).sts.toFixed(2)} after`);
      console.log("Wrote " + target + "\nReview it, then load it in the app with Backup > Import from JSON.");
      return;
    }
    if (!map) {
      console.log('\nTo compare, list which account is which in accounts.json as { "id": "ledger name", ... }');
      return;
    }
    const { rows, uncovered } = compare(loadEngine(), JSON.parse(fs.readFileSync(ledger, "utf8")), data.accounts, map);
    console.log("\n       bank     ledger  difference");
    for (const r of rows) console.log(r.missing ? `  no ledger account or card named "${r.name}"` : `${money(r.bank)}${money(r.app)}${money(r.diff)}  ${r.name}`);
    if (uncovered.length) console.log("\nNot checked against a bank: " + uncovered.join(", "));
    return;
  }

  console.log("usage: node tools/simplefin.js connect | pull [--since YYYY-MM-DD] [--ledger backup.json]\n       import --ledger backup.json [--csv file]... [--since YYYY-MM-DD] [--out file] [--no-bank]\n       gather --folder DIR [--old-export] [--no-bank]  (both take --balance \"Name=amount\") | bills --ledger backup.json [--days N] [--json]");
}

module.exports = { claim, fetchAccounts, fetchHistory, compare, merge, csvFeed, robinhoodFeed, manualFeeds, missingDebits, forecast, folderInputs, loadEngine, main };
if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error("Error: " + e.message); process.exit(1); });
