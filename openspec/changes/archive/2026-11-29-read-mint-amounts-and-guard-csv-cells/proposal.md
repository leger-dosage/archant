## Why

Two data fixes Sure made after the commit Archant last compared itself to:

- [Sure #5690](https://github.com/we-promise/sure/pull/5690) (`cd7a0e43c`): a Mint CSV states each row's direction in `Transaction Type`, yet a signed amount came out reversed, a `-8.55` debit as income.
- [Sure #4853](https://github.com/we-promise/sure/pull/4853) (`402ae5b62`): the export's formula escape was not injective, `=x` and `'=x` both written `'=x`, so two names read back as one; and an unquoted cell holding `;` split in a spreadsheet set to that separator.

A third Sure fix of the same batch, `529e8b125` (#4174), dates a new loan's opening anchor on its start date. It is left out: Sure's anchor holds the amount borrowed, Archant's the amount still owed (`docs/sure-parity.md`, Loan), so moving it to the start date would date today's debt at origination.

## What Changes

- A Mint row's amount is read as a magnitude, with a leading zero added to `.50`, and `Transaction Type` alone gives its sign.
- A CSV text cell that already starts with apostrophes before a formula trigger gets one more; the import strips exactly one, so every name reads back as written. A plain signed number and a leading newline follow Sure's `CsvSanitizer`.
- Every cell of the export's CSV files and of the reports CSV is quoted.

## Capabilities

### Modified Capabilities

- `imports`: Mint amounts follow `Transaction Type`; one formula prefix is stripped.
- `financial-data`: the export's CSV cells are escaped injectively and always quoted.

## Impact

`services/csv-import-tools.ts`, `csv-import-sheet.ts`, `csv-import-format.ts` and `export.ts`, whose `csv` the reports CSV shares. No migration, no API shape change.
