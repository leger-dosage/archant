## Why

Sure changed how it picks and anchors an Enable Banking balance after the commit Archant last compared against. Archant still keeps a stale closing booked balance next to newer interim ones (Sure `8140e2c3f`), reads a card flagged « Le solde est le crédit disponible » with the booked-first order (`264af3c45`), anchors an interim available or expected balance that already counts pending lines although every balance leaves pending lines out (`f3f30882c`), and keeps the last of a type the bank lists twice, which can be the one inflated by an arranged overdraft (`244954105`).

## What Changes

- A closing booked balance yields, as an opening or closed one already did, to an interim booked, expected or available balance dated strictly later; a balance without `reference_date` is dated by `last_change_date_time`; a same-day tie goes to the type Sure ranks first. On a card read as debt, an available balance never replaces a booked one.
- A card read as available credit takes its available balance first.
- An asset's interim available balance gets the pending money out added back, an expected balance gets every pending line taken off, before it becomes the current anchor. The size of the pending lines is stored on the bank account; an anchor that counted any, or whose count is unknown, is moved forward on the next day's sync instead of becoming a snapshot.
- A type listed twice at different amounts goes to the lower one when their gap is a checking account's overdraft, else to the one naming the latest booking just read, else to the lowest on a checking or savings account, else to the first listed.

## Capabilities

### Modified Capabilities

- `bank-sync`: how the bank balance is chosen and anchored.

## Impact

`connectors/enable-banking/client.ts`, the bank connector port, the sync and link services, `rotateCurrentAnchor`, and one nullable column, `bank_accounts.anchor_pending_total`.
