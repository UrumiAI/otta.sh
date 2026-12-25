#!/usr/bin/env python3
"""Report inventory protocol findings in a detached, local EmDash SQLite snapshot."""

import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import time

INVENTORY = "inventory"
KEYS = "reservation_keys"
INDEX = "reservation_index"
MOVEMENTS = "inventory_movements"
PRODUCTS = "product_commerce"
OWNERS = "sku_owners"
COLLECTIONS = (INVENTORY, KEYS, INDEX, MOVEMENTS, PRODUCTS, OWNERS)
MAX_UNITS = 2**53 - 1
MOVEMENT_RING = 256
TRANSFER_RING = 256
SETTLED = ("committed", "released")
MAX_ROW_BYTES = 1024 * 1024
# Expiry runs every few minutes. A cart hold this far past its deadline is not one it finds.
LONG_EXPIRED = timedelta(hours=24)


def text(value):
    return isinstance(value, str) and bool(value)


def object_or_empty(value):
    return value if isinstance(value, dict) else {}


def units(value, minimum=0):
    return type(value) is int and minimum <= value <= MAX_UNITS


def unique_members(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def reject_constant(_value):
    raise ValueError("non-JSON constant")


class Findings:
    def __init__(self, limit, seconds):
        self.counts = Counter()
        self.examples = []
        self.limit = limit
        self.deadline = time.monotonic() + seconds

    def check_time(self):
        if time.monotonic() >= self.deadline:
            raise ValueError("inspection time limit reached")

    def add(self, code, collection, key, **details):
        self.counts[code] += 1
        if len(self.examples) < self.limit:
            example = dict(code=code, collection=collection, id=key, **details)
            self.examples.append({
                name: value[:240] + "…" if isinstance(value, str) and len(value) > 240 else value
                for name, value in example.items()
            })


def read_snapshot(path, plugin, max_rows, max_bytes, out):
    path = path.resolve(strict=True)
    if not path.is_file():
        raise ValueError("snapshot must be a local SQLite file")
    for suffix in ("-wal", "-shm", "-journal"):
        if Path(str(path) + suffix).exists():
            raise ValueError("SQLite sidecar found; use a detached backup")
    rows = {collection: {} for collection in COLLECTIONS}
    counts = dict.fromkeys(COLLECTIONS, 0)
    count = size = 0
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA query_only = ON")
        db.execute("PRAGMA trusted_schema = OFF")
        db.set_progress_handler(lambda: time.monotonic() >= out.deadline, 1000)
        # Require the actual storage table. A similarly named view can hide rows.
        if db.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_plugin_storage'"
        ).fetchone() is None:
            raise ValueError("missing EmDash _plugin_storage table")
        fields = {row[1]: row[5] for row in db.execute("PRAGMA table_info('_plugin_storage')")}
        if (
            [fields.get(field) for field in ("plugin_id", "collection", "id")] != [1, 2, 3]
            or not {"data", "revision"} <= fields.keys()
        ):
            raise ValueError("unexpected EmDash _plugin_storage schema")
        for collection in COLLECTIONS:
            query = """
                WITH documents AS (
                    SELECT id, data, coalesce(length(CAST(id AS BLOB)), 0) +
                                     coalesce(length(CAST(data AS BLOB)), 0) AS bytes
                    FROM _plugin_storage WHERE plugin_id = ? AND collection = ?
                    ORDER BY id LIMIT ?
                )
                SELECT bytes, CASE WHEN bytes <= ? THEN id END,
                              CASE WHEN bytes <= ? THEN data END
                FROM documents
            """
            for length, key, raw in db.execute(
                query, (plugin, collection, max_rows - count + 1, MAX_ROW_BYTES, MAX_ROW_BYTES)
            ):
                out.check_time()
                count += 1
                counts[collection] += 1
                size += length
                if count > max_rows or size > max_bytes or length > MAX_ROW_BYTES:
                    raise ValueError("selected rows exceeded the row or byte limit")
                if not text(key):
                    out.add("invalid_row_id", collection, None)
                    continue
                if key in rows[collection]:
                    raise ValueError("duplicate storage row id")
                try:
                    doc = None
                    if isinstance(raw, str):
                        doc = json.loads(
                            raw, object_pairs_hook=unique_members, parse_constant=reject_constant
                        )
                except (ValueError, RecursionError):
                    doc = None
                if not isinstance(doc, dict):
                    out.add("invalid_document", collection, key)
                    rows[collection][key] = None  # Keep the id for duplicate detection.
                else:
                    rows[collection][key] = doc
    if count == 0:
        raise ValueError("no selected Otta rows; verify snapshot and plugin id")
    return counts, rows


