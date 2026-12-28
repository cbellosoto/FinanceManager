#!/usr/bin/env python3
"""Save the Robinhood card results a Hermes agent fetched, exactly as Robinhood returned them.

The agent calls get_credit_card_account and get_credit_transactions, then runs:

    python3 tools/hermes-robinhood.py FOLDER [--hours 6]

This copies those results from Hermes's session database (opened read-only) into
FOLDER/robinhood-card.json for `simplefin.js gather`, so no model ever retypes an amount.
It signs in to nothing and holds no credentials.
"""
import json
import os
import re
import sqlite3
import sys
import time

WANTED = {
    "mcp__robinhood__get_credit_card_account": "account",
    "mcp__robinhood__get_credit_transactions": "transactions",
}


def effective_name(function):
    """Hermes may route a call through its `tool_call` bridge; report the tool behind it."""
    name = function.get("name")
    if name != "tool_call":
        return name
    try:
        return json.loads(function.get("arguments") or "{}").get("name")
    except (ValueError, AttributeError):
        return None


def unwrap(obj):
    if isinstance(obj, dict):
        if isinstance(obj.get("data"), dict):
            return obj["data"]
        for key in ("structuredContent", "result"):
            value = obj.get(key)
            if isinstance(value, str):
                try:
                    value = json.loads(value)
                except ValueError:
                    continue
            found = unwrap(value)
            if found:
                return found
    return None


def payload(text):
    """The {"data": ...} object Robinhood sent, from inside whatever Hermes wrapped around it."""
    saved = re.search(r"^Full output saved to: (.*hermes-results.*)$", text, re.M)
    if saved:  # large results are kept in a file, with only a preview in the database
        with open(saved.group(1).strip(), encoding="utf-8") as f:
            text = f.read()
    decoder = json.JSONDecoder()
    for match in re.finditer(r"\{", text):
        try:
            obj, _ = decoder.raw_decode(text, match.start())
        except ValueError:
            continue
        found = unwrap(obj)
        if found:
            return found
    return None


def collect(database, hours):
    db = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
    since = time.time() - hours * 3600
    kinds = {}
    for (calls,) in db.execute(
            "select tool_calls from messages where role='assistant' and tool_calls is not null and timestamp > ?", (since,)):
        for call in json.loads(calls) or []:
            kind = WANTED.get(effective_name(call.get("function") or {}))
            if kind:
                for key in ("id", "call_id"):
                    if call.get(key):
                        kinds[call[key]] = kind

    rows, balance, fetched, complete = {}, None, None, False
    for call_id, content, stamp in db.execute(
            "select tool_call_id, content, timestamp from messages where role='tool' and timestamp > ? order by timestamp", (since,)):
        data = kinds.get(call_id) and payload(content or "")
        if not data:
            continue
        if kinds[call_id] == "account":
            balance = (data.get("credit_account") or {}).get("current_balance")
            fetched = int(stamp)
        elif isinstance(data.get("transactions"), list):
            rows.update((t["id"], t) for t in data["transactions"])
            complete = complete or not data.get("next")
    return balance, fetched, list(rows.values()), complete


def main(argv):
    if not argv or argv[0].startswith("-"):
        sys.exit("usage: hermes-robinhood.py FOLDER [--hours 6]")
    folder = argv[0]
    hours = float(argv[argv.index("--hours") + 1]) if "--hours" in argv else 6
    database = os.path.join(os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes"), "state.db")

    balance, fetched, rows, complete = collect(database, hours)
    if balance is None or not rows:
        sys.exit(f"No Robinhood card results in the last {hours:g} hours. "
                 "Call get_credit_card_account and get_credit_transactions first.")
    if not complete:
        sys.exit("There are more pages: call get_credit_transactions again with the `next` cursor.")

    target = os.path.join(folder, "robinhood-card.json")
    handle = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(handle, "w", encoding="utf-8") as f:
        json.dump({"source": "robinhood-card", "fetchedAt": fetched, "balance": balance, "transactions": rows}, f, indent=1)
    print(f"Saved {len(rows)} card transactions and the balance to {target}")


if __name__ == "__main__":
    main(sys.argv[1:])
