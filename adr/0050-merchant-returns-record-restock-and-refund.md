# 0050. Merchant returns record the items, restock through inventory, and refund through the existing ledger

- Status: accepted
- Date: 2027-01-02
- Issue: #826
- Amends: [ADR-0008](./0008-order-refunds.md) — a refund on its own still restocks nothing; a return is the path that restocks returned units. [ADR-0026](./0026-admin-order-actions-never-claim-money-that-did-not-move.md) — cancellation restock is unchanged.

## Context

After an order ships, the admin could refund an amount and adjust stock by hand. The order kept no record of which units came back. ADR-0008 deferred line-level refunds and restock-on-refund so the first money-out path would not reopen oversell.

## Decision

A merchant records a return with `recordReturn`:

1. Allowed from `shipped`, `delivered` and `completed`. Returnable quantity is the line snapshot minus quantities already returned. Asking for more is `RETURN_EXCEEDS_RETURNABLE`.
2. The return is appended on the order document (ADR-0019). Line snapshots and totals stay frozen. `return_keys/{key}` makes the idempotency key global.
3. The return is the commit point and is written **before** any refund. A full refund flips the order to `refunded`, which is not a returnable state.
4. Units marked restock go back through the inventory `restock` ledger, keyed `<returnKey>:restock:<lineId>`. Units not marked restock are recorded only. A restock still owed is indexed on `holdsPendingAt` and finished by a replay or the hold-intent sweep.
5. An optional refund reuses `refundOrder` unchanged (ceiling, payment increment, idempotency). The default amount is the returned lines' snapshot price, minus their discount share, plus their tax share. A full-value refund still moves the order to `refunded`; a partial one does not.
6. Replaying the same key does not restock or refund twice.
7. The timeline, order detail, admin action and MCP tool all read and write the same record.

Out of scope: storefront RMA, return labels, exchanges.

## Consequences

- A refund in Money → Refunds still restocks nothing.
- A return can be recorded even when the refund then fails; a same-key retry finishes the refund.
- Adding `return_keys` raises the declared collection count by one. The index count is unchanged.
