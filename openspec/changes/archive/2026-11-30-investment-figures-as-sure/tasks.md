## 1. Implementation

- [x] 1.1 Count contributions and withdrawals from recorded flows in `investmentContributions` and use them for the dashboard and report figures.
- [x] 1.2 Take a sale's fee off its proceeds and add each buy's fee to the fallback purchase average.
- [x] 1.3 Bound position weights by the holdings' total in `listPositions` and `get_holdings`.
- [x] 1.4 End a closed security's price window at its last trade.
- [x] 1.5 Update `docs/sure-parity.md`.

## 2. Verification

- [x] 2.1 Vitest covers each rule above, test first.
- [x] 2.2 Screenshot the dashboard widget and a « Positions » tab with negative cash.
- [x] 2.3 Run the repository verification commands.
