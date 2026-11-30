## Why

Household members need to bring data from providers without PSD2 support into Archant using their own small connector. A full-authority, revocable API token lets a trusted connector use the existing financial API without requiring browser-session handling or introducing per-token policy configuration.

## What Changes

- Add administrator-managed API tokens for machine clients, with one fixed authority level equivalent to the creating administrator's current permissions.
- Allow a valid token to authenticate requests to Archant's ordinary household API, while keeping Better Auth, setup, scheduled sync and MCP authentication on their existing credential paths.
- Provide a settings interface to create, list and revoke tokens. Show a newly generated secret only once; never store or log its plaintext.
- Reuse existing account authorization and financial services so connector writes follow the same ledger, validation, deduplication and balance rules as other callers.

## Capabilities

### New Capabilities

- `api-access`: Manage administrator API tokens and use them to authenticate machine requests to the household API.

### Modified Capabilities

None.

## Impact

- `packages/api`: Better Auth configuration, API-token verification and request identity/role middleware, management routes, and the existing API request pipeline.
- `packages/data`: token persistence and migration, unless the selected Better Auth API-key plugin supplies a compatible schema.
- `packages/app`: administrator settings UI and locale strings for token lifecycle.
- Tests and deployment/security documentation. Evaluate the API-key plugin against the repository's locked Better Auth version before implementation; do not add environment variables for individual tokens.
