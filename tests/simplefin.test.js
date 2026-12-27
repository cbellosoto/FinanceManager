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

  console.log(`ok ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
