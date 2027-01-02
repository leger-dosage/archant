## 1. Shared pieces

- [x] 1.1 Move the conversion between Sure's sign and the ledger's from `mcp/transactions.ts` to a shared module; the assistant specs pass unchanged.
- [x] 1.2 Escape `:` in an external key's source, with a spec for the collision and one for a key already stored. Read the pair back for a page of transactions.
- [x] 1.3 Add the option that includes deactivated accounts to the transaction and valuation queries; the interface's and the assistants' specs pass unchanged.

## 2. Transactions

- [x] 2.1 Write the route spec, then `GET /transactions` and `GET /transactions/:id` with Sure's object and every filter. Bound the queries of a 100-row page.
- [x] 2.2 Write the specs, then `POST /transactions`: signs, `nature`, references, currency, precision, repeated and simultaneous `external_id`.
- [x] 2.3 Write the specs, then `PATCH` and `PUT /transactions/:id`: partial updates, tags, annotators, splits and transfers.
- [x] 2.4 Write the specs, then `DELETE /transactions/:id`.

## 3. Valuations

- [x] 3.1 Write the route spec, then `GET /valuations` and `GET /valuations/:id`.
- [x] 3.2 Write the specs, then `POST /valuations` with `upsert`, and `PATCH` and `PUT /valuations/:id`.

## 4. Documentation and delivery

- [x] 4.1 Add an end-to-end test that plays the issue's journey: create a key, record a transaction twice and a balance, and see one line and the balance in the interface.
- [x] 4.2 Extend `docs/api/openapi.json`, add the connector example to `docs/deployment.md` and run it against a local server, and update `docs/sure-parity.md`.
- [x] 4.3 Run the verification gate of `AGENTS.md`, the self-review, then sync the specs and archive this change in its pull request.
