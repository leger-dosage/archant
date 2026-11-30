## Purpose

Let trusted machine clients access the household API with a persistent credential managed by an administrator. A token carries its creator's current API authority and follows the same household and account authorization rules as that administrator's signed-in requests.

## ADDED Requirements

### Requirement: Manage API tokens

Archant SHALL let an administrator create, inspect and revoke API tokens for machine clients. Token management SHALL require an administrator's Better Auth session and SHALL NOT be available to a request authenticated only by an API token. Each token SHALL have a human-readable name and SHALL remain valid until revoked or its owner ceases to be an administrator. The interface SHALL offer one fixed authority level; it SHALL NOT offer per-token scopes, account allowlists or other permission configuration.

#### Scenario: Create a full-authority token

- **WHEN** an administrator creates a named API token
- **THEN** Archant returns the secret once and identifies the token as carrying that administrator's full API authority

#### Scenario: Inspect existing tokens

- **WHEN** an administrator lists their API tokens
- **THEN** Archant shows each token's name, creation time and last-use time, but never its secret

#### Scenario: Revoke a token

- **WHEN** an administrator revokes one of their tokens
- **THEN** subsequent requests using that token are refused, while other tokens and the administrator's sessions remain valid

#### Scenario: Refuse token management without an administrator session

- **WHEN** a guest, member or API-token-only request tries to create, list or revoke tokens
- **THEN** Archant refuses the request and changes no token

### Requirement: Authenticate household API requests with a token

Archant SHALL accept a valid API token in the HTTP `Authorization: Bearer` header on ordinary household API routes. The token SHALL act as its owning administrator, with that administrator's current role and account access; existing route-level authorization SHALL continue to apply. A supplied invalid or revoked Bearer token SHALL be refused rather than falling back to a session cookie. API tokens SHALL NOT authenticate Better Auth endpoints, initial setup, scheduled bank sync, health checks or the MCP endpoint, which SHALL retain their existing credential requirements.

#### Scenario: Use a valid token on a household API route

- **WHEN** a machine client sends a valid token to an ordinary household API route
- **THEN** Archant applies the owning administrator's current role and account permissions and returns the route's normal response

#### Scenario: Refuse an invalid token even when a session cookie is present

- **GIVEN** a request has a valid session cookie and an invalid Bearer token
- **WHEN** it reaches an ordinary household API route
- **THEN** Archant refuses it as unauthorized and does not use the cookie as a fallback

#### Scenario: Keep special authentication paths separate

- **WHEN** a client sends an API token to Better Auth, setup, scheduled sync, health or MCP
- **THEN** Archant does not accept that token as authentication for the path

#### Scenario: Preserve route permissions

- **GIVEN** a token owner's role or account access does not permit an operation
- **WHEN** the token calls the corresponding household API route
- **THEN** Archant refuses the operation without changing household data

### Requirement: Protect API token secrets and invalidate former administrators

Archant SHALL generate high-entropy API token secrets, store no recoverable plaintext, and exclude token values from responses after creation, logs and exported household data. Archant SHALL invalidate an administrator's API tokens when that user is demoted or removed. A token SHALL be unusable after its owner loses the administrator role, even if its stored row has not yet been removed.

#### Scenario: Do not reveal a token twice

- **GIVEN** an administrator has created an API token
- **WHEN** Archant later lists the token or exports household data
- **THEN** the secret is absent from the response and export

#### Scenario: Do not log a token

- **WHEN** a request uses an API token or token management creates or revokes one
- **THEN** logs contain no token secret

#### Scenario: Demote a token owner

- **WHEN** an administrator who owns API tokens is demoted
- **THEN** their tokens immediately stop authenticating requests and cannot be used again if the user is later promoted

#### Scenario: Remove a token owner

- **WHEN** a user who owns API tokens is removed
- **THEN** their tokens are deleted or permanently invalidated
