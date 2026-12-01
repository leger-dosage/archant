## Context

Sure's `BillsController#index` partitions open occurrences on `effective_due_on` and, since `1a166684a`, selects closed ones with `RecurringOccurrence::EFFECTIVE_DUE_ON_SQL`, `GREATEST(due_on, snoozed_until)`. Archant's `billsOverview` read `dueOn` for both.

## Decisions

- The query keeps a closed occurrence when its due date or its snooze date is on or after the month's first day. That is `GREATEST(due_on, snoozed_until) >= month start` written with Drizzle's `or` and `gte`, so no raw SQL enters the service; a null `snoozed_until` fails its comparison as `GREATEST` skips it in Sure.
- A paid occurrence belongs to the month that contains its effective due date, bounded by the month's end as Sure's, so a bill paid ahead for next month lists only there.
- « Ce mois-ci » and « Après ce mois-ci » split on the effective due date and both list in its order; « Après ce mois-ci » keeps each series' earliest effective date.
- The seven-day window is today to today plus six days, as Sure's `@next_seven_until`, over every open, not overdue occurrence of an active series within the 90-day horizon. The overview returns that last day as `dueSoonUntil`, since the browser's today may differ from `APP_TIMEZONE`'s. A window row in another currency names its series among those the totals leave out, as Sure adds its conversion failures.
- `allBills` returns `endedHidden`, Sure's `@dismissed_series_hidden`: the list is empty, no status, search or type is set, and the member can read an ended series.
- The rollup's price changes take `recurringScope`, as Sure's `accessible_by`, beside the type and status conditions.
- Archant keeps its word « Terminée » / "Ended" for the lifecycle Sure labels "Dismissed".
- Out of scope: Sure's detection notice counts only new bill suggestions; Archant's « N récurrences détectées » counts every detected series in neutral wording, unchanged.