def reserve_result(result, rid):
    return (
        result.get("ok") is True and text(rid) and result.get("reservationId") == rid
    ) or (result.get("ok") is False and result.get("reason") == "OUT_OF_STOCK")


def valid_reserve(row):
    rid = row.get("reservationId")
    if row.get("state") == "claimed":
        return (
            text(rid) and text(row.get("sku")) and units(row.get("qty"), 1)
            and text(row.get("claimedAt"))
        )
    result = object_or_empty(row.get("result"))
    return (
        row.get("state") == "terminal" and "reservationId" in row
        and (rid is None or text(rid)) and text(row.get("recordedAt"))
        and reserve_result(result, rid)
    )


def valid_index(row):
    return (
        text(row.get("sku")) and text(row.get("idempotencyKey"))
        and ("terminalState" not in row or row["terminalState"] in (*SETTLED, "failed"))
    )


def movement_result(claim, value):
    result = object_or_empty(value)
    if claim["kind"] == "adjust":
        return reserve_result(result, claim["reservationId"])
    if result.get("ok") is True:
        return units(result.get("onHand"))
    if result.get("ok") is not False:
        return False
    reason = result.get("reason")
    return reason == "UNKNOWN_SKU" or (
        units(result.get("onHand")) and (
            reason == "STALE_ON_HAND"
            or (reason == "INSUFFICIENT_STOCK" and claim["direction"] == "removal")
        )
    )


def valid_movement(ident, claim):
    kind = claim.get("kind")
    if kind not in ("stock", "adjust") or not ident.startswith(f"{kind}:") or not ident.split(":", 1)[1]:
        return False
    if not (text(claim.get("sku")) and text(claim.get("createdAt"))):
        return False
    if "evictionSafe" in claim and claim["evictionSafe"] is not True:
        return False
    if kind == "stock":
        valid = (
            claim.get("direction") in ("restock", "removal") and units(claim.get("qty"), 1)
            and ("expectedOnHand" not in claim or units(claim["expectedOnHand"]))
        )
    else:
        valid = (
            text(claim.get("reservationId")) and text(claim.get("reserveKey"))
            and units(claim.get("fromQty"), 1) and units(claim.get("toQty"), 1)
        )
    applied = object_or_empty(claim.get("applied"))
    return valid and (
        "applied" not in claim or (
            text(applied.get("appliedAt")) and movement_result(claim, applied.get("result"))
        )
    )


def valid_rename_ledger(ident, row):
    sku, token, direction = row.get("sku"), row.get("token"), row.get("direction")
    if not text(sku) or not text(token) or direction not in ("rename_out", "rename_in"):
        return False
    prefix, suffix = f"rename:{direction}:", f":{sku}"
    if not ident.startswith(prefix) or not ident.endswith(suffix):
        return False
    command = ident[len(prefix):-len(suffix)]
    token_prefix = f"sku-rename:{command}:"
    endpoints = token[len(token_prefix):]
    return (
        text(command) and token.startswith(token_prefix) and row.get("outcome") == "ok"
        and text(row.get("createdAt")) and units(row.get("qty"), 1)
        and units(row.get("resultOnHand")) and (
            (endpoints.startswith(f"{sku}->") and row["resultOnHand"] == 0)
            # A retry records the target's count as it finds it. Some of the units it
            # brought may have been sold by then, so the count can be below qty.
            if direction == "rename_out" else endpoints.endswith(f"->{sku}")
        )
    )


