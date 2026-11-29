## MODIFIED Requirements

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
