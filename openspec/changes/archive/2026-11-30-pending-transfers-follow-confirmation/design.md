## Approach

One predicate decides what a transfer counts as: `countedTransfer` in `packages/data/transfer-kinds.ts`, Sure's `Transaction#transfer?` since `d55eac220`, returns a transfer only when it is `confirmed`. The domain functions that classify a row (`direction`, `countsInCashFlow`, the interface's `showsCategory`) take the transfer with its status and call it, so the compiler names every caller. The SQL twins in `services/ledger/filter.ts`, `queries.ts` and the export read `status is 'confirmed'` on the same joins, which keeps the query plans the volume project asserts.

Structure still reads every transfer: a line in a proposal is no candidate for another, a rule sets no expected account on it, a split refuses it, a recurring transfer series takes its outflow as Sure's `transfer_matching_transactions` does, and deleting either side deletes the proposal.

Confirmation moves the side effects the matcher had: clearing `one_time` on both sides and the contribution category, its origin the confirmer's. Undoing a transfer clears `one_time` only for a confirmed one, as Sure's `Transfer#destroy!` resets kinds only when the transfer is not pending.

The common writer of `2c700c0f9` is filtered in memory after the candidate query, from the accounts' owners and their `full_control` shares, so the matcher's query and its plan stay as they are. Archant needs the member on both sides, since confirming and rejecting require `edit` on both; an account without an owner exists only before the first member, and a pair of two such accounts is proposed.

The split guard of `bc0718059` reads confirmed transfers on the parent's lines inside the immediate transaction that would change them. SQLite's single writer replaces Sure's row locks.

## Decisions

- A pending row keeps the counterpart caption in the list, where Sure moves it into the proposal pill's tooltip: Archant has no such tooltip, and the caption is the only place the proposed account shows.
- A row in a proposal stays unsplittable, as before: Sure's `splittable?` now lets one through and leaves its pending transfer on an excluded parent.
- Goal deposits keep reading a new line's transfer, whatever its status: a deposit is money arriving, not a classification.
- The inflow of a proposed loan payment or contribution keeps showing its outflow's category, read-only, as Sure's `category_set_on_transfer_outflow?`, which reads the transfer and never its status: `categorySetOnOutflow` stays status-blind. Bulk edit follows Sure's `category_editable?`: a confirmed side that carries no category, or that inflow, takes none.
- A proposal's sides show merchant and tags in the sheet, as Sure's drawer does for any row whose kind is no transfer kind.
- Sure's `6f25c2669` (cross-currency auto-match across categories) does not apply: Archant matches within one currency only. Sure's `25b5f4849` (reset the kept leg's kind when a leg is deleted) does not apply either: the kind lives on the transfer row, which goes with the leg.
- Migration 0118 confirms every transfer created before 0065, where Sure's own data migration touches unreviewed auto-match suggestions alone: Sure creates a hand match confirmed (`TransferMatchesController`), while Archant's 0065 gave every existing transfer `pending` and kept nothing that tells a hand pair from a suggestion. The owner chose to keep historical totals. The cutoff is 0065's `when` in the journal, 1791531101685, because drizzle records that value as the migration's `created_at` in `__drizzle_migrations`, never the moment it was applied, and a transfer's `created_at` is in the same epoch milliseconds. A transfer the previous version created between that moment and the upgrade stays pending, to be reviewed as a proposal; no transfer created by a version that knows statuses is confirmed by mistake. The migration applies `confirmSides` in SQL: it clears `one_time` on both sides and puts an uncategorised contribution's outflow in « Contributions aux investissements », origin `rule` as 0093, creating the category in the household's language when missing. A fresh database has no transfer, and the new category is created only when an old contribution needs it.
