## Why

An independent security review of the public API (#398, #399) found no way to read or change what a key should not reach. It found five minor defects, each reproduced: two bodies that hold the server for seconds, requests read and queued before their key is checked, a balance that an update can move where a creation is refused, and client mistakes logged or answered as failures of the server.

## What Changes

- A request without a working key is refused before its body is read and before it waits its turn. The key is checked again within the turn, so a revocation still applies at once.
- A form of thousands of fields and an amount of thousands of digits no longer hold the server.
- An update cannot move a recorded balance onto the day of the bank's own, as a creation already cannot.
- An unreadable form answers 400, and a client that leaves before the end of its body writes no error line.
- No cache keeps an answer of `/api/v1`.

The queue keeps no maximum length: only requests with a working key enter it now.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `public-api`: when the key is checked, and where a balance can move.

## Impact

`@archant/api`: `routes/v1/api.ts`, `routes/v1/parameters.ts`, `services/api-keys.ts`, `services/public-valuations.ts`, `domain/sure-money.ts`, and the body limit of `app.ts`, which `/api/v1` now applies itself. Documentation: AD-27 and `docs/security-model.md`. No migration, no dependency and no interface change.
