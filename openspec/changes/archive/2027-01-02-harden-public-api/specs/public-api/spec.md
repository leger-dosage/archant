## ADDED Requirements

### Requirement: Key checked before the body

`/api/v1` SHALL refuse a request without a working key before reading its body and before making it wait for another request. A body SHALL hold at most 64 KB. No answer SHALL be kept by a cache.

#### Scenario: Large or slow body without a key

- **WHEN** a request without a working key announces or sends a body, however large or slow
- **THEN** it answers 401 at once.

#### Scenario: Body over the limit

- **WHEN** a request with a working key sends more than 64 KB, announced or not
- **THEN** it answers 413 and nothing is recorded.

#### Scenario: Key revoked while waiting

- **WHEN** a key is revoked while one of its requests waits for its turn
- **THEN** that request answers 401.

#### Scenario: Unreadable form

- **WHEN** a request sends a form that cannot be read
- **THEN** it answers 400 with `bad_request`.

## MODIFIED Requirements

### Requirement: Valuations API

`/api/v1/valuations` SHALL list, show, create and update the recorded balances of accounts the key's owner can access, filtered by account and dates.

#### Scenario: Record today's balance

- **WHEN** a script records an amount for an account and a date
- **THEN** the account's balance follows it from that date, and it answers 201.

#### Scenario: Record the same date again

- **WHEN** a balance already exists on that date
- **THEN** it is replaced rather than duplicated, and `upsert=true` makes the answer 200.

#### Scenario: Leave the bank's balance

- **WHEN** a script records a balance on the day of the bank's own, moves another one there, or changes that one's amount
- **THEN** it answers 422 and nothing changes, while its notes can be updated.

#### Scenario: Update one of two values

- **WHEN** an update gives an amount without a date, or a date without an amount
- **THEN** it answers 422 and nothing changes, while notes alone can be updated.
