## Why

Sure changed three Enable Banking behaviours that Archant copied. Two booked lines with the same content but distinct `entry_reference`s are now two operations ([Sure #4566](https://github.com/we-promise/sure/pull/4566), [#4970](https://github.com/we-promise/sure/pull/4970)); Archant still collapses them, so one real payment never reaches the ledger and the balance history drifts by its amount. A line with no counterparty is now named after a descriptive remittance before the bank's transaction-type description ([#5065](https://github.com/we-promise/sure/pull/5065)); Archant names every SEB card purchase « Card purchase ». The account holder's own name no longer counts as a merchant ([#4840](https://github.com/we-promise/sure/pull/4840)).

## What Changes

- `withoutRepeats` keeps booked lines with distinct `entry_reference`s apart; pending and reference-less copies of their content still collapse into them, a repeated reference still counts once.
- Ingest no longer takes a booked line's fingerprint hit for an entry that another line of the same statement claims by its reference, so a line an earlier sync dropped comes back once, whatever its position.
- `labelOf` puts a descriptive remittance, joined to the bank code's description as « payee - description », before that description.
- The account holder, read from the line's own side, is never matched as a known merchant nor taken as the merchant or the descriptive payee.
- The fingerprint still hashes `keyLabelOf`, unchanged, so no stored line is keyed differently.

## Capabilities

### Modified Capabilities

- `bank-sync`: distinct booked references stay apart; bank line names and merchants follow Sure's current order and skip the account holder.

## Impact

`connectors/enable-banking/client.ts` (`contentKey`, `withoutRepeats`), `connectors/enable-banking/labels.ts`, `services/ledger/ingest.ts` (`groupLines` and the key writes). No migration. Labels already stored do not change; new lines from a bank without counterparty get a longer name, so a rule testing the label for equality with the bank's type description stops matching them.
