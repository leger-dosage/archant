## Context

See `proposal.md`. Sure was read at `29289e0b7`: `transactions_controller.rb`, `valuations_controller.rb`, `transaction/search.rb` and their views. `createTransaction` already takes an external id, a category, a merchant and tags for assistants, stored in `entry_keys` under the `assistant` source. `createSnapshot` already replaces a snapshot on its date and keeps its notes.

## Goals / Non-Goals

**Goals:** Sure's contract for both resources through the services the interface and the assistants use, so validation, permissions, transfer matching, rules and balances stay identical.

**Non-Goals:** splits, attachments, trades, transfers and budgets, which later changes add.

## Decisions

### External ids share the assistants' keys

Sure keeps one `external_id` and `source` pair per entry, whoever wrote it. Archant's assistant keys are the same thing, so the API writes them too, `source` defaulting to `api` as in Sure. No migration is needed. Responses give back the pair, and a bank line's own identifier when it has one.

The stored key joins source and id with `:`. A source containing `:` could then collide with another pair, so the separator is escaped inside the source. Keys already stored keep matching.

### Repeating a creation

An existing key answers before the other fields are validated, as Sure. The ledger already checks the key inside its write transaction, so two simultaneous calls record one line.

### Signs

Sure's sign is positive for money out. With `nature`, only the magnitude counts. `ledgerAmount` in `mcp/transactions.ts` already converts; it moves to a shared module rather than being copied.

### Lists include deactivated accounts

Sure's API keeps every readable account, where its web list and Archant's hide deactivated ones. The queries get an explicit option; the interface and the assistants keep their behaviour.

### Updates

A partial update changes only the fields sent, and `tag_ids: []` clears the tags. Annotators may change category, merchant, tags and notes only; any other field answers 403 for the whole request. Split lines, a split parent's amount, date or nature, and a transfer side's amount or nature are refused as Sure refuses them.

`user_modified` is accepted. Archant locks each field a person or script sets, and a sync never rewrites a line it did not bring, so there is nothing more to protect. The response is `true` once any field is locked.

### Valuations

`POST` replaces a valuation on the same date. `upsert` only decides between 200 and 201, as in Sure. Dates after today are accepted up to a year ahead, as for assistants.

### One request at a time

SQLite has one writer, and libSQL waits for it on the server's only thread. Two writes that overlap in one process therefore block each other for five seconds, and the second fails. A script that sends its lines together would meet it at once, so `/api/v1` serves its requests in turn. The same overlap between the API and the interface or a sync exists today between two people, and is not this change's to fix.

## Risks / Trade-offs

- **A script without `external_id` records duplicates.** The guide's example always sends one, and the OpenAPI description says why.
- **Sure's transaction object is wide.** Fields Archant does not store are `null`, never absent, and the description lists them.
- **Listing 100 transactions must stay cheap.** References are read once per page; a spec bounds the number of queries.
