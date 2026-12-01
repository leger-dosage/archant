# Claim a pending line only when the match is unambiguous

## Why

A booked bank line without the pending line's reference absorbs, by amount, the latest pending entry of the same amount dated 0 to 8 days before it. With two pending entries of the same amount, two cash withdrawals of 20 or a repeated charge, it can absorb the wrong one: the other payment's own booking then arrives as a new line while the absorbed pending entry carried the wrong purchase. Pending entries nothing books stay visible forever. Sure fixed both in [we-promise/sure#4215](https://github.com/we-promise/sure/pull/4215), commit `a748b7927`.

## What changes

- A booked line absorbs a pending entry by amount only when it is the single live, non-excluded, candidate; otherwise the line is created and the pending entries stay.
- After each bank account of a sync is ingested, Archant runs Sure's pending cleanup on that account: a pending entry whose booked twin is unambiguous both ways is excluded, an unbooked one gets Sure's fuzzy suggestion, and a pending entry dated more than 8 days ago is excluded and marked so.
- A pending entry the cleanup excluded as stale is counted again when the bank books it under the same reference, unless a user or a rule changed its exclusion since.

## Capabilities

### New capabilities

### Modified capabilities

- `bank-sync`

## Impact

`domain/pending.ts`, `services/ledger/pending.ts`, `services/ledger/ingest.ts`, `services/ledger/patch.ts`, `services/sync.ts`; one new column, `transactions.stale_excluded`, through a migration. AD-17 and the parity row « Pending lines » change.
