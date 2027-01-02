Source: the owner's decision of 2 January 2027 to follow Sure's public API (AD-27), after GitHub issue #353. Second of two changes for its second batch, based on `classification-splits-and-attachments-api`.

## Why

An investment account cannot be fed by a script today: its trades, its positions and the prices of securities no provider covers are out of reach. Sure's API offers them.

## What Changes

- `/api/v1/trades` lists, shows, creates, updates and deletes trades. A creation also takes a deposit or a withdrawal, as in Sure.
- `/api/v1/holdings` lists and shows what each account holds of each security, day by day.
- `/api/v1/securities` lists and shows the securities the key's owner can see.
- `/api/v1/security_prices` lists and shows their prices, and records up to 1,000 closes for a security no provider prices.

## Departures from Sure

- `fee`, `reinvestment`, `sweep_in` and `sweep_out` are refused: Archant's trades are buys, sales, dividends and interest.
- A holding's and a price's `id` is built from what identifies the row. Archant rebuilds these rows and gives them no id of their own.
- `created_at` and `updated_at` are null on holdings and prices, which store no time.
- `lots` is null: Archant computes an average cost, not lots. `carried_forward` is null and its filter refused, since Archant does not record which price fills a gap.
- `security` is null for interest on the account's cash, where Sure names a synthetic one. `ticker` is null for a security priced by hand.
- A trade is in its account's currency (AD-6). A figure finer than Archant stores is refused, never rounded.
- A dividend needs a security the account already bought, as in the interface.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `public-api`: trades, holdings, securities and prices.

## Impact

- `@archant/api`: routes and schemas under `/api/v1`, read queries in `services/ledger/`, a batch form of `typePrice` in `services/prices.ts`.
- Documentation: `docs/api/openapi.json`, `docs/deployment.md`, `docs/sure-parity.md`.
- No migration, no new dependency and no interface change.
