# Checking stock records before a coordinated switch

[UPGRADING](../../UPGRADING.md#releases-that-change-how-stock-is-written) says when to close the
store, run this check and switch. This page explains the two scripts it uses, what each finding
means, and whether you can go on.

Neither script changes anything in the store. You need Python 3.9 or newer, Node, and the Wrangler
login you deploy with. The scripts were tested on local D1 databases with Wrangler 4.110.0 and
4.131.1, one with a product search table. **They have never been run against a live D1 database.**

## Copy the records

`scripts/copy-inventory-snapshot.py` copies the documents the report reads into a new local SQLite
file. Run it from the store's repository, so that it uses the store's own Wrangler:

```bash
python3 ../otta-release/scripts/copy-inventory-snapshot.py <your-database-name> ../otta-check/first.sqlite
```

It asks for pages of rows through `wrangler d1 execute --remote --json`, and every query only
reads. D1's own export is no use here: Cloudflare
[does not support it](https://developers.cloudflare.com/d1/best-practices/import-export-data/) for
a database with virtual tables, and product search creates some.

It copies plugin `otta` and six collections: `inventory`, `reservation_keys`, `reservation_index`,
`inventory_movements`, `product_commerce` and `sku_owners`. For each one it compares the number of
documents, their size and the sum of their revisions before the first page, after the last page and
in the local file. If any of them differ, it stops and leaves no file. `--compare <earlier file>`
also checks every document's revision and contents against an earlier copy.

| Exit | Meaning |
| --- | --- |
| 0 | The copy matches the database, and the earlier copy if you gave one. |
| 1 | `CHANGED`: something wrote to these documents. Find out what before you go on. |
| 2 | `FAILED`: there is no usable copy. The message says why. |

A store deployed by hand adds `--config wrangler.local.jsonc`. To rehearse on Wrangler's local
database, add `--local .wrangler/state`.

## Run the report

```bash
python3 ../otta-release/scripts/check-inventory-cutover.py ../otta-check/second.sqlite > ../otta-check/report.json
echo $?
```

| Exit | `status` | What to do |
| --- | --- | --- |
| 0 | `no_findings` | Continue. |
| 1 | `review` | Look up every code under `counts` below. |
| 2 | `inconclusive` | Stop. `error` says why. |

`counts` covers everything. `examples` lists the documents behind it, at most 100 unless you raise
`--examples`.

The report stops with exit 2 above 100,000 documents, 64 MiB or 30 seconds. A large healthy store
can pass those, so the copy script prints the report command with higher limits when they are
needed. You can set them yourself with `--max-rows`, `--max-bytes` and `--seconds`. The limit of
1 MiB for one document is fixed: if the report stops on it, stop the upgrade and ask for help.

**The files contain product, stock and cart identifiers.** Keep them outside the repository, never
post them or the report's examples anywhere, and delete them when you finish. To ask for help, share
only the codes and their counts.

## Decide

Go through the three lists in order. One finding from "Stop" is enough to stop.

### Continue

The new version finishes these, or they hold no stock.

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
means that the new version has already written to this store. Do not reopen the old version. Follow
"You merged first, by mistake" in UPGRADING.

### Held units

| Code | What happened |
| --- | --- |
| `hold_without_deadline` | An add took stock and never reached its cart line. |
| `hold_long_expired` | A cart hold is more than 24 hours past its deadline, so expiry is not finding it. |
| `pending_reserve_with_hold` | An add took stock and did not record its answer. |
| `reserve_failure_with_hold` | An add was refused, but its stock was taken. |
| `terminal_hold_residue` | A finished reservation still has its hold. With `"state": "committed"` the units were sold and the count is right. Otherwise they were never given back. |

These units count as held, so the store sells fewer than it has. It never sells more. If the cart
still remembers the add, its expiry gives the units back. **If it does not, no version gives them back
by itself.** The same request, sent again, returns many of them but not all, and none once that cart
has checked out. The report cannot see carts, so it cannot tell these cases apart.

1. The first time, stop: reopen the old version as UPGRADING describes. Write down each SKU and
   `qty`, and keep the list private.
2. Try the upgrade again a day or more later. What has gone was still being finished.
3. What remains is stranded. If every one is on your list, you may continue: the switch makes them
   neither better nor worse. Anything new goes on the list and you stop again.

Do not add the units back by hand. If the original request is ever sent again, it can return them too,
and the store would then sell units it does not have. There is no repair tool yet.

### Stop

Every other code, including any that starts with `invalid_`, `unlinked_` or `duplicate_`, or ends in
`_conflict`, `_review` or `_mismatch` (except `transfer_receipt_history_review` above). The records
disagree or cannot be read, and neither the report nor the new version can say which one is right.

Reopen the old version, keep the copy and the report, and ask for help with the codes and counts. Do
not edit documents, delete them or correct counts to make a finding go away: that destroys the only
evidence of what happened.

## After the switch

Copy and report again after 30 minutes, when the maintenance has run at least twice. The store is
open now, so an order during the copy ends it with `CHANGED`. Just run it again at a quieter moment.
The renames should be gone, nothing should be new under "Stop", and the findings marked "can stay"
may still be there.

If the old version wrote after the report, the report no longer describes the store. Before the
switch, start again from the drain checks. After it, close the store, copy, report, and compare the
affected SKUs with a physical count before you reopen.

## Going back

**There is no tested way back to the old version once the new one has written.** The old version
ignores a settlement the new one left on the SKU, does not know that a SKU claim is being withdrawn,
and can lose the record of a stock change that is still being finished. A clean report does not make
it safe: the report checks for unfinished work, not for what an older version can read.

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
- [Rename tests](../../packages/store-emdash/test/interrupted-rename-recovery-cases.ts): a rename
  stopped after every storage call, and its recovery stopped after every call too. See also the
  [carry](../../packages/store-emdash/test/sku-rename-ledger.dialects.test.ts) and
  [crash](../../packages/store-emdash/test/product-commerce-crash-seams.dialects.test.ts) tests.

```bash
env -u PG_CONNECTION_STRING pnpm exec vitest run --project store-emdash \
  packages/store-emdash/test/inventory-cutover-report.test.ts \
  packages/store-emdash/test/inventory-snapshot.test.ts
```
