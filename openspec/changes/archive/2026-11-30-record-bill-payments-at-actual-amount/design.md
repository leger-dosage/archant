## Context

`amountFor` in `packages/api/src/services/recurring/payments.ts` defaults a payment to `min(capacity, remaining)`. `isCloseWorthy` in `packages/api/src/domain/recurring/occurrences.ts` reads the fixed 7.5 %, while `amountScore` in `matcher.ts` already reads the larger of 7.5 % and the learned tolerance. `capacityOf` and the candidate search in `paymentCandidates` sum every payment on a transaction, those of an ended series included. Archant has no per-series `amount_tolerance_pct`: every series has Sure's default of 7.5 %.

## Decisions

- `effectiveTolerance(learned)` in `occurrences.ts` is Sure's `effective_amount_tolerance_pct`: `min(max(75, learned), 250)` per mille. The matcher, the default amount and `isCloseWorthy` read it, so the three can never disagree.
- `amountFor` returns the transaction's whole amount when the occurrence has no confirmed payment, no payment of a series not ended uses the transaction, and the amount is within the band (Sure's `settles_bill?`). A suggestion counts as a use of the transaction, as in Sure.
- After a manual attach without an amount, the attach learns first, then the payment is promoted to the whole transaction when it is the occurrence's only confirmed payment and the transaction's only use and the band read again covers it (Sure's `promote_settlement!`), then the close state is refreshed.
- `learnedTolerance` rounds up: `ceil(deviation × 1000 / expected)` in integers. A value within 25 % stays within 250 ‰.
- A payment of an ended series is excluded by joining its occurrence and series, in `capacityOf`, in the default amount's « only use » test and in the spent sums of `paymentCandidates`. The matcher's own exclusion of confirmed transactions is untouched: Sure changed it later, with reference matching (#4895).

- Sure's « overpaid » label, `overpaid?` beyond the same band, is not built here. Archant never showed it, before or after this change, and its place is the bills page row and the occurrence sheet, which this change does not touch; `docs/sure-parity.md` records it as Later.

## Risks / Trade-offs

- A bill paid inside its band now records a few cents more than the estimate, and two such payments in a row can produce a price change, as in Sure. That is the point: the detector sees what was paid.
- Existing payments keep their stored amounts; only new payments follow the rule.
