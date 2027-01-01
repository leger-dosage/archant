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

Archant SHALL apply successful bank reads independently of failed reads and keep the balance snapshots it records. A bank balance that counted pending lines, or whose pending lines were not all known, SHALL NOT be kept as a snapshot once a later day's balance replaces it.

#### Scenario: An account read is incomplete

- **WHEN** the bank returns a successful read for one account and fails on another
- **THEN** the successful account's results are saved.

#### Scenario: A balance that counted pending lines is replaced

- **WHEN** the previous day's anchor had pending lines added back and the next day's sync brings a new balance
- **THEN** the new balance becomes the anchor and the previous one is not kept as a snapshot.

### Requirement: Pending and duplicate entries

Archant SHALL reconcile eligible pending and booked entries in place and let administrators resolve ambiguous duplicates. Booked bank lines with distinct entry references SHALL stay distinct even when every other field matches. A booked line SHALL absorb a pending entry by amount only when that entry is the single live match, and each sync SHALL clean up the pending entries of the accounts it read.

#### Scenario: Booking a pending entry

- **WHEN** a booked entry matches an eligible pending entry
- **THEN** the ledger keeps a single entry with the booked data.

#### Scenario: Two identical operations on the same day

- **WHEN** the bank lists two booked lines with the same date, amount, parties and remittance under two entry references
- **THEN** the ledger holds two entries, and a later sync of the same lines adds none.
- **AND** a pending or reference-less copy of their content adds no entry.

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

### Requirement: Bank line names

Archant SHALL name a bank line after its counterparty, else after a descriptive remittance joined to the bank's transaction type, else after that type, else after its remittance, and SHALL never treat the account holder's own name as the payee or a merchant.

#### Scenario: A card purchase without counterparty

- **WHEN** a line has no counterparty, the type « Card purchase » and the remittance « RACKSTA KROG »
- **THEN** the line is named « RACKSTA KROG - Card purchase ».

#### Scenario: The holder's name in the remittance

- **WHEN** a card payment's remittance ends with the account holder's name, which is also a known merchant
- **THEN** that name neither names the line's merchant nor its payee.

### Requirement: The browser's address on bank data calls

Archant SHALL send a bank that requires the `Psu-Ip-Address` header alone the browser's stored address only when that address is globally reachable, and no PSU header otherwise.

#### Scenario: A private or special-purpose address is stored

- **WHEN** a sync reads a bank that requires `Psu-Ip-Address` alone and the stored address is private, loopback, link-local, carrier-grade NAT, another special-purpose range, an IPv6 address embedding one of these, or unreadable
- **THEN** its balance and transaction calls carry no `Psu-Ip-Address` header.

#### Scenario: A public address is stored

- **WHEN** a sync reads a bank that requires `Psu-Ip-Address` alone and the stored address is public, IPv4 or IPv6
- **THEN** its balance and transaction calls carry that address as `Psu-Ip-Address`.

### Requirement: Choosing the bank balance

Archant SHALL anchor the bank balance Sure's `select_current_balance` chooses, as a posted-only figure. A closing booked, opening booked or previously closed balance SHALL yield to an interim booked, expected or available balance dated strictly later, a closing booked one also to a later opening or closed one; a card read as debt SHALL never take an available balance on its date; a card read as available credit SHALL take its available balance first.

#### Scenario: A stale closing booked balance

- **WHEN** the bank lists a closing booked balance of the last business day and an expected balance changed today
- **THEN** the expected balance becomes the anchor, its pending lines taken off.

#### Scenario: A card whose balance is its remaining credit

- **WHEN** a card read as available credit lists an interim booked and an interim available balance
- **THEN** the available one is read.

### Requirement: Pending money in the bank balance

An asset's interim available balance SHALL have its pending money out added back, and an expected balance its pending lines taken off both ways.

#### Scenario: A bank that only reports an available balance

- **WHEN** the bank lists one interim available balance and one pending card payment
- **THEN** the anchor is that balance plus the payment.

### Requirement: A bank balance type listed twice

A type listed twice at different amounts SHALL go to the lower one when their gap is a checking account's overdraft, else to the one naming the latest booking just read, else to the lowest on a checking or savings account, else to the first listed.

#### Scenario: A closing booked balance listed twice

- **WHEN** a checking account with an arranged overdraft lists two closing booked balances whose gap is that overdraft
- **THEN** the lower one becomes the anchor.
