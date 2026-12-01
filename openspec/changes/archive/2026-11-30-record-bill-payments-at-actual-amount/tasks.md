## 1. Shared tolerance

- [x] 1.1 Add failing tests in `occurrences.spec.ts` for `effectiveTolerance`, `isCloseWorthy` with a learned band and `learnedTolerance` rounding up.
- [x] 1.2 Add `effectiveTolerance` to `occurrences.ts`, pass it to `isCloseWorthy`, round `learnedTolerance` up, and read it in `amountScore` in `matcher.ts`.

## 2. Payments

- [x] 2.1 Add failing tests in `payments.spec.ts`: a single payment inside the band recorded whole by the matcher and by a manual attach, partial and accumulated payments still capped, a manual attach promoted once its learned band covers it, a typed amount kept, and a transaction of an ended bill attachable and offered while one of an active bill stays refused.
- [x] 2.2 In `payments.ts`, exclude ended series from `capacityOf` and the candidates' spent sums, return the whole transaction from `amountFor` under Sure's `settles_bill?` test, promote a manual attach after learning, and read the effective tolerance in `refreshCloseState` and `learnFromAttach`.

## 3. Delivery

- [x] 3.1 Update `docs/sure-parity.md`, run the verification gate, self-review, then sync and archive the change.
