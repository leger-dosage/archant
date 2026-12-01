# Count empty months in category averages

## Why

A budget envelope's « Moyenne » averages its category's expenses over the months that hold a line of it only. A category spent every other month shows twice its real monthly average. Sure fixed the same figure in `54e144cd9` (#5018) and refined it in `53d4594b9` (#5068).

## What changes

- `categoryStats` in `packages/api/src/domain/statistics.ts` takes each side's average over every month from the category's first month with a line of that side to its end month, at most 12 months, months without a line counting as zero. The end month is the category's latest month with a line of that side, or the latest month before the current one holding any counted row, the previous month when none does. The unfinished current month counts only once the category has a line in it.
- The median keeps its rule: the months holding a line, over the whole history.
- `familyStats` is unchanged, as Sure's `FamilyStats`: the assistant's income statement and the budget's suggestions read the same figures as before.
- Sure's `53d4594b9` leaves a month whose only rows have no exchange rate out of the count. Archant has no such month: a cash-flow report skips an account in another currency whole and never converts a row (AD-6), so nothing of it applies.

## Capabilities

### New capabilities

### Modified capabilities

- `budgets`

## Impact

`packages/api/src/domain/statistics.ts`, its callers in `services/reports.ts` and `services/budgets.ts`, AD-9 in `docs/architecture.md` and the « Budgets » row of `docs/sure-parity.md`. No schema, route or interface change: the sheet's « Moyenne » shows the new figure.
