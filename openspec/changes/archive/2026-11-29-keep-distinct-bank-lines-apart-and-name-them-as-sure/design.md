## Context

Archant keys a bank line by `ext:<entry_reference>` and `fp:<date|amount|keyLabel|occurrence>` (AD-7, AD-18). Before ingest, `withoutRepeats` collapses lines whose content matches, ignoring the reference, as Sure's old `deduplicate_api_transactions`.

## Decisions

- **Sure's grouping rule.** A content group holding a booked line with a reference keys each such line by `[content, reference]` and drops the group's pending and reference-less copies. Other groups keep Archant's rule: the booked copy over the pending one. Sure keeps the first in that case; Archant's preference predates this lot and stays.
- **No identity change for #4970.** Archant never keys on `transaction_id`, so rows sharing one already get distinct `ext:` keys; only the content grouping needed Sure's change.
- **Recovering a line dropped before.** Stored A holds `fp:…#0`. When B, identical, precedes A in the next statement, B's occurrence index is 0 and its fingerprint names A, which A's own reference claims in the same statement. `groupLines` then treats B as unknown, and B goes in without the fingerprint A holds, through the existing `sharing` path. A fingerprint hit on an entry whose reference is absent from the statement still counts as present, so a bank that re-issues a reference keeps a single line, as before.
- **Fingerprints keep `keyLabelOf`.** The new name only reaches `label`; `keyLabelOf` is untouched, so re-read lines keep their keys and present lines are never relabelled (ingest leaves a found entry's label alone).
- **Holder name from the line alone.** Sure reads the account payload's `name` and the line's own side. `BankAccountRef` is documented as carrying nothing that identifies the holder, and Archant keeps no raw account `name` (`bank_accounts.name` is a display choice), so only the own side applies: the debtor of a debit, the creditor of a credit. A bank that leaves that side empty can still have the holder's name taken for a known merchant, as before.
- **No investment activity label.** Sure's #5065 also reads an activity label from the bank code for investment accounts; Archant's imports detect none, so nothing changes there.

## Risks

- A bank that re-issues `entry_reference` for the same movement within one response now shows two lines, as in Sure; each is visible and deletable.
- A rule whose condition equals the bank's type description (« Card purchase ») no longer matches new lines named « payee - Card purchase ».
