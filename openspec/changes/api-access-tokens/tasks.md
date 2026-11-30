## 1. Token storage and Better Auth integration

- [x] 1.1 Verify `@better-auth/api-key` at the lockfile's Better Auth version supports user-bound keys, one-time secret disclosure, non-recoverable storage, server-side verification and revocation; record the selected integration and verify its focused tests pass.
- [x] 1.2 Add the selected token schema, migration and Better Auth configuration; include its tables in `AUTH_SCHEMA` and verify the auth schema-completeness and migration tests pass.
- [x] 1.3 Implement token creation, metadata listing, last-use tracking and revocation for an administrator; verify secrets are returned only at creation, never logged, and subsequent use after revocation is refused.

## 2. Authenticate machine requests safely

- [x] 2.1 Add Bearer authentication to ordinary household API requests, resolve the token owner and current administrator role, and populate the same actor and service dependencies as a session; verify valid-token requests use existing routes and account authorization tests pass.
- [x] 2.2 Refuse malformed, unknown and revoked Bearer tokens without falling back to a valid session cookie; verify special paths retain their existing credential requirements.
- [x] 2.3 Preserve browser CSRF and same-origin protection while permitting authenticated CLI Bearer writes without browser CSRF state; verify cross-origin writes and cookie-authenticated write tests still refuse.
- [x] 2.4 Require an administrator's Better Auth session for token-management operations, including any Better Auth plugin endpoints; verify unauthenticated, member, guest and API-token-only requests cannot manage tokens.
- [x] 2.5 Revoke or invalidate keys on administrator demotion and user removal, and prevent a later promotion from restoring them; verify these role-transition tests pass.

## 3. Administrator token interface and documentation

- [x] 3.1 Add administrator settings UI to create, list and revoke named tokens, with a one-time secret display and no retained secret after dismissal; verify locale completeness and component tests.
- [x] 3.2 Document how a self-hoster creates, sends, protects and revokes a full-authority Bearer token, including that it has administrator-level access; verify all documented routes and headers match the API.

## 4. Data handling and verification

- [x] 4.1 Classify API-key rows as authentication state in financial reset and export handling; verify reset-table completeness and archive export tests prove no token secret or credential row is exported.
- [x] 4.2 Add route and end-to-end coverage for token creation, one-time display, successful API use, current-role enforcement, revocation and secret redaction; verify the focused API and browser suites pass.
- [ ] 4.3 Run the repository verification gate from `AGENTS.md` and verify all checks pass without modifying tracked files afterward.
