## MODIFIED Requirements

### Requirement: Investment activity

Archant SHALL distinguish trades, investment contributions, dividends, interest and fees in the investment ledger. The period's contributions and withdrawals SHALL count money entering or leaving the investment accounts, never trades.

#### Scenario: Reading investment income

- **WHEN** a member views an account with a recorded dividend
- **THEN** the activity identifies the dividend separately from trades.

#### Scenario: Counting contributions and withdrawals

- **GIVEN** an investment account with, in the period, a transfer from a bank account, a deposit labelled `Contribution`, a buy, a sale, a transfer to another investment account and an unlabelled cash line
- **WHEN** a member reads « Apports » and « Retraits » on the dashboard, in « Performance des investissements » or in the print layout
- **THEN** « Apports » sums the transfer from the bank and the labelled deposit, and « Retraits » stays at zero: trades and the move between two investment accounts are internal, and an unlabelled line records no flow, as Sure's `InvestmentStatement::Totals` since `50343bcb6`.
- **AND** a transfer's fee line and an excluded or pending line count on neither side, and « Transactions boursières » still counts every trade.

#### Scenario: A proposed transfer into an investment account

- **GIVEN** a transfer from a bank account into an investment account that the matcher proposed and nobody confirmed yet
- **WHEN** a member reads « Apports » and « Retraits »
- **THEN** its inflow counts only if its label records a flow, as any standard line, since only a confirmed transfer links its sides, as Sure's `Portfolio::FlowClassifier#sql_joins`
- **AND** once confirmed, it counts as a contribution.
