## ADDED Requirements

### Requirement: Sure's `get_income_statement` monthly insights

Archant SHALL compute `get_income_statement`'s `insights.median_monthly_income`, `median_monthly_expenses` and `avg_monthly_expenses` over the calendar months of the requested period, from the same counted rows as the period's totals, as Sure's `31269e676`. A side SHALL count a month that holds at least one of its lines, a 0,00 expense included, and leave out the others. The median of an even count of months SHALL be the mean of the middle two. A side without a month SHALL give 0. `net_income` and `savings_rate` SHALL stay the period's, and an answer with `account_ids` SHALL carry no insights.

#### Scenario: Insights cover only the requested period

- **GIVEN** expenses of 300,00 in January 2021, 100,00 in February, 150,00 and 50,00 in March, an income of 1 000,00 in March, and an expense of 5 000,00 and an income of 9 000,00 in June
- **WHEN** an assistant calls `get_income_statement` from 2021-01-01 to 2021-03-31
- **THEN** `median_monthly_expenses` and `avg_monthly_expenses` read 200,00 € and `median_monthly_income` reads 1 000,00 €, June left out.

#### Scenario: A month whose only expense is zero counts

- **GIVEN** a 0,00 expense in January 2021 and a 100,00 expense in February
- **WHEN** an assistant asks for January and February 2021
- **THEN** `median_monthly_expenses` and `avg_monthly_expenses` read 50,00 €.

#### Scenario: A month whose only expense is in another currency is left out

- **GIVEN** a 100,00 expense in January 2021 on an account in another currency and a 100,00 expense in February on an account in the reporting currency
- **WHEN** an assistant asks for January and February 2021
- **THEN** `median_monthly_expenses` and `avg_monthly_expenses` read 100,00 €.

#### Scenario: A period without transactions

- **WHEN** an assistant asks for a year without any counted transaction
- **THEN** `median_monthly_income`, `median_monthly_expenses` and `avg_monthly_expenses` read 0,00 €.
