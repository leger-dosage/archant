## ADDED Requirements

### Requirement: Trades API

`/api/v1/trades` SHALL list, show, create, update and delete trades on the accounts the key's owner can access, with Sure's fields, filters and refusals. It SHALL accept the types `buy`, `sell`, `dividend`, `interest`, `deposit` and `withdrawal`, and refuse any other by naming these.

#### Scenario: Record a buy

- **WHEN** a script records a buy with a quantity, a price and a fee on an investment account its owner can edit
- **THEN** it answers 201, the cash falls by the total, and the position appears in the holdings.

#### Scenario: Name the security by its ticker

- **WHEN** a script gives `ticker`, with or without its venue
- **THEN** the known security is used, or the provider's exact match, and a ticker that matches none or several answers 422 without recording anything.

#### Scenario: Name a security priced by hand

- **WHEN** a script gives the same `manual_ticker` twice
- **THEN** both trades are in one security.

#### Scenario: Record a dividend

- **WHEN** a script records a dividend for a security the account bought
- **THEN** the cash rises by its amount, while a security never bought there answers 422.

#### Scenario: Deposit from another account

- **WHEN** a script records a deposit with `transfer_account_id`
- **THEN** both accounts move and the answer is the transfer, while an account its owner cannot edit answers 404 and nothing is recorded.

#### Scenario: Deposit alone

- **WHEN** a script records a deposit or a withdrawal without `transfer_account_id`
- **THEN** one transaction is recorded and is the answer.

#### Scenario: Account without trades

- **WHEN** the account is not an investment account or a crypto exchange
- **THEN** it answers 422 and nothing is recorded.

#### Scenario: Update part of a trade

- **WHEN** a script sends only a new price
- **THEN** the quantity, side, fee and date keep their value, and the balances follow.

#### Scenario: Delete a trade

- **WHEN** a script deletes a trade its owner can edit
- **THEN** it answers 200 and the balances and holdings are computed again from its date.

### Requirement: Holdings API

`/api/v1/holdings` SHALL list and show the quantity, price, value and average cost of each security on each day, for the accounts the key's owner can read, filtered by account, security and date, oldest first.

#### Scenario: Read today's positions

- **WHEN** a script filters by account and by today's date
- **THEN** it gets one row per security, with the average cost the interface shows and `cost_basis_source` saying whether it was set by hand.

#### Scenario: Read one holding again

- **WHEN** a script asks for a holding by the id a list gave, after the balances were computed again
- **THEN** it gets the same account, security and day.

### Requirement: Securities API

`/api/v1/securities` SHALL list and show the securities held or traded in the accounts the key's owner can read, filtered by ticker, venue, kind and offline state.

#### Scenario: Security of a hidden account

- **WHEN** a security is traded only in accounts the owner cannot read
- **THEN** it is absent from the list, and its id and its prices answer 404.

### Requirement: Security prices API

`/api/v1/security_prices` SHALL list and show the prices of those securities, and record between 1 and 1,000 closes for one no provider prices, all or none.

#### Scenario: Record closes

- **WHEN** a script sends closes for a security traded in accounts its owner can edit
- **THEN** it answers 201 with the number created and updated, and the holdings are valued with them.

#### Scenario: One row is refused

- **WHEN** a row has a repeated or future date, a price that is not above zero, or another currency than the security's
- **THEN** it answers 422 with each bad row's index, and no price changes.

#### Scenario: Security with a provider

- **WHEN** a provider prices the security and is not failing on it
- **THEN** it answers 422 and nothing changes.
