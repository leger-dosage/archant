## 1. Securities and prices

- [ ] 1.1 Write the route spec, then `GET /securities` with `ticker`, `exchange_operating_mic`, `kind` and `offline`, and `GET /securities/:id`, limited to securities held or traded in readable accounts.
- [ ] 1.2 Write the route spec, then `GET /security_prices` with its filters and `GET /security_prices/:id`.
- [ ] 1.3 Write the service spec, then record several prices in one transaction with one revaluation from the earliest date. `typePrice` uses it, its spec unchanged.
- [ ] 1.4 Write the route spec, then `POST /security_prices`: 1,000 rows, repeated dates, wrong currency, future dates, a priced security.

## 2. Holdings

- [ ] 2.1 Write the query spec, then the paginated ledger query with its filters, and its plan and time in `history-volume.spec.ts`.
- [ ] 2.2 Write the route spec, then `GET /holdings` and `GET /holdings/:id`, with a cost basis calculated, locked and absent.

## 3. Trades

- [ ] 3.1 Write the route spec, then `GET /trades` and `GET /trades/:id`.
- [ ] 3.2 Write the spec, then find a security by id, ticker, ticker and venue, or manual name, with the provider on, off and failing.
- [ ] 3.3 Write the specs, then `POST /trades` for a buy, a sale, a dividend and interest.
- [ ] 3.4 Write the specs, then `POST /trades` for a deposit and a withdrawal, alone and between two accounts.
- [ ] 3.5 Write the specs, then `PATCH`, `PUT` and `DELETE /trades/:id`, a converted trade included.

## 4. Documentation and delivery

- [ ] 4.1 Extend the end-to-end test of the API: a script buys a security priced by hand, records its price, and the interface shows the position at that value.
- [ ] 4.2 Extend `docs/api/openapi.json`, `docs/deployment.md`, `docs/sure-parity.md` and AD-27.
- [ ] 4.3 Run the verification gate of `AGENTS.md`, the self-review, then sync the specs and archive this change in its pull request.
