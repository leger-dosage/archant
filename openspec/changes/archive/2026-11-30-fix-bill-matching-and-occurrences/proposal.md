## Why

Three bill defects Sure fixed since Archant last compared itself to it still reach Archant:

- A charge split before the matcher ran never settles its bill: the matcher drops a split's parent, so the occurrence stays unpaid and turns overdue, while the same charge settles it when the split comes after matching ([Sure #5134](https://github.com/we-promise/sure/pull/5134), `ecb806521`).
- Two recurring transfers between the same accounts for the same amount on different days cannot both be followed: « Marquer comme récurrent » refuses the second as already existing ([Sure #4855](https://github.com/we-promise/sure/pull/4855), `48da27eaf`).
- Moving a bill's due day after its current cycle was paid, or went overdue, adds a second occurrence for that cycle on the new day ([Sure #4380](https://github.com/we-promise/sure/pull/4380), `a9f223f4d`).

## What Changes

- The matcher, the ranked candidates of the occurrence sheet and a payment from a transaction take a split's parent, as Sure's `not_excluded_or_split_parent`. A parent and its lines are the same money: once one side pays a bill, suggestions included, the other side pays none, answered `SPLIT_COUNTERPART_ALLOCATED`. On equal ground the parent claims first, so splitting before or after matching ends the same way. A transaction converted into a trade still pays nothing.
- « Marquer comme récurrent » refuses a transfer only when a series between the same accounts, amount and currency already covers its date, its schedule within two days of it. A new recurring transfer keys its day in `dedup_scope` (`day-<n>`), so the unique index keeps series on different days apart; a day edit keeps the key in step and refuses a day another such series holds. Cleaning stale series ignores transfers another series' confirmed payment holds.
- Generation skips the date a kept occurrence, paid, skipped or past due and no longer on the schedule, already stands for: the nearest one within half a cycle.

## Capabilities

### Modified Capabilities

- `recurring-payments`: split charges settle bills once; recurring transfers on different days; a due-day move keeps one occurrence per cycle.

## Impact

`domain/recurring/matcher.ts`, `domain/recurring/schedule.ts`, `domain/recurring/series.ts`, `services/recurring/occurrences.ts`, `payments.ts`, `bills.ts`, `series.ts`, `services/ledger/recurring.ts`, one error code and its two translations. No migration: `recurring_transactions_transfer_unique` already holds `dedup_scope`, and existing recurring transfers keep an empty one until their day is edited.
