## Approach

Hook into Better Auth where each path writes the password, inside its own transaction, through its adapter (`getCurrentAdapter`), so a refused change keeps every grant:

- `/change-password`: a `databaseHooks.account.update.before` hook in `createAuth`, for an update that sets `password` under a signed-in session.
- `/reset-password`: `beforeResetTokenConsumption` in `services/email-password-reset.ts`, which already expires sibling links and trusted devices in the reset's transaction and knows the user.
- `pnpm api reset-password`: `resetPassword` in `services/password.ts`, beside the session deletion.

The three call `revokeAssistantGrants`, which deletes the user's `oauthConsent`, `oauthAccessToken` and `oauthRefreshToken` rows. Deleting the consent is what stops an access token already issued: it is a JWT nothing recalls, and `/api/mcp` refuses one whose consent is gone, as a disconnection does. Sure's revocation also removes the application from the user's authorised list, so both make the assistant ask for consent again.

## The race Sure closes with a lock

Better Auth's refresh grant marks the presented token revoked, then stores the next one, in two writes outside any transaction; its code grant reads no consent. A grant that checked its credential just before a password change can store its token after the change deleted the others. Sure (`211e429c7`) takes the user row lock on `/oauth/token`. SQLite has no row lock, and wrapping Better Auth's endpoint in a transaction would mean reaching into its internals.

Instead, `assistantTokenSweep`, a Better Auth plugin with an `after` hook on `/oauth2/token`, deletes every token whose `(client, user)` has no consent. SQLite serialises writes: a token stored before the change commits is deleted by the change, and one stored after it is followed by the sweep of its own request, which finds the consent gone. No legitimate token lacks a consent: Better Auth writes the consent before issuing the code, and every disconnection deletes both. The racing request still answers 200, with tokens that no longer work; Sure answers `invalid_grant`. The client meets a 401 at its next call and signs in again, which is the same outcome.

## Permissions-Policy

`PERMISSIONS_POLICY` in `lib/content-security-policy.ts`, passed to both `secureHeaders` calls in `app.ts`, attachments included. Hono's `secureHeaders` writes it. Sure's list is kept as is: nothing in Archant uses these features. `publickey-credentials-get` is not restricted, since passkeys need it.

## Left out

Sure's other halves of the same commits do not apply: Archant has no mobile API, no API keys and no `/api/v1/auth/refresh`. A sign-in that checked the old password just before the change, Sure's password fingerprint, would create a browser session after the change: Better Auth owns sessions (AD-13), and that window is not part of this lot.