def checked_rows(rows, collection, out, valid, code):
    accepted = {}
    for key, row in rows[collection].items():
        out.check_time()
        if row is None:
            continue
        if valid(key, row):
            accepted[key] = row
        else:
            out.add(code, collection, key)
    return accepted


def inspect_inventory(inventory, movements, out):
    holds, markers, totals, stamps, rings, receipt_targets = {}, {}, {}, {}, {}, {}
    uncertain_receipts = set()
    for sku, doc in inventory.items():
        out.check_time()
        on_hand = doc.get("onHand")
        total = on_hand if units(on_hand) else MAX_UNITS + 1
        valid = doc.get("sku") == sku and isinstance(doc.get("holds", {}), (dict, type(None)))
        for key, hold in object_or_empty(doc.get("holds")).items():
            out.check_time()
            hold = object_or_empty(hold)
            rid, qty = hold.get("reservationId"), hold.get("qty")
            if not (
                text(key) and text(rid) and rid not in holds and units(qty, 1)
                and text(hold.get("createdAt")) and "expiresAt" in hold and "orderId" in hold
                and (hold.get("expiresAt") is None or text(hold["expiresAt"]))
                and ("lastMovementKey" not in hold or text(hold["lastMovementKey"]))
                and (
                    (hold.get("state") == "held" and hold.get("orderId") is None)
                    or (hold.get("state") == "adopted" and text(hold.get("orderId")))
                )
            ):
                valid = False
                continue
            holds[rid] = (sku, key, hold)
            total += qty

        valid &= isinstance(doc.get("pendingSettlements", {}), dict)
        for rid, state in object_or_empty(doc.get("pendingSettlements")).items():
            out.check_time()
            if text(rid) and state in SETTLED and rid not in markers:
                markers[rid] = (sku, state)
            else:
                valid = False

        if "transferOut" in doc:
            stamp = object_or_empty(doc["transferOut"])
            target = stamp.get("toSku")
            if (
                text(target) and target != sku and units(stamp.get("qty"), 1)
                and text(stamp.get("token")) and stamp["token"].startswith("sku-rename:")
                and stamp["token"].endswith(f":{sku}->{target}")
            ):
                stamps[sku] = stamp
            else:
                out.add("invalid_transfer_stamp", INVENTORY, sku)
        if "renameAllocationId" in doc and not text(doc["renameAllocationId"]):
            valid = False
        if not valid or total > MAX_UNITS:
            out.add("invalid_inventory", INVENTORY, sku)
        else:
            totals[sku] = total

        receipts = doc.get("appliedTransfers", [])
        if (
            not isinstance(receipts, list) or len(receipts) > TRANSFER_RING
            or any(
                not text(token) or not token.startswith("sku-rename:") or not token.endswith(f"->{sku}")
                for token in receipts
            )
            or len(set(receipts)) != len(receipts)
        ):
            out.add("invalid_transfer_receipts", INVENTORY, sku)
            uncertain_receipts.add(sku)
        else:
            if len(receipts) == TRANSFER_RING:
                out.add("transfer_receipt_history_review", INVENTORY, sku)
                uncertain_receipts.add(sku)
            for token in receipts:
                if token in receipt_targets:
                    out.add("duplicate_transfer_receipt", INVENTORY, sku, token=token)
                receipt_targets[token] = sku

        ring = doc.get("appliedMovements", [])
        if not isinstance(ring, list) or len(ring) > MOVEMENT_RING:
            out.add("invalid_movement_ring", INVENTORY, sku)
            continue
        witnesses = set()
        for witness in ring:
            out.check_time()
            witness = object_or_empty(witness)
            kind, key, result = (witness.get(field) for field in ("kind", "key", "result"))
            ident = f"{kind}:{key}" if kind in ("stock", "adjust") and text(key) else None
            claim = movements.get(ident)
            if (
                claim is None or claim["sku"] != sku or ident in witnesses
                or not movement_result(claim, result)
                or ("applied" in claim and claim["applied"]["result"] != result)
            ):
                out.add("invalid_movement_witness", INVENTORY, sku, movement=ident)
            else:
                witnesses.add(ident)
        rings[sku] = (len(ring), witnesses)
    return holds, markers, totals, stamps, rings, receipt_targets, uncertain_receipts


