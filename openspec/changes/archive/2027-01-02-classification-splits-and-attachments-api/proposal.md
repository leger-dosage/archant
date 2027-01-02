Source: the owner's decision of 2 January 2027 to follow Sure's public API (AD-27), after GitHub issue #353. First of two changes for its second batch; `investments-api` follows.

## Why

A script can record a transaction, but it cannot find the id of the category to file it under, create a tag, split a purchase or attach its receipt. Sure's API offers all four, and a client written for Sure expects them.

## What Changes

- `/api/v1/categories` lists, shows and creates categories.
- `/api/v1/merchants` lists and shows merchants, and creates several from a CSV file.
- `/api/v1/tags` lists, shows, creates, updates and deletes tags.
- `/api/v1/transactions/:id/split` shows, creates, replaces and removes a split, from its parent or one of its lines. A line can carry a merchant, tags, notes and an exclusion, which the ledger does not accept yet.
- `/api/v1/transactions/:id/attachments` adds files and deletes one. A file already attached is not added twice.
- Uploads get their own size limit.

## Departures from Sure

- A merchant has no logo: `logo_url` is null and `/merchants/:id/logo` answers 404. Archant stores none.
- Every merchant's `type` is `FamilyMerchant`: one household shares one list.
- Names keep the interface's rules: unique whatever their case, within its length limits.
- A category no keyword matches gets the icon `tag`: Sure's `shapes` is not one the interface draws.
- A file of merchants holds 10,000 rows at most, as an import does. Sure sets no limit; each row is a write.
- A split is sent in JSON, not as a form. It holds 50 lines at most, and a line's amount must fit the currency's minor unit rather than be rounded.
- One upload request holds 25 MB at most. Sure sets no total; Archant reads the body in memory. A file of merchants holds 10 MB, as in Sure. Attachments are deduplicated, so a script can send the rest in another request.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `public-api`: categories, merchants, tags, splits and attachments; the size of a body.

## Impact

- `@archant/api`: routes and schemas under `/api/v1`, `services/ledger/splits.ts`, `services/ledger/attachments.ts`, body limits in `routes/v1/api.ts`.
- Documentation: `docs/api/openapi.json`, `docs/deployment.md`, `docs/sure-parity.md`, AD-27.
- No migration, no new dependency and no interface change.
