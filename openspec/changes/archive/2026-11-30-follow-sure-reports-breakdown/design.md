## Approach

Zero amounts: `activityByCategory`, `activityTrades` and `transactionsByCategoryMonth` add `entries.amount <> 0` to their condition, where Sure skips the entry before giving it a side. `activityCondition` stays as it is, since `countedInCashFlow` builds on it and Sure's `IncomeStatement` still counts a 0.00 row as a $0 expense.

Trades: Sure keeps a trade whose label is an income or a fee, or a quantity-zero trade not labelled as a movement. An Archant trade has no activity label, and its schema ties quantity zero to an `income_kind` (dividend or interest). So `activityTrades` keeps `trades.quantity = '0'`, which is the whole of Sure's rule on Archant's data.

Closed accounts: Sure's `period_sell_trades` reads every account included in reports among the user's finance accounts, whatever its status, and gates the card on `investment_accounts.any? || period_sell_trades.exists?`. `getReportInvestments` now reads sales from the finance-scoped accounts that hold securities, are not excluded from reports and are held in the reporting currency, active or not (AD-6 still leaves another currency out). Tax-treatment groups place a sale by its own account. When no active investment account exists but a sale does, the card shows with Sure's empty figures: value zero, no holdings, no return, no contributions. Its « Flux d'investissement » gate follows the same flag, as Sure's `has_investments`. The dashboard's investment summary, which shares `readInvestmentFigures`, is unchanged.

## Source

Sure `e0bd32933`, `7041f6890` and `5e2ef77bb`, read on `origin/main` `19cdb5a75`.
