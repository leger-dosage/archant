## 1. Implementation

- [x] 1.1 Write failing `statistics.spec.ts` cases taken from Sure's #5018 tests: gaps count as zero, the window starts at the category's first month, the unfinished current month counts only with a line, at most 12 months, a quiet household's months up to the current one; the median unchanged.
- [x] 1.2 Give `categoryStats` the current month and compute each side's average over its window; pass the current month from `statisticsOf`, `getCashFlowStatistics` and `readBudget`.
- [x] 1.3 Cover the budget read in `routes/budgets.spec.ts`: an envelope spent every other month averages its gaps.
- [x] 1.4 Update `packages/app/e2e/budgets.spec.ts`: a category whose one row is older than twelve months reads a zero average beside its median.

## 2. Documentation

- [x] 2.1 Update AD-9 in `docs/architecture.md` and the « Budgets » row of `docs/sure-parity.md`, citing `54e144cd9` and `53d4594b9`.

## 3. Verification

- [x] 3.1 Run the repository verification gate.
