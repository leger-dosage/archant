## 1. Keys

- [x] 1.1 Add `packages/data/schema/api-keys.ts` and generate its migration. Classify `api_keys` in `LEFT_OUT` (`services/ledger/export.ts`) and in the reset's lists; the table-completeness specs pass.
- [x] 1.2 Write `routes/api-keys.spec.ts`, then `services/api-keys.ts`: create, list, revoke, and authenticate by hash, covering name reuse, another owner, a revoked key and a demoted owner.
- [x] 1.3 Revoke keys in `setMemberRole`; extend `members.spec.ts` with demotion, later promotion and removal.
- [x] 1.4 Add `routes/api-keys.ts` behind `requireRole("admin")`, with its route spec and its line in `routes/middleware/roles.spec.ts`.

## 2. `/api/v1`

- [x] 2.1 Write the spec for the guard, then mount `/api/v1` in `app.ts`: 401 on every path without a valid key, cookie ignored, scope by method, foreign `Origin` refused, a key refused outside `/api/v1`.
- [x] 2.2 Add Sure's error mapping, pagination and typed filter readers, with specs for each refusal.
- [x] 2.3 Write the route spec, then `GET /accounts`, `GET /accounts/:id` and `PATCH /accounts/:id` over `services/accounts.ts`. Cover a shared read-only account and an inaccessible one.
- [x] 2.4 Generate `docs/api/openapi.json` from the schemas, with the spec that fails when it is stale.

## 3. Interface

- [x] 3.1 Add « Réglages › Clés API » at `/settings/api-keys`, its hooks, navigation entry and both locales: list, creation dialog, one-time display, revocation.
- [x] 3.2 Add `e2e/api-keys.spec.ts`: create a key, read accounts with it, revoke it, see it refused; a member does not reach the page.
- [x] 3.3 Check the page visually in light and dark themes, on desktop and mobile widths.

## 4. Documentation and delivery

- [x] 4.1 Add AD-27 to `docs/architecture.md`, and update AD-13, AD-21, `docs/sure-parity.md` (the 2026-10-14 decision is reversed), `docs/security-model.md`, `docs/deployment.md` and the API contract in `AGENTS.md`.
- [x] 4.2 Run the verification gate of `AGENTS.md`, the self-review, then sync the specs and archive this change in its pull request.
