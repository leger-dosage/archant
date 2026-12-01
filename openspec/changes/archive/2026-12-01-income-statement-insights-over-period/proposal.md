# get_income_statement insights over the requested period

## Why

Sure `31269e676` (we-promise/sure#5888, fixing #5828) bases `get_income_statement`'s `insights.median_monthly_income`, `median_monthly_expenses` and `avg_monthly_expenses` on the requested period. They used to come from `FamilyStats`, the family's whole history, so they stayed the same whatever `start_date` and `end_date`, while the totals beside them covered the period. Archant ported the old behaviour: `statementStatistics` in `packages/api/src/services/reports.ts` runs `familyStats` over every counted row of the history.

Sure `3f8099e9c` opens the money field's operator row from a calculator button. Archant has no calculator expressions yet, so it only joins the « Amount input » row's Later note.

## What changes

- The three insights take the months of the requested period, grouped from the same counted rows as the period's totals, so they share every filter with them. A month with no income line, or no expense line, is left out of that side, as Sure's; a month whose only expense is 0,00 counts at zero. An even count of months takes the mean of the middle two. A period without a month on a side gives 0 for it.
- Unchanged: `net_income`, `savings_rate`, the `account_ids` answer without insights, and the household-wide statistics of budgets, goals and the cash flow warning.
- Without `account_ids`, the tool reads only the period, and the period before it with `compare_previous_period`, rather than the whole history.

## Capabilities

### New capabilities

### Modified capabilities

- `assistant-access`

## Impact

`packages/api/src/services/reports.ts`, `packages/api/src/mcp/reports.ts` (field descriptions), `packages/api/src/mcp/reports.spec.ts`; `docs/sure-parity.md`, `docs/architecture.md` (AD-9). No migration and no interface change.
