## ADDED Requirements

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

## MODIFIED Requirements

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
