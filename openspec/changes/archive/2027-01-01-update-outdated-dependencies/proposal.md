Source: GitHub issue #389.

## Why

Forty-odd packages are behind, and `pnpm audit` reports 60 advisories on `main`, two of them critical. Dependabot's grouped pull request #390 cannot merge: it fails `lint:code`, `lint:format` and `test:e2e`.

## What Changes

- Every package moves to its latest release within its current major, `hono`, `nodemailer`, `i18next`, `react-i18next`, `@types/node` and the fonts included, which #390 leaves out. The lockfile's transitive packages are refreshed too, which is what clears most advisories.
- `@better-auth/core` and `@better-auth/passkey` take the caret AGENTS.md requires.
- The code the newer linters refuse is fixed, never silenced.
- `radix-ui` stops at 1.9.1, and Dependabot skips 1.10.0 and 1.10.1. Since 1.10.0, a click made while a dialog closes dismisses the dialog that click opens: a bill clicked again right after Escape opens and closes at once.
- Two tests of `packages/app/e2e/dashboard-layout.spec.ts` wait for every widget before they read the layout. They raced with the widgets that load last, on `main` too.
- `docs/tech-stack.md` states the installed versions.

Left out, each to its own pull request:

- `typescript` 7.1, which `.github/dependabot.yml` keeps apart (#387).
- Every major: `hono` 5, `i18next` 27 with `react-i18next` 18, `msw` 3, `nodemailer` 11, `@fission-ai/openspec` 2, both fonts 6. `@simplewebauthn/*` 14 waits for `@better-auth/passkey`, which still depends on 13. `@types/node` stays on 24, as `.node-version`.
- `@fission-ai/openspec` 1.17: its strict validation refuses four reference specifications, and 2.x replaces the same generated files.
- `oxfmt` 0.85: it reformats 17 files, which would conflict with open pull requests. 0.84 reformats one.
- `ofx-js`, exact because of its patch.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

None. No requirement changes, so the change sets `skip_specs: true`.

## Impact

`package.json`, the three package manifests, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.github/dependabot.yml`, `docs/tech-stack.md`, and small typing or formatting fixes in `packages/api/src/app.ts`, `packages/api/src/routes/bank-connections.spec.ts`, `packages/app/src/components/BalanceChart.tsx`, `packages/app/src/components/GoalPledgeDialog.tsx` and `packages/app/e2e/dashboard-layout.spec.ts`. A self-hoster has nothing to do.
