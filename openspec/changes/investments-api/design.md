## Context

See `proposal.md`. Sure was read at `29289e0b7`: `trades_controller.rb`, `holdings_controller.rb`, `securities_controller.rb`, `security_prices_controller.rb`, `trade/create_form.rb` and `security/manual_price_import.rb`. Archant records trades through `createTrade`, `updateTrade` and `deleteTrade`. `holdings` and `security_prices` have composite primary keys and no id.

## Goals / Non-Goals

**Goals:** Sure's contract for the four resources, through the services the interface calls.

**Non-Goals:** fees, sweeps and reinvestments as trades; lots; listing transfers, which the third batch adds.

## Decisions

### Ids without a migration

`holdings` rows are deleted and written again at each recompute, so a stored id would change under a client. The id joins the row's key: `<account>_<security>_<date>` for a holding, `<security>_<date>` for a price. It is stable, unique and readable by `show`. Sure's are UUIDs, but a client treats an id as opaque text. An id that does not parse answers 404.

### Trade types

`buy` and `sell` take `qty`, `price` and `fee`; `dividend` and `interest` take `amount`. `deposit` and `withdrawal` are not trades in Sure either: without `transfer_account_id` they record a transaction named as Sure names it, and with one, a transfer between the two accounts, both of which the owner must be able to edit. The answer has the matching shape, Sure's transaction or Sure's transfer. The transfer view is written here and reused by the third batch.

The other four types answer 422 and name those accepted.

### Finding the security

`security_id` names one the owner can see. `ticker`, alone or as `TICKER|MIC`, is looked up among known securities first, then with the price provider when prices are on. Only an exact ticker is taken, on the venue given; several venues without one answer 422 rather than guess. `manual_ticker` names a security priced by hand. Archant gives those a name, or an ISIN when the text is one, so the API reuses the one already carrying it: a daily script must not create a new security each time.

The provider is asked before the write transaction. It holds the API's queue for the length of its own timeout, once per new security.

### Updating a trade

`type` and `nature` set the side; fields left out keep their value. `name` and `investment_activity_label` are derived in Archant, so a value that differs from the derived one is refused. A converted trade keeps its transaction's date and amount, as in the interface.

### Recording prices

Every row is checked before any is written, and each bad row is reported with its index. The batch is one transaction, and holdings are revalued once, from its earliest date. The interface's rule applies: a security a provider prices is refused, unless it is offline. Sure is stricter on offline ones; Archant never overwrites a typed price, so there is nothing to protect.

Prices keep up to six decimals, where Sure keeps four. `price_amount` shows at least four.

### Bounded reads

Ten years of daily holdings for twenty securities is 73,000 rows. The list is paginated in SQL along the primary key when an account is given, and references are read once per page. The volume spec covers it.

## Risks / Trade-offs

- **Trades have no `external_id` in Sure**, so a script that repeats a creation records it twice. The guide says so and shows how to compare with the list first.
- **Composite ids differ from Sure's format.** A client that validates UUIDs on holdings or prices would refuse them; none is known.
