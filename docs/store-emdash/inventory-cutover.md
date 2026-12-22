# Checking stock records before a coordinated switch

[UPGRADING](../../UPGRADING.md#releases-that-change-how-stock-is-written) says when to close the
store, run this check and switch. This page explains the two scripts it uses, what each finding
means, and whether you can go on.

Neither script changes anything in the store. The copy needs Python 3.9 or newer, Node, the store's
own Wrangler (`npm install` puts it there) and the login you deploy with. The report needs only
Python and the copy. The scripts were tested on local D1 databases with Wrangler 4.110.0 and
4.131.1, one with a product search table. **They have never been run against a live D1 database.**

## Copy the records

`scripts/copy-inventory-snapshot.py` copies the documents the report reads into a new local SQLite
file. Run it from the store's repository, so that it uses the store's own Wrangler. `check` is this
attempt's own folder, as UPGRADING sets it up:

```bash
check=../otta-check/attempt-1
python3 ../otta-release/scripts/copy-inventory-snapshot.py <your-database-name> "$check/first.sqlite"
```

It never writes over a file, so **every new attempt needs a new folder**. Keep the earlier ones.

It asks for pages of rows through `wrangler d1 execute --remote --json`, and every query only
reads. D1's own export is no use here: Cloudflare
[does not support it](https://developers.cloudflare.com/d1/best-practices/import-export-data/) for
a database with virtual tables, and product search creates some.

It copies plugin `otta` and six collections: `inventory`, `reservation_keys`, `reservation_index`,
`inventory_movements`, `product_commerce` and `sku_owners`. For each one it compares the number of
documents, their size and the sum of their revisions before the first page, after the last page and
in the local file. If any of them differ, it stops and leaves no file. `--compare <earlier file>`
also checks every document's revision and contents against an earlier copy. If that finds a change,
the new file stays, but do not use it: start a new attempt.

| Exit | Meaning |
| --- | --- |
| 0 | The copy matches the database, and the earlier copy if you gave one. |
| 1 | `CHANGED`: something wrote to these documents. Find out what before you go on. |
| 2 | `FAILED`: there is no usable copy. The message says why. |

A store deployed by hand adds `--config wrangler.local.jsonc`. To rehearse on Wrangler's local
database, add `--local .wrangler/state`.

## Run the report

```bash
python3 ../otta-release/scripts/check-inventory-cutover.py "$check/second.sqlite" > "$check/report.json"
echo $?
```

| Exit | `status` | What to do |
| --- | --- | --- |
| 0 | `no_findings` | Continue. |
| 1 | `review` | Look up every code under `counts` below. |
| 2 | `inconclusive` | Stop. `error` says why. It is not a clean result, and says nothing about which version has written. |

`counts` covers everything. `examples` lists the documents behind it, and can be incomplete in two ways:

- **Findings left out.** It stops at 100. `examples_omitted` says how many are missing. If that is not
  0, add `--examples 1000000` to the command above and run it again on the same copy.
- **Values cut short.** A value longer than 240 characters is cut there and ends in `…`. Two
  different SKUs can look the same that way. The full value is in the copy.

Never compare two reports, or decide that a finding is one you know, from a list with either problem.
[The list of held units](#1-list-every-held-reservation) below checks for both.

The report stops with exit 2 above 100,000 documents, 64 MiB or 30 seconds. A large healthy store
can pass those, so the copy script prints the report command with higher limits when they are
needed. You can set them yourself with `--max-rows`, `--max-bytes` and `--seconds`. The limit of
1 MiB for one document is fixed: if the report stops on it, stop the upgrade and ask for help.

**The files contain product, stock and cart identifiers.** Keep them outside the repository, never
post them or the report's examples anywhere, and delete them when you finish. To ask for help, share
only the codes and their counts.

## Decide

Look up **every** code under `counts` in the three lists below. The worst one decides.

- Any code is under "Stop", or in none of the lists: stop.
- Any code is under "Held units": stop, and reconcile every reservation it names. Only a later attempt
  that meets [every condition there](#3-decide-on-a-new-attempt) can go on.
- Every code is under "Continue": go on with the switch.

**Stopping never decides whether the old version may reopen.** Only what has already run does. Follow
[Stop before the switch](../../UPGRADING.md#stop-before-the-switch) each time.

### Continue

The new version finishes these by itself, or they hold no stock.

| Code | What happened | After the switch |
| --- | --- | --- |
| `rename_unstamped`, `rename_pending_credit`, `rename_credited`, `rename_credited_stamp_present` | A SKU change was interrupted while its units were moving. | The scheduled maintenance finishes it, usually within two rounds. |
| `rename_source_holds` | A SKU change is waiting for a cart or order that still holds the old SKU. | Finishes once that hold is sold or released. If the same SKU is also listed under "Held units" below, it waits for as long as that hold stays. |
| `pending_reserve` | An add to cart stopped before it took any stock. | Can stay for good. Harmless. |
| `unarchived_reserve_success`, `unarchived_reserve_failure` | A cart hold was given back, or refused, and the last note about it is missing. | Can stay for good. Harmless. |
| `pending_movement_witness` | A stock or cart quantity change was applied, and only its answer is missing. | Can stay for good. The count is right. |
| `pending_movement`, `pending_movement_missing_subject` | A stock or cart quantity change was asked for and not applied. | Can stay for good. If the `id` starts with `stock:`, someone changed stock in the admin and it did not go through: check that SKU's count. |
| `unbacked_live_owner` | A SKU change or a new product stopped after it reserved a SKU name. | Can stay until another product takes that SKU. No stock is involved. |
| `transfer_receipt_history_review` | A SKU has received 256 renames. | Stays. It matters only together with `rename_receipt_review`. |

`settlement_marker` and `owner_withdrawal_pending` are ordinary interruptions too, and the new
version finishes them the next time that reservation or SKU is used. **But only the new version writes
them.** Before the first switch to a version with this check, either one, or `settlement_conflict`,
means that the new version has already written to this store. Do not switch and do not reopen the old
version: keep the store closed and follow
[Stop before the switch](../../UPGRADING.md#stop-before-the-switch). A report without these codes does
not show the opposite, because the new version clears them as it finishes.

### Held units

| Code | What happened |
| --- | --- |
| `hold_without_deadline` | An add took stock and never reached its cart line. |
| `hold_long_expired` | A cart hold is more than 24 hours past its deadline, so expiry is not finding it. |
| `pending_reserve_with_hold` | An add took stock and did not record its answer. |
| `reserve_failure_with_hold` | An add was refused, but its stock was taken. |
| `terminal_hold_residue` | A finished reservation still has its hold. `"state": "committed"` says the units were sold: check that below. Otherwise they were never given back. |

These units count as held, so the store sells fewer than it has. It never sells more. If a cart still
has the add, its expiry may give the units back, but nothing here can promise that. **If no cart has it,
no version gives them back by itself.** The same request, sent again, returns many of them but not all,
and none once that cart has checked out. The switch does not repair them, and there is no repair tool yet.

The report cannot see carts or orders, so it cannot tell these cases apart. **Do not switch on the
attempt that first shows them.** First follow
[Stop before the switch](../../UPGRADING.md#stop-before-the-switch). Then account for every
reservation, one by one.

None of these shows that units are stranded, or that a hold is one you have already looked at:

- a day, or any other time, has passed;
- the same SKU has the same quantity held, or sold in a paid order: it can be another reservation;
- a cart or an order contains the reservation's text: it can be in a product title;
- the list is shorter than last time, or most of it is familiar.

#### 1. List every held reservation

This prints one line for each: the reservation, the code, its state, the full SKU, the quantity and
the full request key. It reads the SKU and key from the copy, so none is cut short. If findings are
missing or a reservation cannot be read, it prints only a message and there is no list.

```bash
python3 - "$check/second.sqlite" "$check/report.json" > "$check/held.txt" <<'PY'
import json, pathlib, sqlite3, sys

HELD = ("hold_without_deadline", "hold_long_expired", "pending_reserve_with_hold",
        "reserve_failure_with_hold", "terminal_hold_residue")
copy, report = pathlib.Path(sys.argv[1]).resolve(strict=True), json.load(open(sys.argv[2]))
if report.get("examples_omitted") != 0:
    sys.exit("No list: the report is incomplete. If examples_omitted is not 0, add --examples 1000000.")
db, lines = sqlite3.connect(copy.as_uri() + "?mode=ro", uri=True), []
for found in report["examples"]:
    if found["code"] in HELD:
        row = db.execute("SELECT data FROM _plugin_storage WHERE plugin_id = 'otta' AND "
                         "collection = 'reservation_index' AND id = ?", (found["reservation"],)).fetchone()
        if row is None:
            sys.exit("No list: a reservation cannot be read in full. Ask for help.")
        index = json.loads(row[0])
        lines.append(json.dumps([found["reservation"], found["code"], found.get("state"),
                                 index["sku"], found["qty"], index["idempotencyKey"]]))
for line in sorted(lines):
    print(line)
PY
```

#### 2. Find the cart or order behind each one

**First, look for leads.** Put the reservations in this query, each in single quotes with commas between.
It only reads, but it reads every cart and order once for each reservation, so ask about a few at a time
in a large store.

```bash
npx wrangler d1 execute <your-database-name> --remote --command \
  "WITH held AS (SELECT id, json_extract(data, '$.idempotencyKey') AS request, json_extract(data, '$.sku') AS sku FROM _plugin_storage WHERE plugin_id = 'otta' AND collection = 'reservation_index' AND id IN ('<reservation>', '<reservation>')) SELECT held.id AS reservation, found.collection, found.id, json_extract(found.data, '$.state') AS state, (SELECT json_extract(hold.value, '$.orderId') FROM _plugin_storage AS stock, json_each(stock.data, '$.holds') AS hold WHERE stock.plugin_id = 'otta' AND stock.collection = 'inventory' AND stock.id = held.sku AND json_extract(hold.value, '$.reservationId') = held.id) AS hold_order FROM held LEFT JOIN _plugin_storage AS found ON found.plugin_id = 'otta' AND ((found.collection IN ('orders', 'carts') AND instr(found.data, held.id) > 0) OR (found.collection = 'carts' AND EXISTS (SELECT 1 FROM json_each(found.data, '$.mutations') AS step WHERE step.key = held.request AND json_extract(step.value, '$.completed') = 0 AND json_extract(step.value, '$.abandoned') IS NULL))) ORDER BY held.id"
```

Every reservation you asked about must come back, with an empty `collection` when no cart or order
mentions it. `hold_order` is the order that the hold itself names. **A match is only a place to look.** The
query finds the text anywhere in a cart or order, so it never shows who owns the units.

| Code and state | What the query finds | What it means |
| --- | --- | --- |
| `terminal_hold_residue`, `committed` | Anything, or nothing | Not known yet. Run the next query. |
| Any other | An order, or a `hold_order` | Not explained. The order may own these units. |
| Any other | A cart | Not explained. The cart may own these units, and the match does not show that expiry will return them. |
| Any other | Nothing, and no `hold_order` | **Perhaps stranded.** Check it against the shelf. |

**Then check every `committed` line.** This query also only reads. It looks for the one order item that owns
the reservation:

```bash
npx wrangler d1 execute <your-database-name> --remote --command \
  "WITH held AS (
    SELECT saved.id AS reservation, json_extract(saved.data, '$.sku') AS sku,
      json_extract(saved.data, '$.terminalState') AS settled,
      json_extract(hold.value, '$.qty') AS qty, json_extract(hold.value, '$.orderId') AS hold_order
    FROM _plugin_storage AS saved
    LEFT JOIN _plugin_storage AS stock ON stock.plugin_id = 'otta' AND stock.collection = 'inventory'
      AND stock.id = json_extract(saved.data, '$.sku')
    LEFT JOIN json_each(stock.data, '$.holds') AS hold
      ON json_extract(hold.value, '$.reservationId') = saved.id
    WHERE saved.plugin_id = 'otta' AND saved.collection = 'reservation_index'
      AND saved.id IN ('<reservation>', '<reservation>')
  ), named AS (
    SELECT held.reservation, found.id, found.data FROM held
    JOIN _plugin_storage AS found ON found.plugin_id = 'otta' AND found.collection = 'orders'
      AND instr(found.data, held.reservation) > 0
    WHERE EXISTS (SELECT 1 FROM json_tree(found.data) AS part WHERE part.atom = held.reservation)
  ), items AS (
    SELECT named.reservation, named.id, named.data, item.value AS item FROM named
    JOIN json_each(named.data, '$.items') AS item
      ON json_extract(item.value, '$.reservationId') = named.reservation
  )
  SELECT held.reservation, held.sku, held.qty, items.id AS order_id,
    json_extract(items.data, '$.state') AS state,
    CASE
      WHEN held.settled IS NOT 'committed' THEN 'not proven: not committed'
      WHEN held.qty IS NULL THEN 'not proven: hold not found'
      WHEN (SELECT count(*) FROM named WHERE named.reservation = held.reservation) <> 1 THEN 'not proven: no order, or several'
      WHEN (SELECT count(*) FROM items AS every WHERE every.reservation = held.reservation) <> 1 THEN 'not proven: no item, or several'
      WHEN held.hold_order IS NOT items.id THEN 'not proven: the hold does not name this order'
      WHEN json_extract(items.item, '$.fulfillmentKind') IS NOT 'physical' THEN 'not proven: not a physical item'
      WHEN json_extract(items.item, '$.sku') IS NOT held.sku THEN 'not proven: another SKU'
      WHEN json_extract(items.item, '$.quantity') IS NOT held.qty THEN 'not proven: another quantity'
      WHEN coalesce(json_extract(items.data, '$.state'), '') NOT IN ('paid', 'processing', 'shipped', 'delivered', 'completed') THEN 'not proven: the order is not in a paid state'
      WHEN json_extract(items.data, '$.cancellation') IS NOT NULL THEN 'not proven: cancellation on the order'
      WHEN json_type(items.data, '$.refunds') IS NOT 'array' THEN 'not proven: refunds unknown'
      WHEN EXISTS (SELECT 1 FROM json_each(items.data, '$.refunds') AS refund WHERE json_extract(refund.value, '$.status') IS NOT 'voided') THEN 'not proven: refund on the order'
      ELSE 'sold'
    END AS result
  FROM held LEFT JOIN items ON items.reservation = held.reservation
  ORDER BY held.reservation"
```

| `result` | What it means |
| --- | --- |
| `sold`, with the SKU and quantity on its line in `held.txt` | **Sold.** The count is right: only a leftover note says "held". These units are not missing, so never count them as stranded. |
| `not proven`, for any reason | Not explained. It is not stranded either, even if no order was found. |
| An error, or no row for that reservation | Not explained. |

`sold` means that one order, and no other, has this reservation, on one physical item with the full SKU and
quantity. The hold names that order too, the order was paid, and no cancellation or refund is on it. Even a
partial refund needs a person to look: ask for help.

For units that may be stranded, compare the SKU with the shelf. This reads the store's numbers, also
while the store is closed:

```bash
npx wrangler d1 execute <your-database-name> --remote --command \
  "SELECT id AS sku, json_extract(data, '$.onHand') AS on_hand, (SELECT sum(json_extract(value, '$.qty')) FROM json_each(data, '$.holds')) AS held FROM _plugin_storage WHERE plugin_id = 'otta' AND collection = 'inventory' AND id IN (SELECT json_extract(data, '$.sku') FROM _plugin_storage WHERE plugin_id = 'otta' AND collection = 'reservation_index' AND id IN ('<reservation>', '<reservation>'))"
```

The shelf should hold `on_hand` plus `held`, minus the units on "Sold" lines for that SKU, plus the units
in paid orders you have not shipped yet. `held` covers open carts, unpaid orders and the stranded units.
**If the shelf differs, or stock moved while you counted, those units are not explained.**

Write down what you found beside each line, and keep it with `held.txt`.

#### 3. Decide on a new attempt

If any reservation is not explained, stay on the version you have. Ask for help with the codes and
counts, or try again later: its cart or order may have finished by then.

Otherwise close the store again and make a complete new attempt: new folder, new copies, new report,
new list. If the list has any lines, go on only if **all** of these hold:

1. You ran both queries again for the **new** list, with the store closed. An order or a cart can have
   taken a reservation since.
2. Every line is sold, or perhaps stranded with a shelf count that agrees with this attempt's numbers. Your
   earlier notes help only with a line that is the same in both lists, from the reservation to the
   request key. This shows the lines that are not:

   ```bash
   diff ../otta-check/attempt-1/held.txt ../otta-check/attempt-2/held.txt
   ```

   A line marked `>` is new or changed. Treat it as one you have never seen.
3. Whoever answers for the stock accepts that the stranded units stay off sale after the switch, for
   as long as there is no repair.

If one line fails, or you are not sure, stop again.

**Never add the units back by hand.** If the original request is ever sent again, it can return them
too, and the store would then sell units it does not have.

### Stop

Every other code, including any that starts with `invalid_`, `unlinked_` or `duplicate_`, or ends in
`_conflict`, `_review` or `_mismatch` (except `transfer_receipt_history_review` above). The records
disagree or cannot be read, and neither the report nor the new version can say which one is right.

Do not switch. Follow [Stop before the switch](../../UPGRADING.md#stop-before-the-switch), which says
whether the old version may reopen, keep the whole folder, and ask for help with the codes and counts.
Do not edit documents, delete them or correct counts to make a finding go away: that destroys the only
evidence of what happened.

## After the switch

Copy and report again after 30 minutes, when the maintenance has run at least twice. The store is
open now, so an order during the copy ends it with `CHANGED`. Just run it again at a quieter moment.
**From here on, never reopen the old version**, whatever the report says.

| What you find | What to do |
| --- | --- |
| Codes marked "can stay" above, `settlement_marker`, `owner_withdrawal_pending` | Nothing. They are ordinary now. |
| `rename_source_holds` | Nothing while the hold is live. If that SKU is also under "Held units", it waits for as long as that hold stays. |
| The other renames under "Continue" | They should be gone. If not, copy and report again 30 minutes later. If one is still there, ask for help. |
| Held units, on a line that is the same as one you accepted before the switch | Expected. The switch does not repair them. |
| Any other held units | An add may have stopped a moment ago. Report again after 30 minutes, then list and find each one [as above](#1-list-every-held-reservation). The store can stay open: it sells fewer units than it has, never more. If one stays unexplained, ask for help. |
| A code under "Stop", or one that is not on this page | Close the store with the maintenance Worker, take a new bookmark, and ask for help. |
| Exit 2, or a copy that keeps failing | You have no result, which is not a clean one. Fix what the message says and try again. Until it works, treat the switch as unchecked. |

**Keep every copy, report and list until nothing is left to explain.** They are the only record of what
the store looked like before. Then delete them, except the last `held.txt` and your notes while any of
those units are still held: the next upgrade needs them. Do not correct counts or edit documents in the
meantime.

If the old version wrote after the report, the report no longer describes the store. Before the
switch, start again from the drain checks. After it, close the store, copy, report, and compare the
affected SKUs with a physical count before you reopen the new version.

## Going back

**There is no tested way back to the old version once the new one has written.** The old version
ignores a settlement the new one left on the SKU, does not know that a SKU claim is being withdrawn,
and can lose the record of a stock change that is still being finished. That holds from the new
version's first write, and also when you cannot tell whether it has written. A clean report does not
make it safe: the report checks for unfinished work, not for what an older version can read. Neither
does an error or an unclear result.

Prefer a fixed new version. Restoring the Time Travel bookmark is consistent, but it discards every
order, cart and customer since. Keep the store closed while you decide.

## What the report cannot tell you

- That every old writer has stopped. That is what the drain checks are for.
- That stock is right. It checks that the records agree with each other, not with your shelves.
- What happened in carts, orders or payments. It does not read them, and it takes an order's own hold
  as correct.
- How old a copy is. A deadline is compared with the time you run the report. For a copy made
  earlier, pass that time: `--now 2026-12-22T18:00:00Z`.
- Anything about a store on Postgres. It reads SQLite only, and copying the table across has not
  been tried.

## How this was tested

- [Report tests](../../packages/store-emdash/test/inventory-cutover-report.test.ts): healthy stores,
  interrupted work, holds stranded the way older releases strand them, and damaged records.
- [Copy tests](../../packages/store-emdash/test/inventory-snapshot.test.ts): paging, writes during
  the copy, failed queries and a search table, with a stand-in for Wrangler.
- The commands on this page for held units and for a second attempt have no automated test. They were
  run by hand on local D1 databases with both Wrangler versions, on holds that the release before this
  one had left behind. The two queries that look for owners were also run there on made-up records, such as
  a reservation that appears only in a title.
- [Rename tests](../../packages/store-emdash/test/interrupted-rename-recovery-cases.ts): a rename
  stopped after every storage call, and its recovery stopped after every call too. See also the
  [carry](../../packages/store-emdash/test/sku-rename-ledger.dialects.test.ts) and
  [crash](../../packages/store-emdash/test/product-commerce-crash-seams.dialects.test.ts) tests.

```bash
env -u PG_CONNECTION_STRING pnpm exec vitest run --project store-emdash \
  packages/store-emdash/test/inventory-cutover-report.test.ts \
  packages/store-emdash/test/inventory-snapshot.test.ts
```
