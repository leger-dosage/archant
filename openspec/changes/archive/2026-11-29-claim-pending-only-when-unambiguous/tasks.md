## 1. Claim only an unambiguous pending entry

- [x] 1.1 Replace the « latest first » tests of `absorbPending` and of the ledger with tests where two live candidates claim nothing, an excluded candidate is never claimed, and a single candidate still is.
- [x] 1.2 Make `absorbPending` claim only a single candidate, and leave excluded pending entries out of `groupLines`'s candidates.

## 2. Clean up pending entries after a sync

- [x] 2.1 Add `transactions.stale_excluded` and its migration.
- [x] 2.2 Test `cleanUpPending`: unambiguous twin excluded, two pending entries against one booking kept, two bookings kept, another connection's booking ignored, fuzzy suggestion stored once, stale entry excluded and marked, locked entries left alone.
- [x] 2.3 Implement `cleanUpPending` and call it from `runSync` after each successful `ingest`; test that a failed ingest skips it and that its failure does not fail the sync.
- [x] 2.4 Test and implement re-activation in `absorb` and the mark cleared by `detailOf`.

## 3. Delivery

- [x] 3.1 Update AD-17 in `docs/architecture.md` and the « Pending lines » row of `docs/sure-parity.md`.
- [x] 3.2 Run the verification gate, self-review, sync the delta and archive the change.
