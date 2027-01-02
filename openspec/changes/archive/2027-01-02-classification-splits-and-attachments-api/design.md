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

Without an icon, Sure picks one from the name. Its keyword table, 46 patterns, moves to `domain/category-icon.ts` in the same order, which decides: « credit card » reads as « car ». The fallback is `tag`, the interface's default, since it does not draw Sure's `shapes`. The keywords are English, as in Sure. An unknown icon is refused.

### Merchants from a file

The file is read as the interface's import of merchants reads it, by `csv-import-format.ts`, with commas alone. Sure's header names are accepted in any case. A name already known or too long is counted as skipped, a colour that cannot be read gives way to one of the ten, and the others are created; as in Sure, the answer does not say which. All creations share one write transaction.

### Split lines carry what Sure's carry

`SplitLine` gains an optional merchant, tags, notes and exclusion. Absent, each keeps today's result, so the interface and the rules are unchanged: the parent's merchant, no tag, no note, not excluded. References are checked in the ledger's transaction before any write. A set value is locked, as the category is.

Amounts use the parent's sign in `/api/v1`, positive for money out, and must sum to it exactly. `amount_decimal` gives the exact figure to split.

### Attachments

All files of a request are attached or none. Sure compares SHA-256 digests. Archant has no digest column, and one is not worth a migration for ten files: only attachments of the same size are read and compared byte by byte, inside the write transaction. A repeated file answers the attachment already there.

Deletion needs the right to edit the account, as in Sure, where the interface lets an annotator delete. The route checks `edit` before calling the service.

### Larger bodies on two paths

`/api/v1` checks the key, then reads the body, then queues the request (`harden-public-api`). The scope is checked with the key, so a read-only one uploads nothing. `readBody` takes the larger limit for `multipart/form-data` on the two upload paths alone: 25 MB for attachments, and the CSV reader's 10 MB for merchants. Bodies are read before the queue, so several uploads can be in memory at once; only a working key, and so an administrator's script, can send them.

## Risks / Trade-offs

- **The split change touches the ledger.** The interface's, the rules' and the assistants' split specs must pass unchanged.
- **Uploads are held in memory.** Several at once can reach a small machine's limit; the guide says to send them one after the other.
