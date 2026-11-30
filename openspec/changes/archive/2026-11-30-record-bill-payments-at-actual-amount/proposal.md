## Why

A payment that settles a bill is capped at the bill's expected amount, so a 46,80 € charge against a 40,00 € bill is recorded as 40,00 € and the bill's history shows the estimate, not what was paid. Sure fixed this in [#4710](https://github.com/we-promise/sure/pull/4710) (`a579b6503`). Separately, a detected bill the owner ends keeps its payments, and those still count against their transactions, so a transaction that paid an ended bill can never pay its replacement; Sure fixed this in [#3663](https://github.com/we-promise/sure/pull/3663) (`3758cb8aa`).

## What Changes

- Record a payment at its real amount when it is the only payment of the occurrence and the only use of its transaction, and its amount sits inside the bill's tolerance band. Partial and accumulated payments keep the capped amount.
- After a manual attach, record the whole transaction once the tolerance that attach just taught covers it. An amount the owner typed is never changed.
- One tolerance, the larger of 7.5 % and the learned one, never past 25 %, for matching, for the default amount and for closing an occurrence paid by a single payment.
- Round a learned tolerance up to the tenth of a percent, so the payment that taught it stays inside its own band.
- Leave the payments of an ended series out of what a transaction has already spent, for attaching and for the candidates the occurrence sheet ranks.

Sure's « overpaid » flag, the other half of #4710, has no counterpart in Archant, which shows no overpaid state; nothing changes there. Sure's `418d86dbd` applies payments to closed credit card statements, which Archant does not model.

## Capabilities

### Modified Capabilities

- `recurring-payments`: Payments record the amount actually paid, under one shared tolerance, and an ended bill no longer holds its transactions.

## Impact

`packages/api/src/domain/recurring/occurrences.ts`, `packages/api/src/domain/recurring/matcher.ts` and `packages/api/src/services/recurring/payments.ts`, with their specs. No migration, no route or interface change: existing payments keep their stored amounts.
