## Approach

Sure computes the insights from `IncomeStatement#monthly_income_expense_totals(period:)`, the month-grouped totals of the Reports trends chart, with the period totals' filters. Archant's equivalent is already at hand: `getIncomeStatement` reads `cashFlowByDay` once and sums the period with `rowsIn(query)`. `statementStatistics` now takes `rowsIn(query)` instead of every row, and keeps grouping by calendar month and calling `familyStats`, whose rules are Sure's: a side's month counts when it holds a line, its absolute sum is taken, the median of an even count is the mean of the middle two, both rounded to the minor unit.

Since no figure needs the history any more, the single `cashFlowByDay` read is bounded to the period, starting at the previous period with `compare_previous_period`, with or without `account_ids`.

## Sure's « converted » rule

Sure leaves out a month whose income (or expenses) has no entry converting to the family currency, and keeps a month whose converted total is 0. Archant counts only the reporting currency's accounts (AD-6), so a month whose only expense sits in another currency has no row and is left out, and a 0,00 entry is a row on the expense side (`cashFlowKeyed` groups `amount > 0` as income), so its month counts at zero. Both match without code of their own.
