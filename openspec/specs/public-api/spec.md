# public-api

## Purpose

Scripts and applications reach the ledger with a key, through the paths, fields and errors of Sure's API.

## Requirements

### Requirement: API keys

Archant SHALL let an administrator create, list and revoke their own API keys from their signed-in session. Each key SHALL have a name, unique among that administrator's active keys, and either read-only or read and write access. The key SHALL be shown once, at creation, and Archant SHALL store only a hash of it. A key SHALL have no expiry date.

#### Scenario: Create a key

- **WHEN** an administrator creates a key with a name and an access level
- **THEN** the full key is shown once with a way to copy it, and the list afterwards shows its name, access, creation date and last use, never the key.

#### Scenario: Reuse the name of an active key

- **WHEN** an administrator creates a key with the name of one of their active keys
- **THEN** it is refused on the name field, and the name becomes available once the first key is revoked.

#### Scenario: Revoke a key

- **WHEN** an administrator revokes a key and a script then uses it
- **THEN** the request is refused with status 401.

#### Scenario: Another person's keys

- **WHEN** a member, a guest or a request carrying only an API key reaches key management, or an administrator names another administrator's key
- **THEN** nothing is listed, created or revoked.

#### Scenario: Change the password

- **WHEN** an administrator changes their password
- **THEN** their keys keep working, and the settings page says so.

### Requirement: Key authentication

Archant SHALL authenticate `/api/v1` requests by the `X-Api-Key` header alone. A key SHALL act as its owner, with the owner's current account permissions, and only while the owner is an administrator. A key SHALL NOT authenticate any route outside `/api/v1`.

#### Scenario: Missing or invalid key

- **WHEN** a request to any `/api/v1` path has no key, an unknown one or a revoked one, even with a valid session cookie
- **THEN** it answers 401 with `error` set to `unauthorized`, and does not reveal whether the path exists.

#### Scenario: Write with a read-only key

- **WHEN** a read-only key sends a request that writes
- **THEN** it answers 403 with `error` set to `insufficient_scope`, and nothing changes.

#### Scenario: Use a key on the interface's routes

- **WHEN** a request sends a valid key to `/api/accounts` without a session
- **THEN** it answers 401.

#### Scenario: Keys stay out of logs and exports

- **WHEN** a request is logged or the household is exported
- **THEN** neither contains a key or its hash.

### Requirement: Sure's API conventions

`/api/v1` SHALL answer with Sure's field names, error objects and pagination. Lists SHALL accept `page` and `per_page`, 25 by default and 100 at most, and answer `pagination` with `page`, `per_page`, `total_count` and `total_pages`. Errors SHALL be `{ error, message }`, with `errors` for a refused value. An OpenAPI description SHALL document every route.

#### Scenario: Page through a list

- **WHEN** a request asks for `per_page=500` or an unreadable page
- **THEN** it answers 100 items a page at most, or the first page, as Sure.

#### Scenario: Refuse an invalid filter

- **WHEN** a filter has a value Sure refuses, such as `include_disabled=maybe`
- **THEN** it answers 422 with `error` set to `validation_failed`, rather than ignoring the filter.

#### Scenario: Unexpected failure

- **WHEN** an unexpected error occurs
- **THEN** it answers 500 with `error` set to `internal_server_error` and no internal detail.

### Requirement: Accounts API

`/api/v1/accounts` SHALL list and show the accounts the key's owner can read, and update an account's name, institution name, institution domain and exclusion from reports. Balance, currency and type SHALL NOT change there.

#### Scenario: List accounts

- **WHEN** a key lists accounts
- **THEN** active accounts are listed by name with Sure's fields, balances given both as text and as integer minor units, and `include_disabled=true` adds deactivated ones.

#### Scenario: Show an inaccessible account

- **WHEN** a key names an account that does not exist, or that its owner cannot read
- **THEN** both answer 404 with `error` set to `not_found`.

#### Scenario: Update an account

- **WHEN** a read and write key updates the name of an account its owner can edit
- **THEN** the account is answered with the new name, which the interface shows too.

#### Scenario: Send an update as Sure accepts it

- **WHEN** an update sends its fields under `account`, without that key in JSON, or as a form
- **THEN** each is applied, an institution domain keeps its host alone, and a request without any field Archant can update answers 400.

#### Scenario: Update without permission

- **WHEN** the owner can read the account but not edit it
- **THEN** it answers 403 with `error` set to `forbidden`, and nothing changes.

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

- **WHEN** a script records a balance on the day of the bank's own, moves another one there, or changes that one's amount
- **THEN** it answers 422 and nothing changes, while its notes can be updated.

#### Scenario: Update one of two values

- **WHEN** an update gives an amount without a date, or a date without an amount
- **THEN** it answers 422 and nothing changes, while notes alone can be updated.

