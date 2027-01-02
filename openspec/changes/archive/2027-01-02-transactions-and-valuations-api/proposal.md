Source: GitHub issue #353. Second of two pull requests, based on `api-keys-and-accounts-api`; it closes the issue.

## Why

With keys and accounts in place, a connector still cannot do its job: record transactions and today's balance. Issue #353 asks for both. Sure's API offers them, and its `external_id` makes a script safe to run again.

## What Changes

- `/api/v1/transactions` lists, shows, creates, updates and deletes transactions with Sure's fields, filters and refusals.
- `external_id` and `source` make a creation repeatable: a second call returns the recorded transaction with status 200 and records nothing.
- `/api/v1/valuations` lists, shows, creates and updates account balances on a date, with Sure's `upsert`.
- The guide gains a complete example: a script that feeds one account each day.

## Departures from Sure

- A transaction is in its account's currency; another one is refused, as everywhere in Archant until exchange rates exist (AD-6).
- `amount` is read as an exact decimal. Sure converts it to a floating-point number.
- An amount with more decimals than the currency holds is refused rather than rounded.
- The bank's own balance changes only with a sync: its notes can be written, its amount cannot, and no balance is recorded on its day.
- The `budget_id` filter waits for the budgets endpoints.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `public-api`: transactions and valuations.

## Impact

- `@archant/api`: routes and schemas under `/api/v1`; small additions to `services/transactions.ts`, `services/snapshots.ts` and their ledger queries.
- Documentation: `docs/api/openapi.json`, `docs/deployment.md`, `docs/sure-parity.md`.
- No migration, no new dependency and no interface change.
