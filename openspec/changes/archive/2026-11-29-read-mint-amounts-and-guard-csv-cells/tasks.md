## 1. Mint amounts

- [x] 1.1 Add failing tests in `csv-import-tools.spec.ts` for signed debits and credits, `$1,234.56`, `.50`, `-.50` and `,50`.
- [x] 1.2 Read Mint's amount as a magnitude in `amountTermsOf`, with Sure's `with_leading_zero` as `withLeadingZero` in `csv-import-format.ts`.

## 2. CSV formula escaping

- [x] 2.1 Add failing tests in `export.spec.ts` and `csv-import.spec.ts` for injective escaping, plain numbers and quoted cells.
- [x] 2.2 Make `textCell` and `unescapeFormula` injective, quote every cell in `csv`, and update the reports CSV expectations.

## 3. Delivery

- [x] 3.1 Update `docs/sure-parity.md`, run the verification gate, and sync and archive the change.
