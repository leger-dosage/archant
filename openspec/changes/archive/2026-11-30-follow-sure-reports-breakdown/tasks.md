## 1. Tests first

- [x] 1.1 `reports-page.spec.ts`: a 0.00 transaction stays out of the breakdown and the CSV.
- [x] 1.2 `reports-page.spec.ts`: a buy and a sale stay out of « Autres investissements », a dividend and interest stay in it.
- [x] 1.3 `reports-page.spec.ts`: a sale on a closed brokerage shows the investment card with its realised gain; an excluded closed account's sale does not.

## 2. Implementation

- [x] 2.1 Leave zero amounts out of `activityByCategory`, `activityTrades` and `transactionsByCategoryMonth`.
- [x] 2.2 Keep only quantity-zero trades in `activityTrades`.
- [x] 2.3 Read sales from active and closed accounts in `getReportInvestments` and show the card on a sale.

## 3. Documentation and verification

- [x] 3.1 Update the reports rows of `docs/sure-parity.md` with the Sure hashes.
- [x] 3.2 Run the repository verification gate.
