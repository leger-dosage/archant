## Context

See `proposal.md` for the motivation. Sure was read at `29289e0b7` (2027-01-02): `app/controllers/api/v1/base_controller.rb`, `accounts_controller.rb`, `app/models/api_key.rb`, `app/controllers/settings/api_keys_controller.rb`, `app/views/api/v1/accounts/`.

Archant already has most of what the routes need. `services/accounts.ts` reads and updates accounts under the actor's permissions (AD-21), and `mcp/` already renders Sure's amounts (`formatMoney`) and types (`SURE_TYPES`). `/api/mcp` is the precedent for a path with its own credential, mounted before `requireSession`.

## Goals / Non-Goals

**Goals:** a script written for Sure's accounts endpoints works against Archant with another address and key; one authorisation path shared with the interface.

**Non-Goals:** transactions and valuations (the next change); every other Sure endpoint; OAuth for `/api/v1`; rate limiting, which Sure turns off when self-hosted.

## Decisions

### An `api_keys` table of our own, not `@better-auth/api-key`

Columns: `id`, `user_id` (cascade), `name`, `scope` (`read` or `read_write`, checked), `key_hash` (unique), `last_used_at`, `revoked_at`, `created_at`. A partial unique index holds one active name per user. The key is 32 random bytes in hex, as Sure's `generate_secure_key`, and only its SHA-256 is stored. A slow hash is unnecessary for 256 random bits. `services/invitations.ts` already does exactly this.

The plugin was considered: pull request #370 used it. It adds a dependency, a table of some twenty columns, its own quota and metadata, and public endpoints under `/api/auth/*` that must each be disabled, including those a later version adds. What Archant needs is one lookup by hash.

### `/api/v1` is a separate Hono application with its own guard

It is mounted beside `/api/mcp`, before `requireSession`, and `/api/v1/*` joins the public paths of the session guard so neither runs on the other. Its middleware, in order: read `X-Api-Key`, hash it, find an unrevoked key whose owner is an administrator, set the request's actor, check the scope for the method. A session cookie is never read there, so `csrf()` does not apply; `sameOrigin` still refuses a foreign `Origin`.

Scope is decided by method: `GET` and `HEAD` need `read`, everything else `read_write`. A new write route is then refused to a read key without anyone thinking of it.

The daily sync and the other day-start tasks do not run from `/api/v1`, as they do not from `/api/mcp`.

### Sure's response shapes, outside Archant's envelope

`/api/v1` answers Sure's objects directly and Sure's errors, `{ error, message, errors? }`, with Sure's codes and statuses. This is an exception to the API contract in `AGENTS.md`, limited to this prefix, as `/api/mcp` and `/api/auth/*` already are. The sub-application has its own `onError`, which maps `AppError` to Sure's codes and never returns an unexpected error's text.

### `last_used_at` is written at most once a minute per key

Sure writes it on every request. SQLite has one writer, and a script that pages through history would take the write lock for each page.

### Demotion revokes

`setMemberRole` revokes the member's keys in its transaction, beside assistant grants. The guard also checks the role on each request, so neither alone is relied on. A password change keeps keys, as in Sure: they are created deliberately for an integration and do not depend on the password. The settings page and the security model say so, since the same change disconnects assistants.

### The OpenAPI file is generated from the Zod schemas

`z.toJSONSchema` gives the schemas, and a spec compares the assembled document with `docs/api/openapi.json`, so a changed response fails the tests until the file is updated. No dependency is needed.

## Risks / Trade-offs

- **A stolen `read_write` key edits accounts until revoked.** The page shows each key's last use; revoking is immediate; no key manages keys, members, bank connections or exports.
- **Sure changes its API.** `docs/sure-parity.md` records the commit read.
- **`balance` is a localised string in Sure.** It is kept for compatibility beside `balance_cents`, which the guide recommends.

## Migration Plan

The migration only adds a table. Rolling back leaves it unused.
