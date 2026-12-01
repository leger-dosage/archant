## Context

The balance choice is AD-18's « current anchor » paragraph, written from Sure's `select_current_balance` as it stood at `00dd977fb`. Balances leave pending entries out (AD-8, Sure's `Entry.excluding_pending`), and each sync turns the previous day's `current_anchor` into a reconciliation (Sure's `preserve_anchor_as_reconciliation_if_stale`).

## Decisions

- `fetchBalance` takes a `BalanceContext`: the reading (`standard`, `card_debt`, `card_available_credit`), whether the account is a checking or savings one, the bank account's `credit_limit` and the booked lines just read. The sync builds it from the linked account and the statement read before the balance; the link, which reads no line, passes no booking.
- `fetchStatement` returns `pending`, every pending line of the response once, a settled one left out, whatever its date, as Sure's `pending_rows_by_account`. `postedBalance` in `domain/balances/posted-balance.ts` adds them back and gives Sure's `pending_total`: zero when the balance counts no pending line, `null` when pending lines are off or the read stopped early, cut short, on a repeated key or at the page limit, as Sure's `pending_set_incomplete`.
- `rotateCurrentAnchor` keeps the previous anchor as a reconciliation only when `bank_accounts.anchor_pending_total` is zero. Otherwise it deletes it before writing the new one, which is what Sure's `move_pending_adjusted_anchor_forward` amounts to. A new column starts `null`, so every Enable Banking account's anchor standing at the upgrade is moved forward once, as in Sure. A link, which reads no pending line, sets it to zero for a balance that counts none and `null` otherwise, so a booked link anchor stays a snapshot the next day. An anchor kept because it is newer than the bank's balance keeps its own total.
- The bookings are the booked lines of the window just read, not Sure's stored history: a balance naming an older booking makes that stage abstain. The same-type tiebreak takes Sure's credit limit, last committed transaction and lowest or first stages. Sure's anchor stage, which compares the candidates with the previous verified anchor less the bookings since, is left out: it needs a record of how each anchor was chosen, two more columns and a debug log Archant does not have, for a case the other stages already decide on a checking account. `docs/sure-parity.md` records it.

## Risks / Trade-offs

- Few snapshots for an account that only reports an interim available balance with payments often pending: as in Sure, a booked line the bank never sends then shifts every earlier day back to the last snapshot.
- Sure's unidentified card hold, a `CRDT` hold counted as money out, is not in Archant yet, so it is not added back as an outflow.

## Migration Plan

`0119_anchor_pending_total` adds a nullable integer column. No backfill: `null` is Sure's unknown total.
