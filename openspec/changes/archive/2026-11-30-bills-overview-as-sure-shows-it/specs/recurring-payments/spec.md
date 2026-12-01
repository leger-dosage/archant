## ADDED Requirements

### Requirement: Bills overview by effective due date

Archant SHALL list and total the Bills overview's occurrences by their effective due date, the snoozed date when it is later than the due date, as Sure's `BillsController#index`.

#### Scenario: A bill snoozed into next month

- **WHEN** a bill due this month is snoozed into next month
- **THEN** it lists after this month and stays out of this month's remaining total.
- **AND** once paid, it counts in the paid total of the month that holds its snoozed date only.

#### Scenario: Next seven days across the month's end

- **WHEN** open bills of active series fall due from today through six days on, some next month
- **THEN** « À payer sous 7 jours » sums what remains on each of them, a second occurrence of one bill included, overdue bills left out, and names its last day.

#### Scenario: A due day moved past an overdue occurrence

- **WHEN** an overdue bill's due day moves to a date of the same cycle within the next seven days
- **THEN** the overdue occurrence stays the cycle's only one, in « Requiert votre attention », and « À payer sous 7 jours » does not count it again.

### Requirement: Current bills and suggested bills

Archant SHALL keep ended series and income suggestions out of the lists of current bills, as Sure.

#### Scenario: Ended series in all bills

- **WHEN** a member opens all bills without the « Terminée » filter
- **THEN** ended series are hidden, the default option reads « Factures en cours », and an empty list that only hides ended series says so with a link to that filter.

#### Scenario: Subscription price changes

- **WHEN** all bills is filtered to subscriptions
- **THEN** its price changes come only from subscriptions that have not ended and that the member can read.

#### Scenario: Detected income

- **WHEN** detection suggests a recurring income
- **THEN** Bills does not offer it as a possible bill, and Settings › Recurring offers it apart as a possible income.