def inspect_reservations(reserves, indices, inventory, holds, markers, now, out):
    for rid, (sku, state) in markers.items():
        out.check_time()
        index = indices.get(rid, {})
        reserve = reserves.get(index.get("idempotencyKey"), {})
        archived = index.get("terminalState") == state
        matches = (
            index.get("sku") == sku and index.get("terminalState", state) == state
            and reserve.get("state") == "terminal" and reserve["reservationId"] == rid
            and reserve["result"]["ok"] is True
            and rid not in holds
        )
        out.add(
            "settlement_marker" if matches else "settlement_conflict", INVENTORY, sku,
            reservation=rid, state=state, archived=archived,
        )

    # A cart hold counts as stranded only when nothing else already explains it.
    for rid, (sku, key, hold) in holds.items():
        out.check_time()
        index, reserve = indices.get(rid, {}), reserves.get(key, {})
        if (index.get("sku"), index.get("idempotencyKey"), reserve.get("reservationId")) != (sku, key, rid):
            out.add("unlinked_hold", INVENTORY, sku, reservation=rid)
        elif "terminalState" in index:
            out.add("terminal_hold_residue", INVENTORY, sku, reservation=rid, qty=hold["qty"],
                    state=index["terminalState"])
        elif not (
            hold["state"] == "held"
            and reserve.get("state") == "terminal" and reserve["result"]["ok"]
        ):
            continue
        elif hold["expiresAt"] is None:
            # The add never reached its cart line. If its cart has given up on it too,
            # which this report cannot see, nothing but the same request returns it.
            out.add("hold_without_deadline", INVENTORY, sku, reservation=rid, qty=hold["qty"])
        else:
            try:
                long_expired = now - instant(hold["expiresAt"]) > LONG_EXPIRED
            except ValueError:
                out.add("invalid_hold_deadline", INVENTORY, sku, reservation=rid)
                continue
            if long_expired:
                out.add("hold_long_expired", INVENTORY, sku, reservation=rid, qty=hold["qty"])

    for key, reserve in reserves.items():
        out.check_time()
        rid = reserve["reservationId"]
        index = indices.get(rid, {})
        linked = index.get("idempotencyKey") == key and index.get("sku") in inventory
        terminal = index.get("terminalState")
        if reserve["state"] == "claimed":
            if reserve["sku"] not in inventory or (
                index and (not linked or reserve["sku"] != index["sku"] or terminal is not None)
            ):
                out.add("reserve_claim_conflict", KEYS, key, reservation=rid)
            if rid in holds:
                out.add("pending_reserve_with_hold", KEYS, key, reservation=rid,
                        sku=reserve["sku"], qty=holds[rid][2]["qty"])
            else:
                out.add("pending_reserve", KEYS, key, reservation=rid)
        elif reserve["result"]["ok"]:
            if not linked or terminal == "failed":
                out.add("unlinked_reserve_success", KEYS, key, reservation=rid)
            elif rid not in holds and rid not in markers and terminal is None:
                out.add("unarchived_reserve_success", KEYS, key, reservation=rid)
        elif rid is not None:
            if not linked or terminal in SETTLED or rid in markers:
                out.add("reserve_failure_review", KEYS, key, reservation=rid)
            elif terminal is None and rid in holds:
                out.add("reserve_failure_with_hold", KEYS, key, reservation=rid,
                        sku=index["sku"], qty=holds[rid][2]["qty"])
            elif terminal is None:
                out.add("unarchived_reserve_failure", KEYS, key, reservation=rid)

    for rid, index in indices.items():
        out.check_time()
        if reserves.get(index["idempotencyKey"], {}).get("reservationId") != rid:
            out.add("unlinked_reservation_index", INDEX, rid)


