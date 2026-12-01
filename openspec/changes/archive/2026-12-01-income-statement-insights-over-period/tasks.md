## 1. Insights over the period

- [x] 1.1 Port Sure's four cases into `packages/api/src/mcp/reports.spec.ts` (the period alone, a zero-expense month, a month only in another currency, an empty year) and replace the whole-history test, and the matching case of `services/reports.spec.ts`; check they fail on the current code.
- [x] 1.2 In `getIncomeStatement` (`packages/api/src/services/reports.ts`), compute `statementStatistics` from `rowsIn(query)`, bound the `cashFlowByDay` read to the period, and update the `StatementBreakdown` comments.
- [x] 1.3 Update the insights' field descriptions in `packages/api/src/mcp/reports.ts`.

## 2. Documentation and verification

- [x] 2.1 Update the « Cash flow » and « Amount input » rows of `docs/sure-parity.md`, citing `31269e676` and `3f8099e9c`, and AD-9 in `docs/architecture.md`.
- [x] 2.2 Run the repository verification gate.
