# investments

## Purpose

Securities, prices, trades, positions and investment income.

## Requirements

### Requirement: Security prices

Archant SHALL use dated prices supplied by the administrator or fetched when the household enables price fetching. Fetching SHALL stop at a security's last trade once no account holds it.

#### Scenario: Valuing a position

- **WHEN** a price is available for a security on the requested date
- **THEN** the position is valued using its units and the applicable price.

#### Scenario: Fetching prices for a sold security

- **GIVEN** a security every account has sold out of, its last trade dated in the past
- **WHEN** prices are fetched
- **THEN** the request and the rows written end at that last trade's date, as Sure's `Security::Price::ImportWindows` since `947ea9721`.
- **AND** a security any account still holds, a short position included, is fetched through today.

### Requirement: Trades and holdings

Archant SHALL track buy and sell transactions, positions, average cost and gains. Purchase fees SHALL contribute to cost basis, and a sale's fee SHALL reduce its realised gain.

#### Scenario: Recording a purchase with a fee

- **WHEN** an administrator records a purchase of a held security that carries a fee
- **THEN** the holding includes the purchased units and the fee in its cost basis.

#### Scenario: Realising a gain on a sale with a fee

- **GIVEN** a sale of 10 units at 120 with a fee of 5, against a cost of 100 per unit
- **WHEN** the reports read its realised gain
- **THEN** the gain is 195, the proceeds less the fee less the cost, as Sure's `Trade#realized_gain_loss` since `251b7bc2d`.
- **AND** a sale without a stored cost basis averages each earlier buy's price and fee over its units.

#### Scenario: Weighing positions with cash below zero

- **GIVEN** an account whose balance is 3 000 with 6 960 of holdings, its cash at -3 960
- **WHEN** a member opens its « Positions » tab or an assistant calls `get_holdings`
- **THEN** a position of 3 240 weighs 46.55 %, its value over the largest of the balance, the holdings' total and its own value, as Sure's `Holding#weight` since `9b5b97679`.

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
