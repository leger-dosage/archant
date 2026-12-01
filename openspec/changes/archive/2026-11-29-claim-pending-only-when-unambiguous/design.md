## Context

Sure's `Account::ProviderImportAdapter#find_pending_transaction` took the most recent pending entry of the same amount; since `a748b7927` it takes one only when the live candidates number exactly one. The same commit makes `EnableBankingAccount::Processor#process` run `Entry.reconcile_pending_duplicates` and `Entry.auto_exclude_stale_pending(mark: true)` after each account's transactions, as SimpleFIN already did, and teaches the import adapter to re-activate an entry the cleanup excluded when its booked version arrives under the same id. Sure's `316a0d0e0` settles security placeholders and has nothing to do with pending lines.

Archant's step 3 of AD-4 is `absorbPending` in `domain/pending.ts`, fed by `groupLines` in `services/ledger/ingest.ts`. No cleanup runs after a sync.

## Decisions

- `absorbPending` keeps its window and its `used` set, which stands for Sure's claimed pending no longer being pending, and claims only when one candidate is left; `groupLines` leaves excluded pending entries out of its candidates, as Sure's `where(excluded: false)`. Recognition by key and by fingerprint is unchanged: a key names one entry.
- The cleanup is `cleanUpPending` in `services/ledger/pending.ts`, the ledger being the single writer (AD-2). `runSync` calls it after each successful `ingest`, in its own transaction, so its failure is logged by code and never fails or rolls back the account's sync, as Sure's rescue. A failed `ingest` skips it, as Sure skips it when the batch raised.
- Sure's `source` is the connection here, as `pendingOfConnection` already reads it (AD-17): the reconciliation looks at the account's pending entries carrying a key of the synced connection, and at booked entries carrying a key of the same connection. Sure walks every pending entry of the account and keeps each to bookings of its own `source`; walking only the synced connection's entries gives the same result for them, and leaves another connection's entries to its own sync or to the stale exclusion. The stale exclusion takes every live pending entry of the account, as Sure's `account.entries.stale_pending`; only a bank sync writes pending entries.
- The reconciliation is Sure's: one booked entry of the same amount dated 0 to 8 days after, and no other live pending entry that booked entry could claim, excludes the pending entry; two booked entries do nothing; none tries the fuzzy suggestion, the single booked entry dated 0 to 3 days after whose amount, signs aside, lies from the pending amount to 25 % above it (`4 × |b| ≤ 5 × |p|`) and whose first three label words match, stored as a `medium` suggestion when the entry holds none and none was dismissed.
- Stale is dated before today minus 8 days, today in the household's time zone, as Sure's `date < 8.days.ago.to_date`.
- Both exclusions skip an entry whose `excluded` field a user locked (AD-10). Sure writes it regardless; a user who keeps a pending entry counted would see it excluded again at every sync.
- The mark is a column, `transactions.stale_excluded`, not a key in `extra`: Archant's `extra` holds the provider's details and `mergeExtra` rebuilds it from them. `detailOf` clears it whenever a write carries `excluded`, which covers a user edit, a rule and a transfer, as Sure's `clear_auto_excluded_pending_mark`; `changeOf` counts `excluded` on a marked entry as changed even at the same value, because a user excluding it from a page loaded before the sync made a choice its booking must not undo. `absorb` re-activates a marked, still excluded entry when the line it takes is booked. Sure's `import_locked` exception has no Archant counterpart: a pending entry only ever comes from a sync.

## Risks / Trade-offs

- An ambiguous booked line now creates a new entry beside the pending ones, which look like duplicates until the stale exclusion 8 days later. Sure trades the same way, rather than ever booking the wrong purchase.
- Excluding a stale entry does not move a balance: an excluded entry still counts in its account's balance (AD-9), and a pending one never does.

## Migration Plan

One additive migration: `transactions.stale_excluded`, boolean, default false. Existing pending entries older than 8 days are excluded at their account's next sync.
