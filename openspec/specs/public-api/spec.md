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
