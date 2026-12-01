## Context

Sure's three commits: `ecb806521` (#5134) keeps split parents in `Matcher#entries_for` and `ranked_candidates`, and adds `Allocator#guard_entry_capacity!`'s `SplitCounterpartAllocatedError`; `48da27eaf` (#4855) adds `transfer_series_for`, `dedup_scope: "day-<n>"` and the Cleaner's `unclaimed_by_other_series`; `a9f223f4d` (#4380) adds `OccurrenceGenerator#stood_in_for`.

Archant refused a split parent at attach with `split_parent`, citing AD-20; AD-20 only rules the parent out of balances, lists, totals, reports, rules and detection, never out of payments, and no recorded decision keeps it out of bills. Sure settles the question.

## Decisions

- The matcher stays pure. `MatchEntry` carries `parentEntryId`, and `MatchContext` the ids of entries any payment of a series not ended already uses (`allocatedEntryIds`). A candidate whose counterpart (its parent, or one of its lines) is allocated, or was taken earlier in the run, is skipped and leaves the occurrence open for the next one, as Sure's `write_allocation` returning false. A line whose parent is also a candidate sorts after every other candidate, as Sure's `parent_competes`. Lines share their parent's date, so the match window reads every counterpart.
- `matchableTransactions` and `paymentTransaction` mark a split parent only when its children are transactions. A transaction converted into a trade (AD-20, AD-22) stays excluded and is never a payment; attaching one keeps answering `split_parent`.
- The guard of a payment by hand reads every allocation of the counterparts but those of an ended series, as Sure's `active_allocations` and as `usesOf` counts capacity, and answers `SPLIT_COUNTERPART_ALLOCATED` (409), Sure's message. The ranked candidates count a counterpart's payment as the entry spent. The fallback list offers split parents, as Sure's `candidate_scope`.
- `markTransferRecurring` reads the series between the same accounts, amount and currency and refuses when one's schedule `matchesDay` the outflow's date, Sure's `transfer_series_for`; Sure's closest-day ranking only picks among matches and changes nothing for an existence check. A unique-index collision inside the transaction answers the same `RECURRING_TRANSFER_ALREADY_EXISTS`.
- An edit that moves a recurring transfer's day rewrites a `day-<n>` or empty `dedup_scope` to the new day, after refusing, with `RECURRING_ALREADY_EXISTS`, a day another series between the same accounts, amount and currency holds.
- `cleanerSteps` takes the confirmed payments' entry → series map and ignores, for a recurring transfer, a transaction another series' confirmed payment holds.
- `generateOccurrences` and `backfillOccurrences` drop, before inserting, each date a kept row stands in for: a row of the series dated within half a cycle of the window, whose original date the schedule no longer produces, stands in for its nearest scheduled date within half a cycle, the earlier on a tie. Half a cycle is the matcher's `windowOf` reach, now one exported `halfCycleDays`. A one-off's own date is never dropped.

## Risks / Trade-offs

- Moving to a longer cadence can let an old weekly row stand in for the first monthly date, Sure's known boundary.
- Existing recurring transfers keep an empty `dedup_scope`: a second series on another day of the same pair gets `day-<n>`, so the index never collides with the legacy row.

## Migration Plan

None: no schema change.
