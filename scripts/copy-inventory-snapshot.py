#!/usr/bin/env python3
"""Copy the documents the inventory report reads out of a store's D1 database.

Read-only and paged: every query goes through `wrangler d1 execute --json`. D1's own
export refuses a database that has virtual tables, and product search makes some.
The copy is a local SQLite file for scripts/check-inventory-cutover.py.
"""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile

PLUGIN = "otta"
COLLECTIONS = (
    "inventory", "reservation_keys", "reservation_index", "inventory_movements",
    "product_commerce", "sku_owners",
)
PAGE_ROWS = 500
PAGE_BYTES = 1_000_000
CALL_SECONDS = 120
# The report's own defaults. A larger copy needs them raised.
REPORT_ROWS = 100_000
REPORT_BYTES = 64 * 1024 * 1024

BYTES = "length(CAST(id AS BLOB)) + length(CAST(data AS BLOB))"
# EmDash gives a document a new random revision on every write, so this sum moves when a
# document is edited in place. A sum can collide; --compare checks each document.
REVISION = " + ".join(
    f"instr('123456789abcdef', substr(revision, {place}, 1)) * {16 ** (6 - place)}"
    for place in range(1, 7)
)
SUMMARY = (
    f"SELECT collection, count(*) AS documents, sum({BYTES}) AS bytes, sum({REVISION}) AS revisions "
    f"FROM _plugin_storage WHERE plugin_id = '{PLUGIN}' "
    f"AND collection IN ({', '.join(repr(name) for name in COLLECTIONS)}) "
    "GROUP BY collection ORDER BY collection"
)
SCHEMA = """
    CREATE TABLE _plugin_storage (
        plugin_id TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
        data TEXT NOT NULL, revision TEXT NOT NULL,
        PRIMARY KEY (plugin_id, collection, id)
    )
"""


class Changed(Exception):
    """The store wrote to these documents while they were being checked."""


class Failed(Exception):
    """The copy could not be made or could not be trusted."""


def page_query(collection, after):
    # The id goes in as hex, so no id can be read as SQL. A page always has one row,
    # whatever its size, so the scan moves on.
    start = "" if after is None else f"AND id > CAST(X'{after.encode().hex()}' AS TEXT) "
    return (
        f"WITH rows AS (SELECT id, data, revision, {BYTES} AS bytes FROM _plugin_storage "
        f"WHERE plugin_id = '{PLUGIN}' AND collection = '{collection}' {start}"
        f"ORDER BY id LIMIT {PAGE_ROWS}), "
        "page AS (SELECT id, data, revision, row_number() OVER (ORDER BY id) AS place, "
        "sum(bytes) OVER (ORDER BY id) AS total FROM rows) "
        f"SELECT id, data, revision FROM page WHERE place = 1 OR total <= {PAGE_BYTES} ORDER BY id"
    )


class Wrangler:
    def __init__(self, args):
        command = shlex.split(args.wrangler)
        program = shutil.which(command[0]) if command else None
        if program is None:
            raise Failed(f"cannot find {args.wrangler!r}; run this from the store's repository")
        self.command = [program, *command[1:], "d1", "execute", args.database]
        self.command += ["--local", "--persist-to", args.local] if args.local else ["--remote"]
        if args.config:
            self.command += ["--config", args.config]
        self.command += ["--json", "--command"]

    def query(self, sql):
        try:
            done = subprocess.run(
                [*self.command, sql], stdin=subprocess.DEVNULL, capture_output=True,
                encoding="utf-8", timeout=CALL_SECONDS, check=False,
            )
        except subprocess.TimeoutExpired:
            raise Failed(f"wrangler gave no answer in {CALL_SECONDS} seconds") from None
        try:
            answer = json.loads(done.stdout)
        except ValueError:
            answer = None
        if done.returncode != 0:
            error = answer.get("error") if isinstance(answer, dict) else None
            said = error.get("text") if isinstance(error, dict) else None
            raise Failed(f"wrangler failed: {said or done.stderr.strip()[-500:] or 'no message'}")
        if not (isinstance(answer, list) and len(answer) == 1 and isinstance(answer[0], dict)):
            raise Failed("wrangler did not answer with one JSON result")
        meta = answer[0].get("meta") or {}
        if meta.get("rows_written") or meta.get("changed_db"):
            raise Failed("a query that only reads was reported as a write")
        rows = answer[0].get("results")
        if answer[0].get("success") is not True or not isinstance(rows, list):
            raise Failed("wrangler did not report a successful query")
        return rows


def summary(rows):
    totals = {}
    for row in rows:
        name = row.get("collection")
        numbers = tuple(row.get(field) for field in ("documents", "bytes", "revisions"))
        if name not in COLLECTIONS or name in totals or any(type(n) is not int for n in numbers):
            raise Failed("unexpected answer to the summary query")
        totals[name] = numbers
    return totals


