Source: GitHub issue #353. First of two pull requests; `transactions-and-valuations-api` follows and closes the issue.

## Why

A household holds accounts Enable Banking will never reach: crowdfunding, money-market funds, online life insurance. Issue #353 asks for a way to feed them from a small script of one's own. Sure answers this with a public REST API under `/api/v1` and API keys. Archant dropped both on 2026-10-14 as a hosted product's concern; the owner reversed that decision on 2027-01-02, and asks for Sure's behaviour unless a departure is justified.

The interface's own routes are not that API: they change with the interface, and nothing protects a script that runs twice from recording twice.

## What Changes

- Administrators create, list and revoke named API keys in « Réglages › Clés API », each `read` or `read_write`, as Sure.
- A key sent in `X-Api-Key` authenticates requests to `/api/v1`, and nowhere else. It acts as its owner, with their current role and account permissions.
- `/api/v1/accounts` lists, shows and updates accounts with Sure's fields, filters, pagination and errors.
- An OpenAPI description of `/api/v1` is published in `docs/api/`, and `docs/deployment.md` explains how to use a key.

## Departures from Sure

- The key is shown once and stored hashed. Sure can show it again, so a copy of its database can hold usable keys.
- A key stops working when its owner stops being an administrator, as Archant's assistants do, and a later promotion does not revive it.
- No logo upload on an account: Archant stores no account logo.
- No OAuth access to `/api/v1`: Sure's serves its mobile apps.

## Capabilities

### New Capabilities

- `public-api`: API keys and the versioned REST API that scripts use.

### Modified Capabilities

- `household-access`: losing the administrator role also revokes API keys.

## Impact

- `@archant/data`: a new `api_keys` table and its migration.
- `@archant/api`: `/api/v1` with its own authentication, error format and routes; key management routes; member demotion; the export and reset table lists.
- `@archant/app`: a settings page, its navigation entry and both locales.
- Documentation: `docs/architecture.md`, `docs/sure-parity.md`, `docs/security-model.md`, `docs/deployment.md`, `AGENTS.md` for the error format exception.
- No new dependency and no environment variable.
