# recurring-payments

## Purpose

Detected and manually scheduled bills and recurring income.

## Requirements

### Requirement: Detect and declare recurring series

Archant SHALL detect recurring payments from transaction history and let administrators declare and edit recurring series.

#### Scenario: Declaring a bill manually

- **WHEN** an administrator adds an active bill and configures its schedule
- **THEN** it appears in the list with the applicable due date.

#### Scenario: Recurring transfers on different days

- **GIVEN** a recurring transfer between two accounts for an amount on one day of the month
- **WHEN** an administrator marks as recurring a transfer between the same accounts for the same amount and currency more than two days from that series' schedule
- **THEN** Archant creates a second recurring transfer on the transfer's day.
- **WHEN** the transfer falls within two days of an existing series' schedule
- **THEN** Archant refuses it as already followed and writes nothing.

#### Scenario: Moving a recurring transfer's day

- **WHEN** an administrator moves a recurring transfer onto a day another recurring transfer between the same accounts, amount and currency holds
- **THEN** Archant refuses the edit and keeps the saved day.

#### Scenario: A neighbour's transfers keep no series alive

- **WHEN** stale series are cleaned
- **THEN** a transfer whose confirmed payment belongs to another recurring transfer does not keep this one active.

### Requirement: Occurrences and payments

Archant SHALL show due and overdue occurrences and let administrators settle, reopen, skip, postpone or adjust individual occurrences.

#### Scenario: Settling an occurrence

- **WHEN** an administrator links an eligible payment
- **THEN** the occurrence reflects the applied amount and the same money cannot be counted twice.

#### Scenario: A charge split before matching

- **GIVEN** a bill's charge split into lines before the matcher runs
- **WHEN** the matcher runs
- **THEN** the charge settles the bill as it would had it been split afterwards.
- **AND** the occurrence sheet offers the charge, and accepts it as a payment by hand.

#### Scenario: A split pays once

- **GIVEN** a split charge whose parent or one of whose lines already pays a bill, a suggestion included
- **WHEN** the matcher or an administrator would pay a bill with the other side of that split
- **THEN** Archant refuses it, saying the split already pays a bill, and leaves the occurrence open for another transaction.
- **AND** two lines of one split may each pay their own bill.

#### Scenario: A due-day move keeps one occurrence per cycle

- **GIVEN** a bill whose current cycle is paid, skipped or overdue
- **WHEN** its due day moves within that cycle
- **THEN** generation adds no second occurrence for that cycle on the new day.
- **AND** every other date of the schedule, a close second day of the same schedule included, is still generated.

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

### Requirement: Record a payment at its actual amount

Archant SHALL record a payment linked to a transaction at the transaction's amount when it is the occurrence's only payment, the transaction pays nothing else, and the amount is within the bill's tolerance band. The band SHALL be the larger of 7.5 % and the tolerance the bill learned, never past 25 %, and the same band SHALL decide matching, this amount and whether a single payment pays the occurrence. Payments of an ended bill SHALL not count against their transaction.

#### Scenario: A single payment inside the band

- **WHEN** a 46,80 € transaction pays a 40,00 € occurrence that the bill's learned tolerance covers and that nothing else pays
- **THEN** the payment is 46,80 € and the occurrence is paid.

#### Scenario: A partial or accumulated payment

- **WHEN** the occurrence already has a confirmed payment, or the transaction already pays another occurrence, or the amount is outside the band
- **THEN** the payment is bounded by what the occurrence still needs and what the transaction has left.

#### Scenario: A manual attach that teaches the band

- **WHEN** the owner attaches, without typing an amount, a transaction 8 % above the expected amount as the occurrence's only payment
- **THEN** the bill learns a tolerance of 8,0 % rounded up and the payment is the whole transaction.
- **AND** an amount the owner typed is kept as typed.

#### Scenario: A transaction that paid an ended bill

- **WHEN** the owner ends a detected bill and attaches one of its transactions to another bill
- **THEN** the transaction's whole amount is available and it is offered among the candidates.
- **AND** a transaction an active bill already spent is still refused.
