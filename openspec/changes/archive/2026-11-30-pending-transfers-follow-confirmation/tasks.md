## 1. Counting

- [x] 1.1 Add `countedTransfer` and make `direction`, `countsInCashFlow` and the interface's `showsCategory` read a transfer's status; `categorySetOnOutflow` stays status-blind, as Sure's; test a pending side as a standard row.
- [x] 1.2 Make the SQL twins (`filter.ts`, `queries.ts`, the export's `kind`, `get_transactions`' `is_transfer`, the bill picker) read confirmed transfers only; extend the parity tests and the reports, budget and list specs with a pending pair.
- [x] 1.3 Pass the status through rule candidates and recurring candidates; a rule's type condition and detection treat a proposal's lines as standard, a recurring transfer still takes a proposal's outflow.
- [x] 1.4 Bulk edit sets no category on a confirmed uncounted side nor on the inflow of a loan payment or contribution, as Sure's `category_editable?`.

## 2. Confirmation

- [x] 2.1 Move `clearOneTime` and the contribution category from the matcher to `confirmTransfer`; clear `one_time` on undo only for a confirmed transfer, Sure archive import included.
- [x] 2.2 Write a pair settled by a rule's expected account `confirmed`.
- [x] 2.3 Propose a pair only with a common writer; the picker lists editable counterparts only.

## 3. Splits

- [x] 3.1 Refuse unsplit, split edit and parent deletion with `SPLIT_PART_TRANSFERRED` while a line is a side of a confirmed transfer; bulk deletion skips such splits and returns how many; the assistant's delete answers the error.

## 4. Interface and data

- [x] 4.1 The list, the sheet, the row icon and the day totals show a pending side as a standard row with its proposal actions; the bulk bar says how many splits it skipped; the error code is translated.
- [x] 4.2 The sample household's transfers are confirmed.
- [x] 4.3 The assistant's instructions say a proposal counts as its two lines.
- [x] 4.4 Investment contributions and withdrawals link only a confirmed transfer's sides, as Sure's flow classifier.
- [x] 4.5 Migration 0118 confirms every transfer created before 0065, with what confirming gives its sides; test it in `migrate.spec.ts`.

## 5. Documents and verification

- [x] 5.1 Edit AD-11 and the parity rows for transfers.
- [x] 5.2 Run the repository verification commands and capture the list before and after.
