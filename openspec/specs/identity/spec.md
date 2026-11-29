# identity

## Purpose

Initial setup, sign-in, passwords and two-factor authentication.

## Requirements

### Requirement: Administrator setup

Archant SHALL create its first administrator through one-time setup protected by a setup token.

#### Scenario: Starting with no users

- **WHEN** a visitor submits the correct setup token and valid administrator details
- **THEN** the first administrator is created and setup closes.

### Requirement: Password and session management

Archant SHALL support sign-in, sign-out, password change and administrator password reset from the server terminal. Every password change SHALL disconnect each assistant of the user, as Sure's `User#revoke_oauth_access` does.

#### Scenario: Changing a password

- **WHEN** a signed-in member changes their password using their current password
- **THEN** existing sessions are revoked and the member signs in again with the new password.

#### Scenario: A password change disconnects every assistant

- **GIVEN** an assistant connected by the member
- **WHEN** the member changes their password in « Sécurité », through an email link, or the administrator resets it with `pnpm api reset-password`
- **THEN** the assistant's consent, access tokens and refresh tokens are deleted in the transaction that writes the password, `/api/mcp` refuses its access token, its refresh token is refused, and reconnecting it asks for consent again. A change refused for a wrong current password keeps it connected.

#### Scenario: A token issued during the change does not survive it

- **GIVEN** a token request that checked its credential just before a password change
- **WHEN** it stores its new token after the change deleted the others
- **THEN** the server deletes that token once the request ends, as it deletes every token whose consent is gone, as Sure's `Oauth::TokensController` keeps such a token from outliving the change.

### Requirement: Two-factor sign-in

When a member with two-factor authentication enabled signs in with a password, Archant SHALL require a second factor. If full passkey sign-in is enabled, a passkey with user verification SHALL satisfy the sign-in on its own. Archant SHALL prevent reuse of a time-based code.

#### Scenario: Reusing a time-based code

- **WHEN** a successful sign-in already consumed the code
- **THEN** another sign-in cannot use that same code.

### Requirement: Two-factor backup codes as Sure's

Archant SHALL issue eight single-use backup codes on new two-factor enrolments, keep unused codes from existing enrolments valid, and require the current password to disable two-factor authentication.

#### Scenario: Generate eight backup codes

