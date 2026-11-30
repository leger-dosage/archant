## Context

See `proposal.md` for the motivation and `specs/api-access/spec.md` for observable behavior. Ordinary `/api` routes currently require a Better Auth session cookie; Better Auth routes, scheduled sync and MCP have separate authentication paths. `app.ts` also establishes the request actor used by `services/account-access.ts`, and AD-21 requires account grants and current roles to apply through assistants. The Better Auth schema is maintained in `packages/data/schema/` and explicitly checked against the plugin models.

## Goals / Non-Goals

**Goals:**

- Let an unattended connector use the existing household REST API with one persistent, administrator-owned Bearer credential.
- Keep authorization equivalent to the token owner's current authority, without per-token scopes, account lists, expiration settings or other configuration.
- Keep token creation and revocation behind an administrator's browser session and make leaked tokens promptly revocable.

**Non-Goals:**

- Add a connector runtime, provider integrations, new financial data models or a separate ingestion pipeline.
- Replace MCP/OAuth for assistants or change its scopes and consent flow.
- Accept API tokens on Better Auth, setup, sync, health or MCP endpoints.
- Make the token management API callable with an API token.

## Decisions

### Use Better Auth's API-key capability, if it meets the required security contract

Evaluate `@better-auth/api-key` against the Better Auth version in the lockfile. Prefer its key generation, secure persistence, verification and management APIs rather than inventing a parallel credential format. Adopt it only if keys are bound to their owning user, plaintext is not recoverable after creation, revocation and verification are available server-side, and its management endpoints can be restricted to an administrator's Better Auth session. Add its schema to the manually maintained Drizzle auth schema and migrations, and keep the schema-completeness test authoritative. If the plugin cannot meet those conditions, use a small Archant-owned token service with the same contract rather than weakening it.

A token has one fixed authority level: the current authority of its administrator owner. It has no configurable scopes, account allowlist or expiry; it remains valid until revoked or the owner ceases to be an administrator. Each connector should have its own named token so it can be revoked independently. Listing returns metadata only; creation is the sole response containing the secret.

### Authenticate only ordinary household API requests

Add Bearer-token authentication as an alternative principal in the ordinary API request pipeline, not as a public-path exception and not as a fabricated Better Auth session. A valid session remains supported. When an Authorization Bearer credential is present, validate it and refuse the request if invalid instead of falling back to a cookie. Resolve the token owner and current role from stored identity data on each request, then populate the same request actor and service dependencies used by session-authenticated routes. Existing route-level role checks and `account-access.ts` remain the authorization source.

Keep Better Auth, setup, sync, health and MCP outside this token path. Guard Better Auth plugin management endpoints explicitly with a current administrator session; they are under the otherwise-public `/api/auth/*` handler. Token CRUD endpoints, if exposed through Hono instead, must likewise require a session and `requireRole("admin")` even when the global pipeline accepts API tokens.

A CLI request with a valid Bearer token must not need browser CSRF state. Exempt CSRF only after the request has been authenticated as a token request; retain `sameOrigin` rejection for a supplied foreign Origin and leave cookie-authenticated writes under their current CSRF checks. Do not broadly exempt ordinary API routes from CSRF.

### Revoke access with the owner's authority

On every token-authenticated request, reject a token whose owner is missing or no longer an administrator. Also revoke/delete that owner's tokens in the administrator-demotion transaction, matching assistant consent cleanup, and let user removal cascade. Never restore keys after a later promotion. This makes the authorization decision current even if cleanup is interrupted.

Keep only a token's identifier, name, creation time and last-use time in list responses. Redact all credential material from logs; never add the secret to export formats. Classify the plugin's table in financial reset behavior explicitly: it is authentication state, not ledger data, and must not be mistaken for an exportable financial table.

### Keep the secret lifecycle in the administrator settings interface

Add an administrator-only API access settings surface using the established typed API client and locale files. Create requires a name, presents the secret once with an explicit copy action, and does not retain it in browser state after dismissal. The list shows metadata and offers revoke confirmation. Do not add environment variables or a separate tunable-policy form.

### Record the architecture decision

During implementation, add an architecture-spine decision describing the API-token principal, session-only key management, full owner authority, special-path exclusions, CSRF boundary and revocation lifecycle. Update AD-13/AD-21 where their current authentication and role descriptions need to account for this credential. Extend auth-schema, export-table and reset-table tests to account for the plugin's database model without exporting token secrets.

## Risks / Trade-offs

- **A stolen token grants the owner's full API authority until revoked** → Show the value once, store only its hash, allow per-connector revocation, expose last use, redact Authorization headers, and document that the credential must be protected like an administrator password.
- **A generic API-key plugin may assume different session, permission or storage semantics** → Verify its locked-version API and schema before adoption; retain the behavior contract and use a small internal adapter if needed.
- **Adding an alternate principal can accidentally bypass global middleware** → Keep it in the central API authentication pipeline, retain role/account checks, test every special-path exclusion and test that an invalid Bearer credential never falls back to a cookie.
- **The CSRF middleware may mistake a command-line request for a browser form** → Skip it only for an already-authenticated Bearer principal, while preserving same-origin validation and session CSRF behavior.
- **A new auth table may be mishandled by financial reset or archive export** → Explicitly classify it as retained auth state and left out of household exports; extend the table-completeness tests.

## Migration Plan

1. Add the API-key schema and migration without changing existing sessions or OAuth consents.
2. Deploy API token verification and session-only management with the feature disabled until the migration has applied, if the Better Auth plugin requires startup schema presence.
3. Enable token creation in the administrator settings UI. Existing users receive no token automatically.
4. Rollback by disabling Bearer authentication and token management before reverting the code. Retain or remove token rows only through a reviewed migration; do not expose or export their stored hashes.

## Open Questions

None. Plugin internals are an implementation choice constrained by the contract above; verify compatibility in the first implementation task.
