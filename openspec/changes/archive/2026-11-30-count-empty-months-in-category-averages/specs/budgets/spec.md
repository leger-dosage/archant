## ADDED Requirements

### Requirement: Category spending statistics

Archant SHALL show on each envelope's sheet its category's median and average monthly spending, as Sure's `median_monthly_expense` and `avg_monthly_expense`, from the category's own counted rows over the whole history, grouped by the period of the budget shown. The median SHALL take the periods holding a line. The average SHALL count every period from the category's first one with a line to its end period, at most twelve, a period without a line counting as zero, as Sure's `IncomeStatement::CategoryStats` since #5018.

#### Scenario: Count a month without spending as zero

- **GIVEN** a category spent 300 € once, in the first of four past months that each hold a counted row of the household
- **WHEN** a member opens its envelope's sheet
- **THEN** « Moyenne » reads 75 € and « Médiane » 300 €.

#### Scenario: Start at the category's own first month

- **GIVEN** two years of history and a category first spent 1 000 € in each of the last two months
- **WHEN** its sheet shows
- **THEN** « Moyenne » reads 1 000 €: the months before the category's first one never count.

#### Scenario: Leave the current month out until it holds spending

- **GIVEN** a category spent 100 € in each of the last three months and nothing yet in the current one
- **WHEN** its sheet shows
- **THEN** « Moyenne » reads 100 €; once the current month holds a line of it, the current month counts as one of the twelve.

#### Scenario: Cover twelve months at most

- **GIVEN** a category spent once five years ago, then 1 000 € in each of the last three months
- **WHEN** its sheet shows
- **THEN** « Moyenne » reads 250 €, the last twelve months only, while « Médiane » still reads over the whole history.

#### Scenario: End at the household's latest past month

- **GIVEN** a category spent 100 € in each month from eighteen to seven months ago and 100 € in the current one, and no counted row in between
- **WHEN** its sheet shows
- **THEN** « Moyenne » reads 50 €: the twelve months up to the current one.
