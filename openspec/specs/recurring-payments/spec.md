# recurring-payments

## Purpose

Detected and manually scheduled bills and recurring income.

## Requirements

### Requirement: Detect and declare recurring series

Archant SHALL detect recurring payments from transaction history and let administrators declare and edit recurring series.

#### Scenario: Declaring a bill manually

- **WHEN** an administrator adds an active bill and configures its schedule
- **THEN** it appears in the list with the applicable due date.

### Requirement: Occurrences and payments

Archant SHALL show due and overdue occurrences and let administrators settle, reopen, skip, postpone or adjust individual occurrences.

#### Scenario: Settling an occurrence

- **WHEN** an administrator links an eligible payment
- **THEN** the occurrence reflects the applied amount and the same money cannot be counted twice.

### Requirement: Recurring feature preference

Archant SHALL let the household administrator disable recurring pages and automatic detection while retaining the series.

#### Scenario: Disabling recurring payments

- **WHEN** an administrator turns the feature off
- **THEN** automated import and sync runs do not detect series and saved series remain available on re-enable.

### Requirement: Schedule a one-off bill or income

Archant SHALL let administrators schedule a bill or income once on a valid date through Bills and the existing bill assistant tools. This schedule SHALL have one due date and SHALL use the existing occurrence and payment contracts.

#### Scenario: A dated obligation in planning views

- **WHEN** the administrator declares a bill or an income with the Once frequency
- **THEN** Bills shows the selected date and the relevant Upcoming and budget views apply their existing date, status and direction rules to that occurrence.
- **AND** subsequent generation adds no other scheduled date, even in a later year.
- **AND** the occurrence contributes its amount on its date without a monthly or annual equivalent.

#### Scenario: An overdue one-off

- **WHEN** the selected date is already overdue
- **THEN** Bills shows the open occurrence on that date for payment.

#### Scenario: Editing the date

- **WHEN** the administrator moves an open, unallocated one-off to another date
- **THEN** the new date replaces its original occurrence even if it was overdue.
- **AND** earlier obligations kept from a repeating schedule remain payable.

#### Scenario: Preserving payment history

- **WHEN** the administrator tries to move a one-off whose occurrence is closed or carries an allocation
- **THEN** Archant refuses the date change and preserves the occurrence and its allocations.

#### Scenario: Changing frequency

- **WHEN** the administrator changes a repeating schedule to Once without supplying a date
- **THEN** the schedule uses the current due date and preserves earlier obligations under the existing regeneration rules.
- **WHEN** the administrator switches back to a repeating frequency
- **THEN** future dates follow the selected cadence without the one-occurrence limit.

#### Scenario: Importing an archived one-off schedule

- **WHEN** an archive contains a compatible one-off bill or income
- **THEN** Archant reads its existing rule, anchor and count as a Once schedule.

### Requirement: Bills overview by effective due date

Archant SHALL list and total the Bills overview's occurrences by their effective due date, the snoozed date when it is later than the due date, as Sure's `BillsController#index`.

#### Scenario: A bill snoozed into next month

- **WHEN** a bill due this month is snoozed into next month
- **THEN** it lists after this month and stays out of this month's remaining total.
- **AND** once paid, it counts in the paid total of the month that holds its snoozed date only.

#### Scenario: Next seven days across the month's end

- **WHEN** open bills of active series fall due from today through six days on, some next month
- **THEN** « À payer sous 7 jours » sums what remains on each of them, a second occurrence of one bill included, overdue bills left out, and names its last day.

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
