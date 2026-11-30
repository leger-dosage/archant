# Pending transfers follow confirmation

## Why

The matcher proposes a transfer `pending` and the owner confirms or rejects it, but Archant counted a proposal exactly as a confirmed transfer: an unreviewed guess already left budgets, reports, the dashboard and the assistant's statements before anyone looked at it. Sure stopped doing so in `d55eac220` (#3762): a proposal changes neither the kind nor the category of its two lines until it is confirmed. The owner decided to align with Sure.

Two more Sure changes touch the same proposals. `2c700c0f9` (#3722) proposes a pair only when one member can write both accounts, so someone can always confirm or reject it; Archant pairs household-wide since Story 36.4 gave each account its own members. `bc0718059` (#4966) refuses to unsplit, re-split or delete a split while one of its lines is a side of a confirmed transfer, where Archant deletes that transfer and leaves the other side behind.

## What changes

- A `pending` transfer counts nowhere as a transfer: its two lines count, filter, categorise, recur and export as the standard transactions they were. Only the list reads it, to offer « Confirmer la correspondance » and « Rejeter la correspondance », and the sheet, to show the proposed account and offer « Rejeter » and « Dissocier ».
- Confirming a transfer is when its sides stop being one-time and a contribution's outflow without a category takes « Contributions aux investissements ». Rejecting or dissociating a proposal leaves its lines as they are.
- A pair a rule's expected account settles is written `confirmed`, as Sure's « set as transfer » rule confirms the transfer it makes.
- The matcher proposes a pair only when one member who is not a guest can edit both accounts, a pair a rule's expected account settles included, where Sure's rule skips the check; the picker lists only counterparts the member can edit.
- Unsplitting, editing the lines of or deleting a split whose line is a side of a confirmed transfer is refused with `SPLIT_PART_TRANSFERRED`; a bulk deletion skips such a split and says how many it skipped.
- The assistant's instructions and `get_transactions`' `is_transfer` say a proposal is no transfer until confirmed.
- The sample household's transfers are `confirmed`, as Sure's demo since `50343bcb6`.

## Capabilities

### New capabilities

### Modified capabilities

- `transfers`

## Impact

AD-11 in `docs/architecture.md` is reversed on « a pending transfer counts exactly as a confirmed one ». An upgrade changes totals only for proposals: every transfer still `pending` counts as two standard lines until confirmed. Migration 0065 gave every transfer then existing `pending`, hand-paired ones included, and Archant cannot tell those apart from automatic ones, so migration 0118 confirms every transfer created before 0065 was written, as the app confirms one: historical totals stay as they were.
