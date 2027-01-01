# assistant-access

## Purpose

Authorise connections to household tools over the Model Context Protocol.

## Requirements

### Requirement: Authorising an assistant

Archant SHALL let administrators authorise an assistant connection, inspect its access and revoke it.

#### Scenario: An assistant's access is revoked

- **WHEN** the formerly authorised assistant attempts to call a tool
- **THEN** the server refuses the connection's access.

### Requirement: Read and write tools

Archant SHALL allow an authorised assistant to read household finances. Write tools SHALL require write access granted by the administrator.

#### Scenario: Using a read-only connection

- **WHEN** a connected assistant attempts to record a transaction
- **THEN** the server refuses the write and the ledger remains unchanged.

### Requirement: Sure's budget tools' inputs

Archant SHALL allow get_budget and update_budget to use the same inputs, ordering and refusal keys as the supported Sure tools.

#### Scenario: Start a budget with a partial update

- **GIVEN** `update_budget` with only `categories`, `expected_income` or `budgeted_spending` for a month without a stored budget
- **WHEN** it runs
- **THEN** it saves the provided fields and creates a budget record if needed. A missing planned spending amount stays unset, and setting planned spending defaults still-unset expected income to zero. A refused update leaves the month unchanged, including when it had no record.

#### Scenario: Apply repeated categories in order

- **GIVEN** `categories` naming one category twice
- **WHEN** it runs
- **THEN** both entries apply, subcategories first and parents last, in the order given, the last amount of each winning, as Sure's `UpdateBudget#call`; nothing is refused for the repeat.

#### Scenario: Reject invalid updates

- **GIVEN** an input Sure refuses
- **WHEN** it runs
- **THEN** it answers Sure's keys in Sure's order: `no_changes` without a field, `invalid_month` out of bounds, `invalid_params` for a bad month slug, a negative amount, an unknown category or « Non classé » with Sure's messages, and `validation_failed` only for a refusal of the saved row; an amount with more decimals than the currency holds stays refused, money being integer minor units, as `invalid_params`.

#### Scenario: Read prior months without writing

- **GIVEN** `get_budget` with `prior_months`
- **WHEN** an earlier month in bounds has no stored budget
- **THEN** it is left out of `months` and counted in `months_unavailable`. A prior month with a stored budget record is included even if the record has no planned spending. An out-of-bounds month is neither listed nor counted, including when it is the target. The response can still list earlier months within bounds. The target is computed without a write when it is within bounds and has no record.

### Requirement: Sure's `create_goal` contract

Archant SHALL accept the supported Sure create_goal inputs and match active depository accounts by name.

#### Scenario: Accept the supported goal arguments

- **GIVEN** `create_goal`
- **WHEN** an assistant calls it
- **THEN** it takes Sure's parameters alone, `name`, `target_amount`, `target_date`, `linked_account_names`, `earmarks` and `notes`, and creates a one-off goal, as Sure's `CreateGoal`; `kind` and `target_months` go, and the refusal of a reserve's date with them.

#### Scenario: Match active depository accounts

- **GIVEN** `linked_account_names`
- **WHEN** the names are matched
- **THEN** they are matched among the active current and savings accounts, Sure's visible `Depository` accounts; an investment account's name answers `unknown_accounts` with `available_accounts`.

#### Scenario: Return available account details

- **GIVEN** `available_accounts` in a refusal
- **WHEN** it lists an account
- **THEN** it gives `name`, `currency`, `free_to_earmark` and `claimed_in_full`, `free_to_earmark` being the balance less the fixed earmarks of goals neither completed nor archived, as Sure's `Account#free_to_earmark`, so an account claimed in full no longer reads `0,00 €`.

#### Scenario: Preserve get_goals

- **GIVEN** `get_goals`
- **WHEN** this story ships
- **THEN** it stays as it is, an Archant addition Sure lacks (owner's decision of 2026-10-14); AD-19 changes with this story, `fundableAccountsNamed` matching depository accounts.

### Requirement: Sure's `get_income_statement` monthly insights

Archant SHALL compute `get_income_statement`'s `insights.median_monthly_income`, `median_monthly_expenses` and `avg_monthly_expenses` over the calendar months of the requested period, from the same counted rows as the period's totals, as Sure's `31269e676`. The median of an even count of months SHALL be the mean of the middle two. `net_income` and `savings_rate` SHALL stay the period's, and an answer with `account_ids` SHALL carry no insights.

#### Scenario: Insights cover only the requested period

- **GIVEN** expenses of 300,00 in January 2021, 100,00 in February, 150,00 and 50,00 in March, an income of 1 000,00 in March, and an expense of 5 000,00 and an income of 9 000,00 in June
- **WHEN** an assistant calls `get_income_statement` from 2021-01-01 to 2021-03-31
- **THEN** `median_monthly_expenses` and `avg_monthly_expenses` read 200,00 € and `median_monthly_income` reads 1 000,00 €, June left out.

### Requirement: Months counted in the monthly insights

A side SHALL count a month that holds at least one of its lines, a 0,00 expense included, and leave out the others. A side without a month SHALL give 0.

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
