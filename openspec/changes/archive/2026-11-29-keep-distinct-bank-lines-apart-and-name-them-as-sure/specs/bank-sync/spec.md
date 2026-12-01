## MODIFIED Requirements

### Requirement: Pending and duplicate entries

Archant SHALL reconcile eligible pending and booked entries in place and let administrators resolve ambiguous duplicates. Booked bank lines with distinct entry references SHALL stay distinct even when every other field matches.

#### Scenario: Booking a pending entry

- **WHEN** a booked entry matches an eligible pending entry
- **THEN** the ledger keeps a single entry with the booked data.

#### Scenario: Two identical operations on the same day

- **WHEN** the bank lists two booked lines with the same date, amount, parties and remittance under two entry references
- **THEN** the ledger holds two entries, and a later sync of the same lines adds none.
- **AND** a pending or reference-less copy of their content adds no entry.

## ADDED Requirements

### Requirement: Bank line names

Archant SHALL name a bank line after its counterparty, else after a descriptive remittance joined to the bank's transaction type, else after that type, else after its remittance, and SHALL never treat the account holder's own name as the payee or a merchant.

#### Scenario: A card purchase without counterparty

- **WHEN** a line has no counterparty, the type « Card purchase » and the remittance « RACKSTA KROG »
- **THEN** the line is named « RACKSTA KROG - Card purchase ».

#### Scenario: The holder's name in the remittance

- **WHEN** a card payment's remittance ends with the account holder's name, which is also a known merchant
- **THEN** that name neither names the line's merchant nor its payee.