def copy_collection(wrangler, db, collection, expected):
    after, copied = None, 0
    while True:
        rows = wrangler.query(page_query(collection, after))
        if not rows:
            return
        for row in rows:
            values = [row.get(field) for field in ("id", "data", "revision")]
            if not all(isinstance(value, str) for value in values):
                raise Failed(f"a document in {collection} is not text")
            # The server orders by bytes, so compare bytes.
            if after is not None and values[0].encode() <= after.encode():
                raise Failed(f"the pages of {collection} came back out of order")
            db.execute("INSERT INTO _plugin_storage VALUES (?, ?, ?, ?, ?)",
                       (PLUGIN, collection, *values))
            after = values[0]
        copied += len(rows)
        print(f"  {collection}: {copied} of {expected}", file=sys.stderr)


def local_summary(db):
    names = ("collection", "documents", "bytes", "revisions")
    return summary([dict(zip(names, row)) for row in db.execute(SUMMARY)])


def copy(wrangler, path):
    if os.path.lexists(path):
        raise FileExistsError
    before = summary(wrangler.query(SUMMARY))
    if not before:
        raise Failed("the database has no Otta stock documents; check the database name")
    # The copy gets its name only once it is checked, so a run that is killed cannot leave
    # a file that looks finished. mkstemp makes it private to this user.
    handle, name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".partial", dir=path.parent)
    os.close(handle)
    partial = Path(name)
    try:
        with closing(sqlite3.connect(partial)) as db:
            db.execute("PRAGMA journal_mode = MEMORY")  # Leave no file beside the copy.
            with db:
                db.execute(SCHEMA)
                for collection in COLLECTIONS:
                    copy_collection(wrangler, db, collection, before.get(collection, (0,))[0])
            copied = local_summary(db)
        after = summary(wrangler.query(SUMMARY))
        if before != after:
            raise Changed("documents changed while they were being copied")
        if copied != before:
            raise Failed("the copy does not match the database")
        # Never over an existing file: take the name first, then fill it.
        os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        os.replace(partial, path)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    return copied


def documents(path):
    with closing(sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as db:
        return {
            (collection, key): (revision, data)
            for collection, key, revision, data in db.execute(
                "SELECT collection, id, revision, data FROM _plugin_storage WHERE plugin_id = ?",
                (PLUGIN,),
            )
        }


def compare(earlier, later):
    old, new = documents(earlier), documents(later)
    changed = {}
    for collection, key in old.keys() | new.keys():
        if old.get((collection, key)) != new.get((collection, key)):
            changed[collection] = changed.get(collection, 0) + 1
    if changed:
        listed = ", ".join(f"{name} {count}" for name, count in sorted(changed.items()))
        raise Changed(f"documents changed since the earlier copy: {listed}")


def report_command(output, rows, size):
    """The report to run next, with its limits raised when this copy needs it."""
    command = ["python3", str(Path(__file__).with_name("check-inventory-cutover.py")), str(output)]
    if rows > REPORT_ROWS:
        command += ["--max-rows", str(rows)]
    if size > REPORT_BYTES:
        command += ["--max-bytes", str(size)]
    if len(command) > 3:
        command += ["--seconds", "300"]
    return shlex.join(command)


def stop(number, _frame):
    raise Failed(f"stopped by signal {number}")


def main():
    # Clean up when the terminal closes or the process is ended, unless told to ignore it.
    for name in ("SIGHUP", "SIGTERM"):
        number = getattr(signal, name, None)
        if number is not None and signal.getsignal(number) is not signal.SIG_IGN:
            signal.signal(number, stop)
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", maxsplit=1)[0])
    parser.add_argument("database", help="the D1 database name in the Wrangler configuration")
    parser.add_argument("output", type=Path, help="the SQLite file to create")
    parser.add_argument("--compare", type=Path, metavar="EARLIER",
                        help="also check that nothing changed since this earlier copy")
    parser.add_argument("--config", help="the Wrangler configuration file")
    parser.add_argument("--local", metavar="DIRECTORY",
                        help="read Wrangler's local database in this directory, for a rehearsal")
    parser.add_argument("--wrangler", default="npx --no-install wrangler",
                        help="how to run Wrangler (default: %(default)s)")
    args = parser.parse_args()
    if args.database.startswith("-"):
        parser.error("the database name cannot start with a dash")
    try:
        if args.compare is not None:
            documents(args.compare)  # Refuse a bad file before the slow part.
        copied = copy(Wrangler(args), args.output)
        for name in COLLECTIONS:
            print(f"{name}: {copied.get(name, (0,))[0]} documents")
        if args.compare is not None:
            compare(args.compare, args.output)
            print("Nothing changed since the earlier copy.")
    except Changed as change:
        print(f"CHANGED: {change}. Something is still writing.", file=sys.stderr)
        return 1
    except FileExistsError:
        print(f"FAILED: {args.output} already exists; choose another name", file=sys.stderr)
        return 2
    except Exception as failure:  # Exit 1 would read as CHANGED.
        print(f"FAILED: {failure}", file=sys.stderr)
        return 2
    rows = sum(numbers[0] for numbers in copied.values())
    size = sum(numbers[1] for numbers in copied.values())
    print(f"Next: {report_command(args.output, rows, size)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
