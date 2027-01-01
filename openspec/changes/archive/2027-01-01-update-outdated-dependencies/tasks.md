## 1. Versions

- [x] 1.1 Raise every range to the latest release of its major, with the exceptions in the proposal, and add the two missing carets. `pnpm outdated -r` lists only those exceptions.
- [x] 1.2 Refresh the lockfile with `radix-ui` at 1.9.1. `pnpm install --frozen-lockfile` passes, and `pnpm audit` reports only the advisories that no release within the current majors fixes.
- [x] 1.3 Skip `radix-ui` 1.10.0 and 1.10.1 in `.github/dependabot.yml`, with the reason. Both versions fail the two sheet tests of `packages/app/e2e/bills.spec.ts`; 1.9.1 passes them, only because their locators wait for the sheet to unmount there; the defect dates from 1.6.0.

## 2. Code

- [x] 2.1 Fix `serveInterface` in `packages/api/src/app.ts`, `fieldsOf` in `packages/api/src/routes/bank-connections.spec.ts` and the unused export in `BalanceChart.tsx`. `pnpm lint:code` passes without a disabled rule.
- [x] 2.2 Format `GoalPledgeDialog.tsx`. `pnpm lint:format` passes.
- [x] 2.3 Wait for every widget in the two racing tests of `dashboard-layout.spec.ts`. With the cash flow answer delayed by 400 ms, the test fails on `main` and passes with the wait.

## 3. Documentation and gate

- [x] 3.1 State the installed versions in `docs/tech-stack.md`, checked against `pnpm ls -r`.
- [x] 3.2 Run the whole verification gate of AGENTS.md, `pnpm test:e2e` included.
