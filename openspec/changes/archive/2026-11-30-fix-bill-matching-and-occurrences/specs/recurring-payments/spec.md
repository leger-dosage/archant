## MODIFIED Requirements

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
