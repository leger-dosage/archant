## MODIFIED Requirements

### Requirement: Bank balances and partial results

Archant SHALL apply successful bank reads independently of failed reads and keep the balance snapshots it records. A bank balance that counted pending lines, or whose pending lines were not all known, SHALL NOT be kept as a snapshot once a later day's balance replaces it.

#### Scenario: An account read is incomplete

- **WHEN** the bank returns a successful read for one account and fails on another
- **THEN** the successful account's results are saved.

#### Scenario: A balance that counted pending lines is replaced

- **WHEN** the previous day's anchor had pending lines added back and the next day's sync brings a new balance
- **THEN** the new balance becomes the anchor and the previous one is not kept as a snapshot.

## ADDED Requirements

### Requirement: Choosing the bank balance

Archant SHALL anchor the bank balance Sure's `select_current_balance` chooses, as a posted-only figure. A closing booked, opening booked or previously closed balance SHALL yield to an interim booked, expected or available balance dated strictly later, a closing booked one also to a later opening or closed one; a card read as debt SHALL never take an available balance on its date; a card read as available credit SHALL take its available balance first. An asset's interim available balance SHALL have its pending money out added back, and an expected balance its pending lines taken off both ways. A type listed twice at different amounts SHALL go to the lower one when their gap is a checking account's overdraft, else to the one naming the latest booking just read, else to the lowest on a checking or savings account, else to the first listed.

#### Scenario: A stale closing booked balance

- **WHEN** the bank lists a closing booked balance of the last business day and an expected balance changed today
- **THEN** the expected balance becomes the anchor, its pending lines taken off.

#### Scenario: A bank that only reports an available balance

- **WHEN** the bank lists one interim available balance and one pending card payment
- **THEN** the anchor is that balance plus the payment.

#### Scenario: A card whose balance is its remaining credit

- **WHEN** a card read as available credit lists an interim booked and an interim available balance
- **THEN** the available one is read.

#### Scenario: A closing booked balance listed twice

- **WHEN** a checking account with an arranged overdraft lists two closing booked balances whose gap is that overdraft
- **THEN** the lower one becomes the anchor.
