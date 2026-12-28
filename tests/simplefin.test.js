// SimpleFIN client tests (no network). Run: node tests/simplefin.test.js
const fs = require("fs"), os = require("os"), path = require("path");
const sf = require("../tools/simplefin.js");

let passed = 0, failed = 0;
const ok = (name, cond) => { if (cond) passed++; else { failed++; console.log("FAIL: " + name); } };
const token = url => Buffer.from(url).toString("base64");
const rejects = async p => p.then(() => null, e => e.message);

(async () => {
  const calls = [];
  global.fetch = async (url, o = {}) => {
    calls.push({ url: String(url), o });
    return { ok: true, status: 200, text: async () => "https://user:s3cret@beta-bridge.simplefin.org/simplefin\n", json: async () => ({ accounts: [] }) };
  };

  const access = await sf.claim(token("https://beta-bridge.simplefin.org/simplefin/claim/abc"));
  ok("claim POSTs to the decoded address", calls[0].o.method === "POST" && calls[0].url.endsWith("/claim/abc"));

  await sf.fetchAccounts(access, 1000);
  const sent = calls[1];
  ok("password is sent as a header, not in the address", !sent.url.includes("s3cret") && sent.o.headers.Authorization === "Basic " + Buffer.from("user:s3cret").toString("base64"));
  ok("asks for /accounts with the start date", sent.url.includes("/simplefin/accounts?") && sent.url.includes("start-date=1000"));

  ok("other hosts are refused", /not a SimpleFIN/.test(await rejects(sf.claim(token("https://simplefin.org.evil.example/claim")))) && calls.length === 2);
  ok("plain http is refused", /not a SimpleFIN/.test(await rejects(sf.claim(token("http://beta-bridge.simplefin.org/claim")))));
  ok("junk input is not echoed back", !(await rejects(sf.claim("hunter2"))).includes("hunter2"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sfin-"));
  process.env.XDG_CONFIG_HOME = tmp;
  const log = console.log, printed = [];
  console.log = m => printed.push(m);
  const stdin = fs.readFileSync;
  fs.readFileSync = (f, ...a) => f === 0 ? token("https://beta-bridge.simplefin.org/simplefin/claim/abc") : stdin(f, ...a);
  process.stdin.isTTY = false;
  await sf.main(["connect"]);
  fs.readFileSync = stdin;
  console.log = log;
  const file = path.join(tmp, "safe-to-spend", "simplefin-access");
  ok("access link is saved owner-only", (fs.statSync(file).mode & 0o777) === 0o600);
  ok("access link is never printed", !printed.join("\n").includes("s3cret"));
  fs.rmSync(tmp, { recursive: true });

  let n = 0;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ errlist: [{ msg: "same" }], accounts: [{ id: "a", balance: String(++n), transactions: [{ id: "shared" }, { id: "t" + n }] }] }) });
  const history = await sf.fetchHistory(access, 0, 100 * 86400);
  ok("long ranges are split into windows", n === 3);
  ok("transactions are merged without repeats", history.accounts[0].transactions.map(t => t.id).join() === "shared,t1,t2,t3");
  ok("balance comes from the newest window", history.accounts[0].balance === "3");
  ok("repeated warnings appear once", history.errlist.length === 1);

  const STS = sf.loadEngine();
  const db = {
    settings: { asOfMode: "fixed", asOfDate: "2026-12-27" }, ledger: [],
    accounts: [{ name: "Checking", balance: 100, reconciledThrough: "2026-12-27" }, { name: "Cash", balance: 5, reconciledThrough: "2026-12-27" }],
    cards: [{ name: "Visa", balance: 50, reconciledThrough: "2026-12-27" }]
  };
  const { rows, uncovered } = sf.compare(STS, db, [{ id: "a", balance: "120.00" }, { id: "b", balance: "-50.00" }], { a: "Checking", b: "Visa" });
  ok("account difference is bank minus ledger", rows[0].diff === 20);
  ok("card debt reported as negative matches the ledger", rows[1].bank === 50 && rows[1].diff === 0);
  ok("accounts without a bank feed are listed", uncovered.join() === "Cash");

  { // import: fold a card's bank activity into a ledger
    const noon = d => Date.parse(d + "T12:00:00Z") / 1000;
    const tx = (id, date, amount, description) => ({ id, posted: noon(date), amount, description });
    const bill = (id, extra) => ({ id, date: "2026-10-01", type: "recurring", amount: -85, description: "Medical", recurringId: "MED",
      cardName: "Visa", cashImpact: false, status: "Void", notes: "voided at 2026-12-27 rebalance: not verified", ...extra });
    const book = {
      settings: { asOfMode: "fixed", asOfDate: "2026-12-27" }, nextId: 10,
      recurring: [{ id: "MED", name: "Medical", amount: 85, payMethod: "Visa", payDownDebt: "Loan" }],
      accounts: [{ name: "Checking", balance: 500, reconciledThrough: "2026-12-27", spendable: true }],
      cards: [{ name: "Visa", balance: 300, reconciledThrough: "2026-12-27", payFrom: "Checking", treatAs: "Card" },
              { name: "Loan", balance: 1000, reconciledThrough: "2026-09-13", treatAs: "Debt" }],
      ledger: [bill(1), bill(2, { type: "card_payment", cardName: "Loan" }),
               { id: 3, date: "2026-12-20", type: "card_purchase", amount: -20, description: "typed by hand", cardName: "Visa", status: "Cleared", notes: "" }]
    };
    const feed = [{ id: "v", balance: "-321.00", "balance-date": noon("2026-12-27"), transactions: [
      tx("a", "2026-10-02", "-85.00", "MEDICAL"), tx("g", "2026-12-03", "-85.00", "MEDICAL"), tx("b", "2026-12-14", "460.00", "DIRECTPAY FULL BALANCE"),
      tx("c", "2026-12-21", "-20.00", "SHOP"), { ...tx("d", "2026-12-21", "-20.00", "SHOP"), posted: Date.parse("2026-12-21T05:01:00Z") / 1000 }, tx("e", "2026-12-27", "-7.00", "TODAY"),
      { ...tx("f", "2026-12-27", "-9.00", "HOLD"), pending: true }] }];
    const [r] = sf.merge(STS, book, feed, { v: "Visa" });
    const row = n => book.ledger.find(e => e.bankId === "v:" + n);
    ok("set-aside bill is confirmed with the bank date", row("a").id === 1 && row("a").status === "Cleared" && row("a").date === "2026-10-02");
    ok("its debt paydown is confirmed too", book.ledger.find(e => e.id === 2).status === "Cleared");
    ok("an unscheduled debt bill still pays the debt down", STS.cardOwedNow(book, book.cards[1]) === 830 && row("g").recurringId === "MED");
    ok("payment is recognised", row("b").type === "card_payment" && row("b").amount === -460 && row("b").cashImpact);
    ok("a hand-typed row absorbs only one bank transaction", row("c").id === 3 && row("d").id !== 3 && r.added.length === 4);
    ok("a midnight stamp keeps the bank's date", row("d").date === "2026-12-21");
    ok("pending bank items are left out", r.pending === 1 && !row("f"));
    ok("card balance equals the bank's", STS.cardOwedNow(book, book.cards[0]) === 321);
    ok("history leaves the paying account alone", STS.accountBalanceNow(book, book.accounts[0]) === 500);
    const size = book.ledger.length;
    const [again] = sf.merge(STS, book, feed, { v: "Visa" });
    ok("running it again adds nothing", book.ledger.length === size && again.added.length === 0 && STS.cardOwedNow(book, book.cards[0]) === 321);
  }

  { // import: a bounced payment, a zero line and a move between your own accounts
    const noon = Date.parse("2026-11-23T12:00:00Z") / 1000;
    const tx = (id, amount, description) => ({ id, posted: noon, amount, description });
    const book = {
      settings: { asOfMode: "fixed", asOfDate: "2026-12-27" }, nextId: 1, recurring: [], ledger: [],
      accounts: [{ name: "Checking", balance: 500, reconciledThrough: "2026-12-27", spendable: true }],
      cards: [{ name: "Visa", balance: 300, reconciledThrough: "2026-12-27", payFrom: "Checking", treatAs: "Card" }]
    };
    sf.merge(STS, book, [
      { id: "v", balance: "-300.00", "balance-date": Date.parse("2026-12-27T12:00:00Z") / 1000,
        transactions: [tx("p", "779.35", "AUTOMATIC PAYMENT - THANK"), tx("r", "-779.35", "Returned Payment"), tx("z", "0.00", "INTEREST CHARGE")] },
      { id: "c", balance: "500.00", "balance-date": Date.parse("2026-12-27T12:00:00Z") / 1000,
        transactions: [tx("t", "-50.00", "Transfer to Money Market 05:09a")] }
    ], { v: "Visa", c: "Checking" });
    const row = k => book.ledger.find(e => e.bankId === k);
    ok("a bounced payment reverses the payment", row("v:r").type === "card_payment" && row("v:r").amount === 779.35 && row("v:p").amount === -779.35);
    ok("zero lines are left out", !row("v:z"));
    ok("a move between accounts is filed as a transfer", row("c:t").category === "Transfer");
  }

  { // bank files: the three layouts
    const sofi = sf.csvFeed(STS, `Date,Description,Type,Amount,Current balance,Status
2026-12-23,CARD CO,ACH,-40,60,Posted
2026-12-23,HOLD,ACH,-5,55,Pending
2026-12-16,ACME PAY,ACH,"1,000",100,Posted`);
    ok("the newest posted line gives the balance", sofi.balance === "60" && sofi.from === "2026-12-16" && sofi.transactions.length === 2);
    const coin = sf.csvFeed(STS, `Date,Amount,Currency,Type,Status,Merchant,Card Last Four
2026-12-20,20.00,USD,PURCHASE,SETTLED,Clinic,1
2026-12-20,20.00,USD,PURCHASE,SETTLED,Clinic,1
2026-12-20,20.00,USD,PURCHASE,DECLINED,Clinic,1
2026-12-23,50.00,USD,PAYMENT,SETTLED,,`);
    ok("card file: charges are money owed, payments are not", coin.transactions.map(t => t.amount).join() === "-20,-20,50" && coin.balance == null);
    ok("two identical charges stay two", coin.transactions[0].id !== coin.transactions[1].id);
    const pp = sf.csvFeed(STS, `"Date","Name","Type","Status","Gross","Transaction ID","Reference Txn ID","Balance Impact"
"12/05/2026","Tool","Subscription Payment","Completed","-12.00","A","","Debit"
"12/05/2026","","PayPal Buyer Credit Payment Funding","Completed","12.00","B","A","Credit"
"12/06/2026","Movies","PreApproved Payment","Completed","-8.00","C","","Debit"
"12/06/2026","","General Card Deposit","Completed","8.00","D","C","Credit"
"12/07/2026","Shop","Payment Refund","Completed","3.00","E","","Credit"
"12/07/2026","","General Buyer Credit Payment","Completed","-3.00","F","E","Debit"`);
    ok("PayPal: only its credit line, refunds included", pp.transactions.map(t => t.id + t.amount).join() === "A-12,E3");
    let threw = false; try { sf.csvFeed(STS, "a,b\n1,2"); } catch { threw = true; }
    ok("an unknown layout is refused", threw);
  }

  { // bank files into the ledger
    const noon = d => Date.parse(d + "T12:00:00Z") / 1000;
    const tx = (id, date, amount, description) => ({ id, posted: noon(date), amount, description });
    const paid = (id, date, amount, extra) => ({ id, date, type: "card_payment", amount, source: "Main", dest: "Visa", cardName: "Visa", cashImpact: true, status: "Cleared", notes: "", bankId: "card:" + id, ...extra });
    const book = {
      settings: { asOfMode: "fixed", asOfDate: "2026-12-27", reserve: 0, mode: "Conservative", horizonDays: 60, payFrequency: "Biweekly", lastPayday: "2026-12-16", nextPayday: "2026-12-30", netPerPaycheck: 1000 },
      nextId: 10,
      recurring: [{ id: "PAY", name: "Paycheck", kind: "income", amount: 1000, payMethod: "Main", frequency: "Biweekly", nextDate: "2026-12-30" }],
      accounts: [{ name: "Main", balance: 60, reconciledThrough: "2026-12-27", spendable: true }],
      cards: [{ name: "Visa", balance: 500, reconciledThrough: "2026-12-27", treatAs: "Card" }, { name: "Store", balance: 200, reconciledThrough: "2026-12-27", treatAs: "Card" }],
      ledger: [paid(1, "2026-12-14", -100), paid(2, "2026-12-22", -300),
        { id: 3, date: "2026-12-18", type: "income", description: "Paycheck", amount: 1000, dest: "Main", cashImpact: true, status: "Pending", recurringId: "PAY", notes: "" }]
    };
    const feed = { id: "csv-sofi", balance: "60", "balance-date": noon("2026-12-23"), maxAge: 7, from: "2026-12-01",
      transactions: [tx("a", "2026-12-15", "-100", "VISA"), tx("b", "2026-12-20", "-25", "STORECO"), tx("c", "2026-12-16", "1042.50", "ACME PAY")] };
    const rules = { payments: [{ match: "STORECO", card: "Store" }], bills: [{ match: "ACME", bill: "PAY" }] };
    const [r] = sf.merge(STS, book, [feed], { "csv-sofi": "Main" }, rules);
    const row = k => book.ledger.find(e => e.bankId === "csv-sofi:" + k);
    ok("a payment the card already reported is not repeated", !row("a") && book.ledger.find(e => e.id === 1).paidKey === "csv-sofi:a");
    ok("a rule names a payment to an unlinked card", row("b").type === "card_payment" && row("b").cardName === "Store");
    ok("pay of a different amount confirms the scheduled one", row("c").id === 3 && row("c").amount === 1042.5 && row("c").status === "Cleared" && r.confirmed.length === 1);
    ok("the account takes the file's balance", STS.accountBalanceNow(book, book.accounts[0]) === 60);
    const missing = sf.missingDebits(STS, book, feed, "Main");
    ok("a payment that never left is reported", missing.length === 1 && missing[0].id === 2);
    book.ledger.push(paid(4, "2026-12-23", 300, { bankId: undefined }));
    ok("a reversed one is not", sf.missingDebits(STS, book, feed, "Main").length === 0);
    const size = book.ledger.length;
    sf.merge(STS, book, [feed], { "csv-sofi": "Main" }, rules);
    ok("reading the same file again adds nothing", book.ledger.length === size);
    const history = { id: "csv-coinbase", transactions: [tx("h", "2026-12-20", "-9", "Cafe")] };
    sf.merge(STS, book, [history], { "csv-coinbase": "Visa" });
    ok("a file without a balance leaves the card balance alone", book.cards[0].balance === 500 && STS.cardOwedNow(book, book.cards[0]) === 500);
    book.ledger.push({ id: 90, date: "2027-01-05", type: "cash_expense", description: "Rent", amount: -900, source: "Main", cashImpact: true, status: "Pending" });
    const f = sf.forecast(STS, book, 20);
    ok("the forecast says when an account runs short", f.accounts[0].firstShort === null && f.accounts[0].lowest === 60 && f.items.some(i => i.name === "Rent"));
    book.ledger.find(e => e.id === 90).amount = -2000;
    ok("and by how much", sf.forecast(STS, book, 20).accounts[0].firstShort === "2027-01-05");
    ok("debt with no payment scheduled is listed", sf.forecast(STS, book, 20).unpaid.some(x => x.card === "Visa"));
  }

  { // one run, overlapping files, old files
    const noon = d => Date.parse(d + "T12:00:00Z") / 1000;
    const book = { settings: { asOfMode: "fixed", asOfDate: "2026-12-27", reserve: 0, mode: "Conservative", horizonDays: 60, payFrequency: "Biweekly", lastPayday: "2026-12-16", nextPayday: "2026-12-30", netPerPaycheck: 1000 },
      nextId: 5, recurring: [], cards: [{ name: "Visa", balance: 0, reconciledThrough: "2026-12-27", treatAs: "Card" }], accounts: [{ name: "Main", balance: 10, reconciledThrough: "2026-12-27", spendable: true }],
      ledger: [{ id: 1, date: "2026-12-10", type: "card_payment", amount: -5, source: "Main", cardName: "Visa", cashImpact: true, status: "Cleared", notes: "", bankId: "card:x" }] };
    const file = () => ({ id: "csv-sofi", balance: "10", "balance-date": noon("2026-12-01"), maxAge: 7, from: "2026-11-01", transactions: [{ id: "a", posted: noon("2026-12-01"), amount: "-3", description: "Cafe" }] });
    sf.merge(STS, book, [file(), file()], { "csv-sofi": "Main" });
    ok("overlapping files add a transaction once", book.ledger.filter(e => e.bankId === "csv-sofi:a").length === 1);
    ok("a file that ends before a payment raises no alarm", sf.missingDebits(STS, book, file(), "Main").length === 0);
    const due = sf.forecast(STS, { ...book, ledger: [{ id: 9, date: "2027-01-05", type: "cash_expense", description: "Rent", amount: -1, source: "Main", cashImpact: true, status: "Pending" }] }, 20).items;
    ok("each due item has a stable id", due[0].id === "row9:2027-01-05");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sts-"));
    const put = (name, ageDays) => { const f = path.join(dir, name); fs.writeFileSync(f, "{}"); const t = new Date(Date.now() - ageDays * 86400000); fs.utimesSync(f, t, t); };
    put("old.json", 1); put("export.json", 0.5); put("safe-to-spend-ready-1.json", 0); put("bank.CSV", 0);
    const found = sf.folderInputs(dir);
    ok("gather takes the newest export, not its own output", path.basename(found.ledger) === "export.json" && found.csv.length === 1);
    fs.rmSync(path.join(dir, "old.json")); put("export.json", 9);
    let threw = false; try { sf.folderInputs(dir); } catch { threw = true; }
    ok("an old export is refused", threw && !!sf.folderInputs(dir, true).ledger);
    fs.rmSync(dir, { recursive: true });
  }

  { // balances typed in by hand
    const book = { settings: { asOfMode: "fixed", asOfDate: "2026-12-27", reserve: 0, mode: "Conservative", horizonDays: 60, payFrequency: "Biweekly", lastPayday: "2026-12-16", nextPayday: "2026-12-30", netPerPaycheck: 1000 },
      nextId: 1, recurring: [], ledger: [], cards: [{ name: "My Card", balance: 0, reconciledThrough: "2026-12-01", treatAs: "Card" }], accounts: [{ name: "Main", balance: 0, reconciledThrough: "2026-12-01", spendable: true }] };
    const typed = sf.manualFeeds(book, ["My Card=$1,250.50", "Main=80"]);
    const report = sf.merge(STS, book, typed, { "manual:My Card": "My Card", "manual:Main": "Main" });
    ok("a typed card balance is money owed", STS.cardOwedNow(book, book.cards[0]) === 1250.5 && STS.accountBalanceNow(book, book.accounts[0]) === 80 && report.every(r => r.set));
    let bad = 0; for (const e of ["Nobody=5", "Main=abc", "Main"]) try { sf.manualFeeds(book, [e]); } catch { bad++; }
    ok("a wrong name or amount is refused", bad === 3);
  }

  { // Robinhood card answers
    const saved = { source: "robinhood-card", fetchedAt: Math.floor(Date.now() / 1000), balance: "90.00", transactions: [
      { id: "1", date: "2026-12-20T01:00:00-08:00", amount: "-40", type: "PAYMENT", status: "POSTED", merchant: "Payment", description: "Payment" },
      { id: "2", date: "2026-12-21T12:00:00-08:00", amount: "30.5", type: "PURCHASE", status: "POSTED", merchant: "Cafe", description: "Cafe" },
      { id: "3", date: "2026-12-22T12:00:00-08:00", amount: "-5", type: "FEE", status: "CREDIT", merchant: "Interest Refund", description: "Interest Refund" },
      { id: "4", date: "2026-12-23T12:00:00-08:00", amount: "9", type: "PURCHASE", status: "PENDING", merchant: "Shop", description: "Shop" },
      { id: "5", date: "2026-12-23T12:00:00-08:00", amount: "9", type: "PURCHASE", status: "DECLINED", merchant: "Shop", description: "Shop" }] };
    const book = { settings: { asOfMode: "fixed", asOfDate: "2026-12-27", reserve: 0, mode: "Conservative", horizonDays: 60, payFrequency: "Biweekly", lastPayday: "2026-12-16", nextPayday: "2026-12-30", netPerPaycheck: 1000 },
      nextId: 1, recurring: [], ledger: [], accounts: [], cards: [{ name: "My Card", balance: 0, reconciledThrough: "2026-12-27", treatAs: "Card", payFrom: "Main" }] };
    const feed = sf.robinhoodFeed(saved);
    const [r] = sf.merge(STS, book, [feed], { "robinhood-card": "My Card" });
    ok("card answers: payment, charge and credit; pending waits, declined is dropped",
      book.ledger.map(e => e.type + e.amount).join() === "card_payment-40,card_purchase-30.5,refund5" && r.pending === 1);
    ok("the card takes the reported balance", STS.cardOwedNow(book, book.cards[0]) === 90);
    let threw = false; try { sf.robinhoodFeed({ settings: {} }); } catch { threw = true; }
    ok("another file is not mistaken for one", threw);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sts-"));
    for (const f of ["export.json", "robinhood-card.json"]) fs.writeFileSync(path.join(dir, f), "{}");
    fs.utimesSync(path.join(dir, "robinhood-card.json"), new Date(Date.now() + 9000), new Date(Date.now() + 9000));
    const found = sf.folderInputs(dir);
    ok("the card file is never taken for the ledger", path.basename(found.ledger) === "export.json" && path.basename(found.robinhood) === "robinhood-card.json");
    fs.rmSync(dir, { recursive: true });
  }

  { // a bounce recorded by hand must survive until the bank posts it
    const noon = d => Date.parse(d + "T12:00:00Z") / 1000;
    const book = { settings: { asOfMode: "fixed", asOfDate: "2026-12-27", reserve: 0, mode: "Conservative", horizonDays: 60, payFrequency: "Biweekly", lastPayday: "2026-12-16", nextPayday: "2026-12-30", netPerPaycheck: 1000 },
      nextId: 5, recurring: [], accounts: [], cards: [{ name: "Visa", balance: 140, reconciledThrough: "2026-12-27", treatAs: "Card", payFrom: "Main" }],
      ledger: [{ id: 1, date: "2026-12-23", type: "card_payment", amount: 100, source: "Main", cardName: "Visa", dest: "Visa", cashImpact: true, status: "Cleared", notes: "" }] };
    const bank = (owed, ...transactions) => ({ id: "card", balance: String(-owed), "balance-date": noon("2026-12-27"), transactions });
    const owed = () => STS.cardOwedNow(book, book.cards[0]);
    const [r] = sf.merge(STS, book, [bank(40)], { card: "Visa" });
    ok("the bank's older balance does not erase it", owed() === 140 && r.held && r.held.bank === 40 && !r.set);
    sf.merge(STS, book, [bank(40, { id: "r", posted: noon("2026-12-24"), amount: "-100", description: "Returned Payment" })], { card: "Visa" });
    ok("once posted it is the same row", book.ledger.length === 1 && book.ledger[0].bankId === "card:r");
    ok("and the bank's balance applies again", owed() === 40);
    delete book.ledger[0].bankId;
    sf.merge(STS, book, sf.manualFeeds(book, ["Visa=75"]), { "manual:Visa": "Visa" });
    ok("a balance you type still wins", owed() === 75);
  }

  console.log(`ok ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
