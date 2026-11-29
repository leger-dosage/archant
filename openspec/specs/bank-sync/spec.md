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

Archant SHALL reconcile eligible pending and booked entries in place and let administrators resolve ambiguous duplicates. A booked line SHALL absorb a pending entry by amount only when that entry is the single live match, and each sync SHALL clean up the pending entries of the accounts it read.

#### Scenario: Booking a pending entry

- **WHEN** a booked entry matches an eligible pending entry
- **THEN** the ledger keeps a single entry with the booked data.

#### Scenario: Two pending entries of the same amount

- **WHEN** a booked line without a known reference arrives and two live pending entries of the connection have its amount and are dated 0 to 8 days before it
- **THEN** the ledger creates the booked line as a new entry and leaves both pending entries unchanged.

#### Scenario: An excluded pending entry

- **WHEN** the only pending entry of a booked line's amount within the window is excluded
- **THEN** the ledger creates the booked line as a new entry and leaves the excluded entry unchanged.

#### Scenario: A pending entry booked beside it

- **WHEN** after a sync a live pending entry has exactly one booked entry of the same connection, amount and currency dated 0 to 8 days after it, and no other live pending entry could match that booked entry
- **THEN** the sync excludes the pending entry.

#### Scenario: A stale pending entry

- **WHEN** after a sync a live pending entry is dated more than 8 days before today in the household's time zone
- **THEN** the sync excludes it and marks it as excluded by the cleanup
- **AND** when the bank later books it under the same reference, the booked entry is counted again unless its exclusion was changed since.

#### Scenario: A user's exclusion choice

- **WHEN** the user locked a pending entry's exclusion
- **THEN** no sync cleanup changes it.

### Requirement: Renewal and disconnection

Archant SHALL warn before consent expires and let administrators renew, unlink one bank account or disconnect a bank without deleting ledger history.

#### Scenario: Disconnecting with missing credentials

- **WHEN** the administrator disconnects an existing connection whose connector credentials cannot be read
- **THEN** Archant disconnects it locally and retains its financial history.