def inspect_movements(movements, indices, inventory, holds, rings, out):
    for rid, (sku, reserve_key, hold) in holds.items():
        out.check_time()
        if "lastMovementKey" not in hold:
            continue
        ident = f"adjust:{hold['lastMovementKey']}"
        claim = movements.get(ident, {})
        if (claim.get("sku"), claim.get("reservationId"), claim.get("reserveKey"), claim.get("toQty")) != (
            sku, rid, reserve_key, hold["qty"]
        ):
            out.add("unlinked_hold_movement", INVENTORY, sku, movement=ident, reservation=rid)

    for ident, claim in movements.items():
        out.check_time()
        kind, sku = claim["kind"], claim["sku"]
        key = ident.split(":", 1)[1]
        count, witnesses = rings.get(sku, (0, set()))
        hold_witness = False
        missing_subject = sku not in inventory
        if kind == "adjust":
            rid = claim["reservationId"]
            hold_sku, hold_key, hold = holds.get(rid, (None, None, {}))
            hold_witness = (
                hold_sku, hold_key, hold.get("lastMovementKey"), hold.get("qty")
            ) == (sku, claim["reserveKey"], key, claim["toQty"])
            index = indices.get(rid, {})
            if (index.get("sku"), index.get("idempotencyKey")) != (sku, claim["reserveKey"]):
                out.add("unlinked_adjust_claim", MOVEMENTS, ident, sku=sku)
            missing_subject = missing_subject or (
                (hold_sku, hold_key) != (sku, claim["reserveKey"]) or hold.get("state") != "held"
                or "terminalState" in index
            )
        if "applied" in claim:
            if kind == "stock" and claim["applied"]["result"]["ok"] and sku not in inventory:
                out.add("applied_stock_missing_sku", MOVEMENTS, ident, sku=sku)
            if hold_witness and claim["applied"]["result"]["ok"] is not True:
                out.add("movement_hold_witness_conflict", MOVEMENTS, ident, sku=sku)
            continue
        opposite = "stock" if kind == "adjust" else "adjust"
        if ident in witnesses or hold_witness:
            code = "pending_movement_witness"
        elif not claim.get("evictionSafe") and (count >= MOVEMENT_RING or f"{opposite}:{key}" in witnesses):
            code = "ambiguous_legacy_movement"
        elif missing_subject:
            code = "pending_movement_missing_subject"
        else:
            code = "pending_movement"
        out.add(code, MOVEMENTS, ident, sku=sku)


def owner_ref(row):
    return row.get("ownerKind"), row.get("ownerId"), row.get("variantKey")


def valid_owner(sku, row):
    kind, product, variant = owner_ref(row)
    return (
        row.get("sku") == sku and text(product) and "variantKey" in row
        and ((kind == "product" and variant is None) or (kind == "variant" and text(variant)))
        and type(row.get("live")) is bool and text(row.get("claimedAt"))
        and ("createsTarget" not in row or type(row["createsTarget"]) is bool)
        and ("allocationId" not in row or (row.get("createsTarget") is True and text(row["allocationId"])))
        and (
            "withdrawing" not in row
            or (row["withdrawing"] is True and row.get("createsTarget") is True)
        )
    )


