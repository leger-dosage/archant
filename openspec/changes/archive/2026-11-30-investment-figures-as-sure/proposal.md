# Investment figures as Sure now computes them

## Why

Sure changed how it computes four investment figures after the commit Archant last compared itself to (`00dd977fb`). Archant still computes them the old way, so the dashboard and the reports disagree with Sure for the same ledger.

## What changes

- « Apports » and « Retraits », on the dashboard's « Investissements » widget, in « Performance des investissements » and in the print block, count money that entered or left the investment accounts, not trades, as Sure's `InvestmentStatement::Totals` since `50343bcb6`.
- A sale's realised gain takes its fee off the proceeds, and the purchase average a sale falls back to includes each buy's fee, as Sure's `251b7bc2d`.
- A position's weight on an account's « Positions » tab and in `get_holdings` divides by the larger of the account's balance, its holdings' total and the position's value, as Sure's `9b5b97679`.
- Price fetching stops at a security's last trade once no account holds it any more, as Sure's `947ea9721`.

## Capabilities

### New capabilities

### Modified capabilities

- `investments`

## Impact

`packages/api/src/services/ledger/queries.ts`, `services/reports.ts`, `services/report-investments.ts`, `services/ledger/holdings.ts`, `domain/holdings/historical-basis.ts`, `services/holdings.ts`, `mcp/holdings.ts`, `services/securities.ts`, `services/prices.ts`, `domain/prices.ts`, `services/ledger/trades.ts`; `docs/sure-parity.md`. No schema change, no migration.
