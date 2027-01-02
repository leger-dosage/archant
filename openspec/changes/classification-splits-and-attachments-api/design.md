## Context

See `proposal.md`. Sure was read at `29289e0b7`: `categories_controller.rb`, `merchants_controller.rb`, `tags_controller.rb`, `splits_controller.rb`, `transaction_attachments_controller.rb`, `entry/split_parts.rb` and `transaction/attachment_upload.rb`. Archant's services already hold the same rules for the interface: `createCategory`, `createMerchant`, `createTag`, `splitTransaction`, `editSplit`, `unsplitTransaction` and `addAttachment`.

## Goals / Non-Goals

**Goals:** Sure's contract for these resources, through the services the interface calls.

**Non-Goals:** editing or deleting a category or a merchant, which Sure's API does not offer; downloading an attachment, for the same reason; transfers, budgets and rules, in the third batch.

## Decisions

### Each resource keeps Sure's own shape

Sure is not uniform. Categories are paginated under `categories`; merchants and tags are bare arrays. Merchants and tags answer `{ "error": "Tag not found" }` without a `message`, where the others answer both. The routes follow each controller, so `PublicErrorBody` makes `message` optional. A client reads what it reads from Sure.

### Order of names

Sure orders by name in the database. Archant sorts with `Intl.Collator`, as its own lists do, so « Épargne » sits under E. Categories are sorted before the page is cut; a household keeps a few dozen.

### A category's icon

Without an icon, Sure picks one from the name. Its keyword table, 45 patterns, moves to `domain/category-icon.ts` in the same order, `shapes` being the fallback: the order decides between « car » and « card ». The keywords are English, as in Sure. An unknown icon is refused.

### Merchants from a file

The CSV is read with the existing CSV reader of `connectors/csv/`. Sure's header names are accepted in any case. A name already known is reported as skipped, and a row that fails validation is reported with its errors while the others are created. All creations share one write transaction.

### Split lines carry what Sure's carry

`SplitLine` gains an optional merchant, tags, notes and exclusion. Absent, each keeps today's result, so the interface and the rules are unchanged: the parent's merchant, no tag, no note, not excluded. References are checked in the ledger's transaction before any write. A set value is locked, as the category is.

Amounts use the parent's sign in `/api/v1`, positive for money out, and must sum to it exactly. `amount_decimal` gives the exact figure to split.

### Attachments

All files of a request are attached or none. Sure compares SHA-256 digests. Archant has no digest column, and one is not worth a migration for ten files: only attachments of the same size are read and hashed, inside the write transaction. A repeated file answers the attachment already there.

Deletion needs the right to edit the account, as in Sure, where the interface lets an annotator delete. The route checks `edit` before calling the service.

### The key before the body

`/api/v1` reads each body before taking its turn in the queue, so a slow client holds up no other. At 64 KB that was harmless without a key. Uploads raise the limit to 25 MB, which an anonymous caller must not be able to fill memory with. A first check, reading only, refuses an unknown key before any body is read; the full check stays in the queue, where it writes the last use. The larger limit applies to the two upload paths alone.

## Risks / Trade-offs

- **The split change touches the ledger.** The interface's, the rules' and the assistants' split specs must pass unchanged.
- **A key is looked up twice.** The lookup reads one indexed row.
