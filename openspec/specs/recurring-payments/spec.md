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
