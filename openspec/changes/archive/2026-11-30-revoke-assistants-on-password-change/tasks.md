## 1. Assistants end with the password

- [x] 1.1 Write `services/assistant-revocation.spec.ts`: a change in « Sécurité », a reset by email link and `resetPassword` each leave no consent nor token, and the old access and refresh tokens are refused; a refused change keeps them; a refresh whose consent is gone leaves no token behind.
- [x] 1.2 Add `revokeAssistantGrants` and `assistantTokenSweep` in `services/assistant-revocation.ts`; call the first from the `account.update.before` hook in `services/auth.ts`, from `beforeResetTokenConsumption` and from `resetPassword`; register the second with the assistant plugins.

## 2. Permissions-Policy

- [x] 2.1 Assert the header on pages, the API and an attachment in `app.spec.ts` and `routes/attachments.spec.ts`.
- [x] 2.2 Add `PERMISSIONS_POLICY` to `lib/content-security-policy.ts` and pass it to both `secureHeaders` calls in `app.ts`.

## 3. Documentation and verification

- [x] 3.1 Update `docs/security-model.md`, AD-19 in `docs/architecture.md` and `docs/sure-parity.md`.
- [x] 3.2 Run the repository verification gate.