- **GIVEN** two-factor being turned on
- **WHEN** the codes are generated
- **THEN** Better Auth's `twoFactor` plugin issues eight 16-character hexadecimal codes, matching Sure's [`generate_backup_codes`](https://github.com/we-promise/sure/blob/655f65f8cbbe57c3dd9107e3ae07fa9b359e500f/app/models/user.rb#L1112-L1114). Each code is accepted once.

#### Scenario: Replace codes by re-enabling two-factor authentication

- **GIVEN** « Sécurité »
- **WHEN** two-factor is on
- **THEN** regeneration is unavailable in the interface and at the authentication endpoint. Disabling and re-enrolling invalidates the previous codes and issues a new set.

#### Scenario: Require a password to disable two-factor authentication

- **GIVEN** turning two-factor off
- **WHEN** a member does it
- **THEN** the current password is required, as in Sure's `mfa_controller.rb#disable`. An invalid password leaves the existing enrolment intact.

#### Scenario: Use a backup code issued before the upgrade

- **GIVEN** an unused code from an enrolment made before this change
- **WHEN** the member completes sign-in with that code after upgrading
- **THEN** sign-in succeeds and the code is consumed once.

### Requirement: Reset a forgotten password by e-mail

Archant SHALL let a member request a one-time password-reset link by email when mail delivery is configured.

#### Scenario: Configure email delivery

- **GIVEN** `.env.example`
- **WHEN** this story ships
- **THEN** it lists Sure's `SMTP_ADDRESS`, `SMTP_PORT` (465), `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_TLS_ENABLED`, `SMTP_TLS_SKIP_VERIFY` and `EMAIL_SENDER`, validated by `validateEnv`, with a comment saying that without `SMTP_ADDRESS` no mail leaves and `pnpm api reset-password` stays the way back; `SMTP_PASSWORD` is never logged.

#### Scenario: Request a reset without exposing membership

- **GIVEN** the sign-in page with mail delivery configured
- **WHEN** a member follows « Mot de passe oublié ? » and submits an address
- **THEN** the page answers « Veuillez vérifier votre boîte mail pour un lien de réinitialisation de votre mot de passe. » whether the address exists or not, as `password_resets_controller.rb#create`, and a user with a local password receives a link through Better Auth's `sendResetPassword`. Hide the reset entry point when mail is unavailable. Apply the local sign-in policy when OpenID Connect is enabled.

#### Scenario: Use the link once

- **GIVEN** the link
- **WHEN** it is opened within 15 minutes and a new password is set under « Réinitialiser votre mot de passe »
- **THEN** the password changes, existing sessions and previously issued reset links are revoked, and « Votre mot de passe a été réinitialisé. » appears on the sign-in page. An expired or used link shows « Jeton invalide. ». The member still completes two-factor authentication on the next sign-in when it was enabled.

### Requirement: Sign in with a passkey

Archant SHALL allow members with two-factor authentication enabled to register passkeys and use them according to the configured sign-in mode.

#### Scenario: Manage a passkey

- **GIVEN** « Sécurité » with two-factor on
- **WHEN** a member adds a key under « Clés d'accès et clés de sécurité »
- **THEN** the server requires a fresh two-factor code before saving the key, as Sure's `WebauthnCredentialsController` does. Registration consumes the code once on success. The member sees the key's name (« Nom de la clé »), date added and last use. « Supprimer » removes their key after confirmation. Without two-factor authentication the server refuses registration.

#### Scenario: Disable two-factor authentication with a key enrolled

- **WHEN** a member disables two-factor authentication or the administrator uses the terminal reset that disables it
- **THEN** the member's passkeys are revoked and cannot be used after re-enrolment.

#### Scenario: Use a passkey to sign in

- **GIVEN** the sign-in page
- **WHEN** a member chooses « Se connecter avec une clé d'accès »
- **THEN** while `AUTH_PASSKEY_LOGIN_ENABLED` is true, a discoverable passkey with user verification signs them in without password or TOTP. While it is false, the server refuses standalone passkey verification and accepts a passkey only as the second factor for its owner's pending sign-in.

#### Scenario: Label the controls

- **GIVEN** the labels
- **WHEN** Sure's `fr.yml` translates « passkey » as « mot de passe »
- **THEN** Archant writes « clé d'accès », as Sure's `sessions/fr.yml` does: French text a French user expects.

### Requirement: Sign in through OpenID Connect

Archant SHALL support OpenID Connect sign-in, linking and invitation-only account creation under the configured policy.

#### Scenario: Configure the identity provider

- **GIVEN** `.env.example`
- **WHEN** this story ships
- **THEN** it lists Sure's `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`, `AUTH_LOCAL_LOGIN_ENABLED`, `AUTH_LOCAL_ADMIN_OVERRIDE_ENABLED`, `AUTH_JIT_MODE` and `ALLOWED_OIDC_DOMAINS` (`config/auth.yml`), read through Better Auth's generic OAuth plugin; the client secret is never logged.

#### Scenario: Sign in or link an identity

- **GIVEN** the sign-in page with a provider set
- **WHEN** a member chooses « Se connecter avec OpenID Connect »
- **THEN** a known identity signs in by its verified issuer and subject.
- **AND** an existing member can link a new identity from their signed-in security settings by entering their current password and using the same verified email at the provider. Email alone never links a user.
- **AND** an invitee can create a passwordless account only from a pending invitation link for the verified email. The invitation is consumed with the account creation and determines the role. `AUTH_JIT_MODE=link_only` disallows creation, and `ALLOWED_OIDC_DOMAINS` restricts the allowed email domains.

#### Scenario: Apply the local sign-in policy

- **GIVEN** `AUTH_LOCAL_LOGIN_ENABLED=false`
- **WHEN** someone signs in with a password
- **THEN** it is refused, unless `AUTH_LOCAL_ADMIN_OVERRIDE_ENABLED` lets an administrator through, and a user without a password cannot reset one, as `password_resets_controller.rb`.

#### Scenario: Record sign-in events

- **GIVEN** each login, failure, link, unlink and creation
- **WHEN** it happens
- **THEN** it is recorded as Sure's `SsoAuditLog` `EVENT_TYPES`, without a token; AD-13 changes with this story; `docs/sure-parity.md` « OpenID Connect single sign-on » reads Parity.