### Requirement: Key checked before the body

`/api/v1` SHALL refuse a request without a working key, or a write with a read-only one, before reading its body and before making it wait for another request. A body SHALL hold at most 25 MB for attachments, 10 MB for a file of merchants and 64 KB elsewhere. No answer SHALL be kept by a cache.

#### Scenario: Large or slow body without a key

- **WHEN** a request without a working key announces or sends a body, however large or slow
- **THEN** it answers 401 at once.

#### Scenario: Body over the limit

- **WHEN** a request with a working key sends more than its path allows, announced or not
- **THEN** it answers 413 and nothing is recorded.

#### Scenario: Key revoked while waiting

- **WHEN** a key is revoked while one of its requests waits for its turn
- **THEN** that request answers 401.

#### Scenario: Unreadable form

- **WHEN** a request sends a form that cannot be read
- **THEN** it answers 400 with `bad_request`.

### Requirement: Categories API

`/api/v1/categories` SHALL list, show and create categories with Sure's fields. The list SHALL be paginated, sorted by name, and filtered by `roots_only` and `parent_id`.

#### Scenario: Create a category

- **WHEN** a script creates a category with a name alone
- **THEN** it answers 201 with a colour, and an icon suggested by the name.

#### Scenario: Create a subcategory

- **WHEN** a script names a top-level category as the parent
- **THEN** the category takes its parent's colour, and a parent that is unknown or itself a subcategory answers 422.

#### Scenario: Name already taken

- **WHEN** a script creates a category whose name exists, whatever its case
- **THEN** it answers 422 and nothing is created.

### Requirement: Merchants API

`/api/v1/merchants` SHALL list and show merchants with Sure's fields, and create them from a CSV file with a `name` column and optional `color` and `website_url` columns.

#### Scenario: Import a file

- **WHEN** a script sends a file holding new and known names
- **THEN** it answers 201 with the merchants created, and counts the known ones as skipped.

#### Scenario: Refuse a file

- **WHEN** the file is missing, is not a CSV file or has no `name` column
- **THEN** it answers 422 naming the problem, and nothing is created.

### Requirement: Tags API

`/api/v1/tags` SHALL list, show, create, update and delete tags with Sure's fields.

#### Scenario: Create a tag

- **WHEN** a script creates a tag without a colour
- **THEN** it answers 201 with one of Sure's colours.

#### Scenario: Delete a tag

- **WHEN** a script deletes a tag that transactions carry
- **THEN** it answers 204, and those transactions stay without it.

### Requirement: Splits API

`/api/v1/transactions/:id/split` SHALL show, create, replace and remove a split, addressed by its parent or any of its lines. Amounts SHALL use the sign of the transaction's `amount` and sum to it exactly.

#### Scenario: Split a transaction

- **WHEN** a script sends lines that sum to the transaction, each with its own category, merchant, tags, notes or exclusion
- **THEN** it answers 201 with the parent's amount and the lines, and the account's balance does not move.

#### Scenario: Keep the parent's values

- **WHEN** a line has no name or no merchant
- **THEN** it takes the parent's.

#### Scenario: Refuse a split

- **WHEN** the lines do not sum to the transaction, name an unknown reference, or the transaction is a transfer's side, pending, excluded or already split
- **THEN** it answers 422 and nothing changes.

#### Scenario: Replace the lines

- **WHEN** a script updates a split with a new set of lines
- **THEN** the old lines are replaced as a whole, and a split holding a confirmed transfer's side answers 422.

#### Scenario: Remove a split

- **WHEN** a script deletes a split
- **THEN** it answers 204 and the transaction counts again, while a transaction that is not split answers 404.

#### Scenario: Shared account

- **WHEN** the owner may only read or annotate the account
- **THEN** the split is shown, and every write answers 403.

### Requirement: Attachments API

`/api/v1/transactions/:id/attachments` SHALL attach the files sent as `attachments[]`, all or none, within the interface's types, sizes and limit of ten per transaction, and delete one by its id.

#### Scenario: Attach a receipt

- **WHEN** a script sends an image or a PDF for a transaction its owner can annotate
- **THEN** it answers 200 with the file's id, name, type and size, and the interface lists it.

#### Scenario: Send the same file again

- **WHEN** a file identical to one already attached is sent, in the same request or later
- **THEN** it answers the existing attachment and stores nothing more.

#### Scenario: One file is refused

- **WHEN** one of several files is empty, too large, of another type, or would exceed ten
- **THEN** it answers 422 and none is attached.

#### Scenario: Delete an attachment

- **WHEN** a script deletes an attachment of a transaction its owner can edit
- **THEN** it answers 204, while an owner who may only annotate gets 403.
