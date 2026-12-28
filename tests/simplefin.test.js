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

  console.log(`ok ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
