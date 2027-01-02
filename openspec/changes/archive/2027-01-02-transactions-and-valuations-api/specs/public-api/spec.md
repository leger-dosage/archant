## ADDED Requirements

### Requirement: Transactions API

`/api/v1/transactions` SHALL list, show, create, update and delete transactions on the accounts the key's owner can access, with Sure's fields, filters, signs and refusals. Money out SHALL be positive in `amount`, unless `nature` gives the direction. Amounts SHALL be read exactly.

#### Scenario: Record an expense

- **WHEN** a script creates a transaction of `"12.50"` with `nature` set to `expense` on an account its owner can edit
- **THEN** it answers 201 with `signed_amount_cents` set to -1250, and the account's balance falls by that amount.

#### Scenario: Filter a list

- **WHEN** a script filters by account, category, merchant, tag, date, amount, type, text or exclusion
- **THEN** only matching transactions are listed, newest first, deactivated accounts included, and an invalid value answers 422.

#### Scenario: Update part of a transaction

- **WHEN** a script sends only `category_id`
- **THEN** every other field keeps its value, and an empty `tag_ids` list clears the tags while an absent one keeps them.

#### Scenario: Annotate a shared account

- **WHEN** the owner may only annotate the account and the script changes the amount
- **THEN** it answers 403 and nothing changes, while changing the category alone succeeds.

#### Scenario: Protect splits and transfers

- **WHEN** a script edits or deletes a split's line, changes a split's amount, date or nature, or changes the amount of a transfer's side
- **THEN** it answers 422 with `validation_failed` and nothing changes.

#### Scenario: Refuse another currency

- **WHEN** a creation names a currency other than its account's
- **THEN** it answers 422 naming the account's currency, and nothing is recorded.

#### Scenario: Delete a transaction

- **WHEN** a script deletes a transaction on an account its owner can edit
- **THEN** it answers 200 and the balances are computed again from its date.

### Requirement: Repeatable creation

A transaction created with `external_id` SHALL be recorded once per account, `external_id` and `source`. `source` SHALL be `api` when absent, and refused without `external_id`.

#### Scenario: Run a script twice

- **WHEN** the same creation is sent again, even with other values
- **THEN** it answers 200 with the transaction already recorded, unchanged, and records nothing.

#### Scenario: Send the same creation simultaneously

- **WHEN** two identical creations arrive together
- **THEN** one transaction is recorded and both answers give its id.

#### Scenario: Send many creations simultaneously

- **WHEN** a script sends several different creations without waiting for the answers
- **THEN** each is recorded once and answers 201.

#### Scenario: Same identifier elsewhere

- **WHEN** the same `external_id` is used on another account or with another `source`
- **THEN** it records another transaction.

### Requirement: Valuations API

`/api/v1/valuations` SHALL list, show, create and update the recorded balances of accounts the key's owner can access, filtered by account and dates.

#### Scenario: Record today's balance

- **WHEN** a script records an amount for an account and a date
- **THEN** the account's balance follows it from that date, and it answers 201.

#### Scenario: Record the same date again

- **WHEN** a balance already exists on that date
- **THEN** it is replaced rather than duplicated, and `upsert=true` makes the answer 200.

#### Scenario: Leave the bank's balance

- **WHEN** a script records a balance on the day of the bank's own, or changes that one's amount
- **THEN** it answers 422 and nothing changes, while its notes can be updated.

#### Scenario: Update one of two values

- **WHEN** an update gives an amount without a date, or a date without an amount
- **THEN** it answers 422 and nothing changes, while notes alone can be updated.
