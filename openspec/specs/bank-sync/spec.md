# bank-sync

## Purpose

Enable Banking credentials, consent, read scheduling and ledger updates.

## Requirements

### Requirement: Bank setup and consent

Archant SHALL let administrators configure Enable Banking, choose a bank, consent at the bank and link selected accounts.

#### Scenario: Linking a bank account

- **WHEN** the bank returns its authorised accounts after consent
- **THEN** the administrator can link a returned account and choose the initial history start date.

### Requirement: Sync scheduling and progress

Archant SHALL sync active links on demand, at the configured daily time when enabled, and on the first signed-in visit of a day when no sync has started since midnight.

#### Scenario: Concurrent sync request

- **WHEN** an administrator requests a sync while one is running
- **THEN** Archant reports that a sync is in progress.

### Requirement: Bank balances and partial results

Archant SHALL apply successful bank reads independently of failed reads and keep the balance snapshots it records.

#### Scenario: An account read is incomplete

- **WHEN** the bank returns a successful read for one account and fails on another
- **THEN** the successful account's results are saved.

### Requirement: Pending and duplicate entries

Archant SHALL reconcile eligible pending and booked entries in place and let administrators resolve ambiguous duplicates. Booked bank lines with distinct entry references SHALL stay distinct even when every other field matches.

#### Scenario: Booking a pending entry

- **WHEN** a booked entry matches an eligible pending entry
- **THEN** the ledger keeps a single entry with the booked data.

#### Scenario: Two identical operations on the same day

- **WHEN** the bank lists two booked lines with the same date, amount, parties and remittance under two entry references
- **THEN** the ledger holds two entries, and a later sync of the same lines adds none.
- **AND** a pending or reference-less copy of their content adds no entry.

### Requirement: Renewal and disconnection

Archant SHALL warn before consent expires and let administrators renew, unlink one bank account or disconnect a bank without deleting ledger history.

#### Scenario: Disconnecting with missing credentials

- **WHEN** the administrator disconnects an existing connection whose connector credentials cannot be read
- **THEN** Archant disconnects it locally and retains its financial history.

### Requirement: Bank line names

Archant SHALL name a bank line after its counterparty, else after a descriptive remittance joined to the bank's transaction type, else after that type, else after its remittance, and SHALL never treat the account holder's own name as the payee or a merchant.

#### Scenario: A card purchase without counterparty

- **WHEN** a line has no counterparty, the type « Card purchase » and the remittance « RACKSTA KROG »
- **THEN** the line is named « RACKSTA KROG - Card purchase ».

#### Scenario: The holder's name in the remittance

- **WHEN** a card payment's remittance ends with the account holder's name, which is also a known merchant
- **THEN** that name neither names the line's merchant nor its payee.
