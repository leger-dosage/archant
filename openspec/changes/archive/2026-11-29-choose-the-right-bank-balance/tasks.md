## 1. Balance choice

- [x] 1.1 Add connector tests for a stale closing booked balance, `last_change_date_time`, same-day ties, a card read as debt or as available credit, and a type listed twice.
- [x] 1.2 Extend `selectBalance`, `fresherThan` and the balance schema in `connectors/enable-banking/`, with `BalanceContext` passed from the sync and the link.

## 2. Pending-inclusive anchor

- [x] 2.1 Add tests for `postedBalance`, for the pending lines `fetchStatement` lists, and for syncs anchoring an interim available or expected balance, with pending lines off and with a read cut short.
- [x] 2.2 Add `bank_accounts.anchor_pending_total` and its migration, `postedBalance`, and the check in `rotateCurrentAnchor`.

## 3. Delivery

- [x] 3.1 Run the verification gate, update AD-18 and `docs/sure-parity.md`, and sync and archive the change.