def inspect_catalog(
    products, owners, inventory, holds, stamps, totals, receipt_targets, uncertain_receipts, ledger, out,
):
    live_skus, carry_sources, bound_stamps = {}, set(), set()
    ledger_credits = {
        (row["token"], row["sku"]) for row in ledger.values() if row["direction"] == "rename_in"
    }
    held_skus = {sku for sku, _key, _hold in holds.values()}
    for product_id, product in products.items():
        out.check_time()
        if (
            product.get("productId") != product_id
            or product.get("lifecycle") not in ("live", "deleted", "absent")
            or not isinstance(product.get("variants", {}), (dict, type(None)))
        ):
            out.add("invalid_product", PRODUCTS, product_id)
        variants = object_or_empty(product.get("variants"))
        for variant_key, raw in [(None, product), *variants.items()]:
            out.check_time()
            row = object_or_empty(raw)
            ref = ("product" if variant_key is None else "variant", product_id, variant_key)
            sku = row.get("sku")
            if (
                "sku" not in row or (sku is not None and not text(sku))
                or (variant_key is not None and (
                    not text(variant_key) or row.get("variantKey") != variant_key or "orphanedAt" not in row
                    or (row["orphanedAt"] is not None and not text(row["orphanedAt"]))
                ))
            ):
                out.add("invalid_catalog_sku_record", PRODUCTS, product_id, variant=variant_key)
                continue
            live = product.get("lifecycle") == "live" if variant_key is None else row["orphanedAt"] is None
            if live and sku is not None:
                if sku in live_skus:
                    out.add("duplicate_live_sku", PRODUCTS, product_id, sku=sku)
                live_skus[sku] = ref
            if not isinstance(row.get("pendingRenames", {}), dict):
                out.add("invalid_rename_record", PRODUCTS, product_id, variant=variant_key)
            for token, value in object_or_empty(row.get("pendingRenames")).items():
                out.check_time()
                carry = object_or_empty(value)
                source, target, command = (carry.get(field) for field in ("fromSku", "toSku", "commandKey"))
                if not (
                    all(map(text, (source, target, command))) and source != target
                    and carry.get("token") == token == f"sku-rename:{command}:{source}->{target}"
                ):
                    out.add("invalid_rename_record", PRODUCTS, product_id, token=token)
                    continue
                carry_sources.add((source, ref))
                stamp = stamps.get(source)
                stamp_mismatch = (
                    "transferOut" in inventory.get(source, {})
                    and (stamp is None or (stamp["token"], stamp["toSku"]) != (token, target))
                )
                if stamp and not stamp_mismatch:
                    bound_stamps.add(source)
                for endpoint in (source, target):
                    owner = owners.get(endpoint, {})
                    if owner.get("live") is not True or owner_ref(owner) != ref:
                        out.add("rename_owner_review", PRODUCTS, product_id, sku=endpoint, token=token)
                if target != sku or target not in totals:
                    out.add("rename_target_review", PRODUCTS, product_id, target=target, token=token)
                code = "rename_stamp_mismatch" if stamp_mismatch else transfer_phase(
                    token, source, target, stamp, inventory, held_skus, totals, receipt_targets,
                    uncertain_receipts, ledger_credits,
                )
                out.add(
                    code, PRODUCTS, product_id, source=source, target=target, token=token,
                    stamped_qty=stamp["qty"] if stamp and not stamp_mismatch else None,
                    target_on_hand_and_held=totals.get(target),
                )

    for sku, stamp in stamps.items():
        out.check_time()
        if sku not in bound_stamps:
            credited = receipt_targets.get(stamp["token"]) == stamp["toSku"]
            out.add("stamp_without_rename_record", INVENTORY, sku, target=stamp["toSku"],
                    token=stamp["token"], receipt_present=credited)
    for sku, ref in live_skus.items():
        out.check_time()
        owner = owners.get(sku, {})
        if owner.get("live") is not True or owner_ref(owner) != ref:
            out.add("live_sku_owner_mismatch", OWNERS, sku)
    for sku, owner in owners.items():
        out.check_time()
        if not owner["live"]:
            continue
        ref = owner_ref(owner)
        backed = live_skus.get(sku) == ref or (sku, ref) in carry_sources
        if not backed:
            out.add("unbacked_live_owner", OWNERS, sku, product=ref[1], variant=ref[2])
        if owner.get("withdrawing") is True:
            out.add("owner_withdrawal_pending", OWNERS, sku)
        doc = inventory.get(sku)
        # A new owner can adopt inventory left by an earlier, completed rename.
        # An unbacked claim has no row before it allocates one or after it withdraws it.
        if owner.get("createsTarget") and (
            (doc is None and backed)
            or (doc is not None and doc.get("renameAllocationId") != owner.get("allocationId"))
        ):
            out.add("rename_allocation_review", OWNERS, sku)


