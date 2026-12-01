## MODIFIED Requirements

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
