# Gathering bank data: how it works and how it is run

The app is the record. Everything here **produces a copy** of a ledger export; a person reviews it and loads it
with **Backup > Import from JSON**. Nothing writes to the site, and nothing can move money through these tools.

```mermaid
flowchart LR
  A[App: Backup > Export] --> W[(Working folder)]
  C[Bank CSVs] --> W
  R[Robinhood card answers] --> W
  W --> T[simplefin.js gather]
  S[SimpleFIN, read-only] --> T
  T --> O[safe-to-spend-ready-DATE.json]
  O --> P{Person reviews}
  P --> I[App: Import from JSON]
  T --> B[simplefin.js bills] --> K[Calendar: proposed, then approved]
```

## Pieces

| File | Job |
|---|---|
| `tools/simplefin.js` | Reads SimpleFIN, CSVs and card answers; merges them into a copy of the ledger; lists what is due |
| `tools/hermes-robinhood.py` | Copies Robinhood card results from an agent's session database into `robinhood-card.json` |
| `tests/simplefin.test.js`, `tests/test_hermes_robinhood.py` | No network, made-up data |

The tool loads the calculation engine from `index.html`, so it needs both files in the same layout.

## Where each figure comes from

| Source | Balance | History | Statement balance, due date |
|---|---|---|---|
| SimpleFIN | yes | yes | no, enter in **Reconcile** |
| SoFi CSV | yes | yes | no |
| Coinbase card CSV | no | yes | no |
| PayPal activity CSV | no | only purchases on PayPal's own credit line | no |
| Robinhood card answers | yes | yes | no |
| Typed: `--balance "Name=amount"` | yes | no | no |

## How double counting is avoided

- Every row taken from a source keeps that transaction's id (`bankId`). Reading it again adds nothing.
- A transaction that matches a scheduled row (same amount, close date) confirms that row instead of adding one.
- A card payment reported by both the card and the paying account is one row (`paidKey` marks the second sighting).
- Pending and zero-amount lines are skipped. A returned payment is recorded as that payment in reverse.
- A card that shows a payment the paying account never sent is reported as `CHECK: ... may have bounced`.
- A balance older than a few days is never written over the ledger's own.
- A returned payment you recorded by hand keeps the bank's balance from being written over it until the bank
  posts that payment (45 days at most). A balance typed with `--balance` still wins.
- `gather` refuses an app export more than two days old, because loading the copy replaces everything.

## Settings (never committed)

`~/.config/safe-to-spend/` on whichever machine runs the tool:

| File | Contents |
|---|---|
| `accounts.json` | source account id to ledger name (formats in the README) |
| `rules.json` | time zone, earliest date to take from files, payee patterns for card payments and bills |
| `simplefin-access` | the SimpleFIN access link: **a credential** |

## Running it with a personal agent

A Hermes agent can run the steps. It has a skill (kept with the owner's private setup notes, not here) that
tells it to:

1. Ask for a fresh export, any CSVs, and balances for accounts with no feed.
2. If the Robinhood server is connected: call the two card tools, then `tools/hermes-robinhood.py`.
3. Run `gather`, report every warning, and hand back the file to import.
4. For the calendar: run `bills --json`, compare with the bill calendar, propose changes, and write only after
   approval. Each event carries `sts:<id>` so a later run finds it.

The card script exists so that a language model never retypes an amount: it takes the server's answers from the
session database, which it opens read-only. It picks rows by the tool name Hermes stores on each result, so it
does not matter whether the agent called the tool directly or through its `tool_call` bridge.

To connect Robinhood to the agent, add the MCP server `https://agent.robinhood.com/mcp/trading` under the name
`robinhood` with OAuth, limited to `get_credit_card_account` and `get_credit_transactions`, then sign in.

## Security

- SimpleFIN is read-only. Anyone holding the access link can read balances and transactions until it is disabled
  on the Bridge. Give each machine its own setup token so one can be disabled alone.
- A Robinhood MCP sign-in is **not** read-only: it can read all accounts and trade in a dedicated agentic account.
  A tool whitelist limits what the agent is offered, not what the saved sign-in can do. Leave the agentic account
  unfunded, or do not connect.
- An agent that also reads mail or web pages can be talked into things by their contents. Instructions in a skill
  do not prevent that.

## Updating the installed copy

Run the tests, then copy `index.html`, `tools/simplefin.js` and `tools/hermes-robinhood.py` to the agent's copy,
keeping the layout.

```bash
node tests/simplefin.test.js && node tests/sync.test.js && python3 tests/test_hermes_robinhood.py
```

## History

| Date | Change |
|---|---|
| 2026-12-27 | Read-only SimpleFIN client; import into a ledger copy; debt paydown, bounced payments, own transfers |
| 2026-12-28 | CSV files (SoFi, Coinbase card, PayPal), typed balances, `gather`, `bills`, bounce warning, Robinhood card answers, agent setup |
| 2026-12-28 | First agent run: card script fixed to the real stored shape (the agent patched it on the spot); hand-recorded returned payments no longer overwritten by the bank's older balance |

An agent may edit its own skill or scripts while working. Compare the installed files with the repo before
copying over them.

The export-first habit matters most: if the app was changed after the export, loading the copy undoes that change.
