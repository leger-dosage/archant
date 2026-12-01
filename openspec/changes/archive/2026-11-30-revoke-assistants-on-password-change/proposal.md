# Revoke assistants on every password change

## Why

Sure revokes every OAuth token of a user on every password change (`5abf9de6e`, we-promise/sure#4191) and makes sure a token issued during the change cannot survive it (`211e429c7`, we-promise/sure#5433). In Archant, a password change ends the browser sessions but leaves every assistant connected: its refresh token holds `offline_access`, which Better Auth keeps when a session ends, and lives thirty days. Someone who connected an assistant with a stolen password keeps it after the owner changes the password.

Sure also sends a restrictive `Permissions-Policy` (`fefce9b49`, we-promise/sure#3246). Archant's Content-Security-Policy is already stricter than the one that commit adds, hash-based with `base-uri 'none'` and `frame-ancestors 'none'`, but Archant sends no `Permissions-Policy`.

## What changes

- A password change in « Sécurité », a reset through an email link and `pnpm api reset-password` disconnect every assistant of the user: consents, access tokens and refresh tokens are deleted in the transaction that writes the password.
- After each token request, the server deletes every assistant token whose consent is gone, so a refresh racing a password change cannot store a token that outlives it.
- Every response carries `Permissions-Policy: camera=(), microphone=(), geolocation=(), usb=(), payment=(), fullscreen=()`, Sure's list. Passkeys stay allowed.

## Capabilities

### New capabilities

### Modified capabilities

- `identity`
- `self-hosting`

## Impact

`packages/api/src/services/assistant-revocation.ts` (new), `services/auth.ts`, `services/email-password-reset.ts`, `services/password.ts`, `lib/content-security-policy.ts`, `app.ts`; `docs/security-model.md`, `docs/architecture.md` (AD-19), `docs/sure-parity.md`. No migration and no interface change: the assistant the owner reconnects asks for consent again.
