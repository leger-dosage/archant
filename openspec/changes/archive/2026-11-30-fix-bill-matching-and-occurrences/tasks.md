## 1. Split charges pay bills once

- [x] 1.1 Add failing tests in `domain/recurring/matcher.spec.ts` and `services/recurring/payments.spec.ts`: a split before matching settles the bill on the parent; an all-lines-excluded split still settles it; a user-excluded charge and a trade conversion match nothing; with two bills from one merchant a split pays one, split before or after; two lines pay their own bills; attaching the other side answers `SPLIT_COUNTERPART_ALLOCATED`; the ranked candidates offer the parent.
- [x] 1.2 Carry `parentEntryId` and a split-only `splitParent` in `matchableTransactions` and `paymentTransaction`; keep split parents in `identityMatches`; add `allocatedEntryIds`, the counterpart skip and the parent-first order to `matchPayments`; feed them from `matchOccurrences`.
- [x] 1.3 Accept a split parent in `attachEntry` behind the counterpart guard and the new `SPLIT_COUNTERPART_ALLOCATED` code with its translations; count a counterpart's payment as spent in `paymentCandidates`; offer split parents in `occurrenceTransactions`.

## 2. Recurring transfers on different days

- [x] 2.1 Add failing tests in `services/recurring/bills.spec.ts` and `domain/recurring/series.spec.ts`: same pair and amount on the 1st and the 28th both marked; a transfer two days off its series refused; a day edit onto a taken day refused and onto a free one rekeyed; the cleaner ignores a neighbour's confirmed transfer.
- [x] 2.2 Use `matchesDay` in `markTransferRecurring`, write `day-<n>` and map an index collision to `RECURRING_TRANSFER_ALREADY_EXISTS`; rekey and guard a transfer's day in `editWithin`; pass confirmed payments to `cleanerSteps`.

## 3. One occurrence per cycle after a due-day move

- [x] 3.1 Add failing tests in `services/recurring/occurrences.spec.ts`: a paid and an overdue cycle keep one row after a day move, twice in a row; a semimonthly 1st and 5th keep both days after the 1st moves to the 2nd.
- [x] 3.2 Export `halfCycleDays` from `schedule.ts`, use it in `windowOf`, and drop the stood-in dates in `generateOccurrences` and `backfillOccurrences`.

## 4. Delivery

- [x] 4.1 Update AD-20 in `docs/architecture.md` and the « Occurrences and payments », « Payment matching » and « Recurring transfers » rows of `docs/sure-parity.md`.
- [x] 4.2 Run the verification gate, self-review, sync the delta and archive the change.
