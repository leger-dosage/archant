## ADDED Requirements

### Requirement: Activity breakdown

Archant SHALL break the period's activity down by category and side as Sure's `build_transactions_breakdown` does, and SHALL write the same rows by month in the CSV output. An entry whose amount is zero SHALL appear on neither side. Trades SHALL contribute only dividends and interest, under « Autres investissements ».

#### Scenario: A zero-amount entry

- **GIVEN** the period holds a 0.00 card authorisation in its own category
- **WHEN** a member opens the reports page or downloads its CSV
- **THEN** that category appears under neither income nor expenses, and every other row is unchanged.

#### Scenario: Trades in the breakdown

- **GIVEN** the period holds a buy, a sale, a dividend and an interest payment on an investment account counted in cash flow
- **WHEN** a member opens the reports page
- **THEN** « Autres investissements » lists the dividend and the interest under income, and neither the buy nor the sale appears in the breakdown.

### Requirement: Disposals on closed accounts

Archant SHALL read the period's sales for the investment card's realised gains from every investment account included in reports, active or closed, and SHALL show the card when the period holds such a sale, even without an active investment account.

#### Scenario: The only brokerage is closed

- **GIVEN** the household's only brokerage account, included in reports, sold a holding during the period and was closed afterwards
- **WHEN** a member opens the reports page for that period
- **THEN** the investment card shows, with that sale and its realised gain in its tax-treatment group.

#### Scenario: A closed account excluded from reports

- **GIVEN** the period's only sale is on a closed account excluded from reports
- **WHEN** a member opens the reports page
- **THEN** the investment card stays hidden.
