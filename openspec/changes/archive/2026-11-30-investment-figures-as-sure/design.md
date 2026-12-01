# Design

## Contributions and withdrawals

Sure's `InvestmentStatement::Totals` reads every transaction of the scope's accounts through `Portfolio::FlowClassifier` and keeps the rows that record a flow. Archant does the same in `investmentContributions`, in `services/ledger/queries.ts`, with Archant's model:

- The scope is the reported investment accounts, `reportedAccounts(deps, holdsSecurities)`. Its accounts in another currency are part of the scope, so a transfer to one of them is internal, but their rows are not summed until exchange rates exist (AD-6).
- A row records a flow when it is labelled `Contribution`, `Withdrawal` or `Transfer`, or when it is a side of a transfer. Archant stores a transfer's kind on the transfer, never `standard`, so every side of a transfer is Sure's transfer-kind row.
- A pending transfer links its two sides, where Sure links only a confirmed one. AD-11 records that a pending transfer counts as a confirmed one everywhere, and that decision holds.
- The classifier's label rules come first: `Dividend` and `Interest` are income, `Fee` a fee, `Buy`, `Sell`, `Reinvestment`, `Sweep In`, `Sweep Out` and `Exchange` internal. A row whose other side is in the scope is internal. Any other row among those that record a flow is an inflow when its amount is above zero and an outflow otherwise; a row that records no flow, such as an unlabelled deposit, counts on neither side.
- A transfer's fee line, in `transfer_fees`, is Sure's fee leg and never counts. Excluded, pending and split-parent rows are left out.
- A trade carries no activity label in Archant, so every trade is internal. Sure's security transfers and Trade Republic settlement accounts have no Archant counterpart.

`tradeTotals` keeps counting trades for « Transactions boursières ».

## Fees in gains

`historicalSaleGain` subtracts the sale's fee from its proceeds before it compares them with the cost. `purchaseAverage` adds each buy's fee to its cost, as Sure's `Holding#calculate_avg_cost`. Sure's per-trade unrealised gain, in its trade drawer, has no Archant counterpart: a position's gain already reads a cost basis with the fees in it (Story 27.5). The missing-rate part of `251b7bc2d` waits for exchange rates (AD-6).

## Weights

`listPositions` weighs each position over the largest of the account's total, its positions' total and the position's own value. The cash row still divides by the total, as Sure's `_cash.html.erb` divides by the balance. `get_holdings` applies the same denominator, keeping Sure's `1` when none is above zero.

## Price windows

`heldSecurities` returns, per security, the first trade's date and an end: today while any account holds a non-zero quantity, otherwise the last day a trade moved its quantity. Holdings are recomputed in the transaction that writes a trade, so the trades say whether a position is open; Sure's reopen checks for holdings not yet rebuilt are not needed. `priceWindow` and `fillPrices` take that end as the last day to write, and the provisional days stay counted from today.
