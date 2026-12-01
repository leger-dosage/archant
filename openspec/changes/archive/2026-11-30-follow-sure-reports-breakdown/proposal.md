# Follow Sure's reports breakdown

## Why

Sure changed three things in the reports page after `00dd977fb`, and Archant still shows what Sure no longer does: a 0.00 card authorisation listed as income, a buy or a sale listed under « Autres investissements », and no investment card when the period's only disposal sits on a closed account.

## What changes

- The activity breakdown and the category-by-month CSV leave out entries whose amount is zero (Sure `e0bd32933`, #5200).
- The activity breakdown leaves out trades that move units; dividends and interest, Archant's quantity-zero trades, stay under « Autres investissements » (Sure `7041f6890`, #5014).
- The investment card's realised gains read the period's sales on accounts included in reports whether active or not, and the card shows when such a sale exists without an active investment account (Sure `5e2ef77bb`, #4409).

## Capabilities

### New capabilities

### Modified capabilities

- `reports`

## Impact

`packages/api/src/services/ledger/queries.ts` (`activityByCategory`, `activityTrades`, `transactionsByCategoryMonth`) and `packages/api/src/services/report-investments.ts`. The dashboard's cash flow, the summary cards and budgets read `countedInCashFlow`, Sure's `IncomeStatement`, which Sure left unchanged; they stay as they are.