def transfer_phase(
    token, source, target, stamp, inventory, held_skus, totals, receipt_targets,
    uncertain_receipts, ledger_credits,
):
    receipt = receipt_targets.get(token)
    if receipt == target:
        return "rename_credited_stamp_present" if stamp else "rename_credited"
    if receipt is not None or (token, target) in ledger_credits or target in uncertain_receipts:
        return "rename_receipt_review"
    if source in held_skus and stamp is None:
        return "rename_source_holds"
    qty = stamp["qty"] if stamp else inventory.get(source, {}).get("onHand", 0)
    if not units(qty) or target not in totals:
        return "rename_quantity_review"
    if totals[target] + qty > MAX_UNITS:
        return "rename_target_capacity"
    return "rename_pending_credit" if stamp else "rename_unstamped"


def inspect(rows, now, out):
    reserves = checked_rows(rows, KEYS, out, lambda _id, row: valid_reserve(row), "invalid_reserve_key")
    indices = checked_rows(rows, INDEX, out, lambda _id, row: valid_index(row), "invalid_reservation_index")
    owners = checked_rows(rows, OWNERS, out, valid_owner, "invalid_sku_owner")
    claims, ledger = {}, {}
    for ident, row in rows[MOVEMENTS].items():
        out.check_time()
        if row is None:
            continue
        if row.get("kind") == "rename" and valid_rename_ledger(ident, row):
            ledger[ident] = row
        elif valid_movement(ident, row):
            claims[ident] = row
        else:
            out.add("invalid_movement_claim", MOVEMENTS, ident)
    inventory = {key: row for key, row in rows[INVENTORY].items() if row is not None}
    products = {key: row for key, row in rows[PRODUCTS].items() if row is not None}
    holds, markers, totals, stamps, rings, receipts, uncertain_receipts = inspect_inventory(
        inventory, claims, out
    )
    inspect_reservations(reserves, indices, inventory, holds, markers, now, out)
    inspect_movements(claims, indices, inventory, holds, rings, out)
    inspect_catalog(
        products, owners, inventory, holds, stamps, totals, receipts, uncertain_receipts, ledger, out
    )
    out.check_time()


def instant(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("a time needs its zone")
    return parsed


def positive(value):
    number = int(value)
    if not 0 < number <= 2**31 - 1:
        raise argparse.ArgumentTypeError("expected a positive 32-bit integer")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--plugin-id", default="otta")
    parser.add_argument("--max-rows", type=positive, default=100_000)
    parser.add_argument("--max-bytes", type=positive, default=64 * 1024 * 1024)
    parser.add_argument("--seconds", type=positive, default=30, help="inspection time limit")
    parser.add_argument("--examples", type=positive, default=100)
    parser.add_argument("--now", type=instant, default=datetime.now(timezone.utc),
                        help="when the snapshot was taken, if not just now (ISO 8601)")
    args = parser.parse_args()
    findings = Findings(args.examples, args.seconds)
    try:
        counts, rows = read_snapshot(
            args.snapshot, args.plugin_id, args.max_rows, args.max_bytes, findings
        )
        inspect(rows, args.now, findings)
    except (OSError, sqlite3.Error, ValueError) as exc:
        print(json.dumps({"status": "inconclusive", "error": str(exc)}))
        return 2
    except Exception as exc:  # Exit 1 would read as a finished report.
        print(json.dumps({"status": "inconclusive", "error": f"unexpected {type(exc).__name__}"}))
        return 2
    print(json.dumps({
        "status": "review" if findings.counts else "no_findings",
        "plugin_id": args.plugin_id,
        "rows": counts,
        "counts": findings.counts,
        "examples_omitted": sum(findings.counts.values()) - len(findings.examples),
        "examples": findings.examples,
    }, indent=2, sort_keys=True))
    return int(bool(findings.counts))


if __name__ == "__main__":
    raise SystemExit(main())
