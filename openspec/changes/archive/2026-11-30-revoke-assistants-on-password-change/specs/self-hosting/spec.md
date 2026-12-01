## ADDED Requirements

### Requirement: Restrictive browser permissions

Archant SHALL refuse every page the device features it never uses, as Sure's `permissions_policy.rb` does.

#### Scenario: A response's Permissions-Policy

- **WHEN** the server answers any request, a page, an API route or an attachment's file
- **THEN** the response carries `Permissions-Policy: camera=(), microphone=(), geolocation=(), usb=(), payment=(), fullscreen=()`, and leaves passkeys allowed.
