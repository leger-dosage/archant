# Archant — Agent Guide

Self-hosted personal finance for one household. Bank data comes from Enable Banking (PSD2), stays in your own database, and never leaves your infrastructure.

## Quick Setup

```bash
pnpm install --frozen-lockfile
cp .env.example .env   # then set BETTER_AUTH_SECRET: the API refuses to start without it
pnpm api start:dev     # Hono server on http://localhost:8787, migrates local.db first
pnpm app start:dev     # Vite dev server on http://localhost:5173, proxies /api
```

`pnpm data migrate:local` migrates without starting the API; `pnpm data generate` writes a migration after a schema change. `pnpm api reset-password <email>` resets the administrator's password.

## Verification Gate

GitHub Actions runs the same checks on every pull request, but run them locally first — a red pipeline on a public repo is a bad first impression for contributors.

```bash
pnpm install --frozen-lockfile
pnpm format
pnpm lint:code
pnpm lint:format
pnpm lint:spec
pnpm typecheck
pnpm test
pnpm test:e2e
```

Do not modify tracked files after this sequence. Never add `--if-present` to the root scripts: a package without a script is a packaging mistake that must fail loudly, not be skipped silently.

## How to write in this file

This file describes the **current** state of the conventions, never a historical narrative. A durable convention change edits the convention in place. Architectural narrative belongs in an ADR under `docs/adr/`. The architecture spine, `docs/architecture.md`, holds the « AD-n » decisions that comments and `.oxlintrc.json` cite; a decision is edited there, and `packages/api/src/architecture-references.spec.ts` fails when a cited « AD-n » has no heading in it. Change-specific decisions belong in the OpenSpec change or its commit messages.

## Project

Archant re-implements, one at a time, the features of [Sure](https://github.com/we-promise/sure) that matter for a single household, on a stack that fits a generous free tier. Features are cherry-picked deliberately: each one has an OpenSpec proposal before implementation.

Non-goals: multi-tenancy beyond one household, a managed SaaS offering, server-side rendering, search engine optimisation.

## Monorepo structure

Three packages, and no fourth: a new feature finds its place in one of them, so that two features never invent two structures. A dependency arrives with the feature that uses it.

| Package         | Role                                                       | Runtime |
| --------------- | ---------------------------------------------------------- | ------- |
| `@archant/app`  | Vite + React SPA (interface)                               | Browser |
| `@archant/api`  | Hono server (REST + scheduled sync)                        | Node    |
| `@archant/data` | Drizzle schema and derived types, shared by the two others | —       |

`@archant/api` has a single entrypoint, `packages/api/src/index.ts`. Running somewhere else is a configuration and documentation concern; no route, service or module ever branches on the platform.

## Key conventions

- **File names are kebab-case** (`lib/exchange-rate.ts`, `routes/transactions.ts`). React components are PascalCase (`TransactionRow.tsx`), hooks are camelCase (`useAccounts.ts`).
- **URLs are English** (`/settings/banks`, never `/reglages/banques`), as in Sure. Only visible text is translated; a URL must read the same in every locale, and a self-hoster registers some of them with a provider.
- **No barrel files.** Direct imports only. The single `index.ts` allowed is a runtime entrypoint.
- **Nothing unused.** `pnpm lint:code` runs knip after oxlint: a file, an export or a dependency nothing imports fails it, except the exports of the modules a package publishes in its `exports`, every `@archant/data` module among them. Delete it; `knip.json` ignores only shadcn's `components/ui/**` and names the Playwright entries.
- **Tests are co-located** and named `*.spec.ts(x)`: `exchange-rate.ts` sits next to `exchange-rate.spec.ts`.
- **Why-comments.** Comment the reason, never the mechanism. A non-obvious configuration line carries the incident that produced it. This is the strongest stylistic signature of these repositories.
- **Comments and documentation are in English**, including commit messages.
- **Money is never a float.** Amounts are integer minor units plus an ISO 4217 currency code. A bare `number` in a function signature that means money is a bug.

## Environment variables

Validated with `@t3-oss/env-core` and Zod, never read through a bare `process.env`. The server exports a `validateEnv(runtimeEnv)` function rather than a module-level object, because some runtimes have no ambient `process.env` and hand their bindings over per request.

`.env.example` is the contract: every variable is listed there, with a comment saying what degrades when it is absent.

## Interface languages

Keep visible text in [the locale files](packages/app/src/locales/), with `fr.json` as the reference for keys and interpolation placeholders. To add a language:

1. Add its complete locale file, register it in [i18n.ts](packages/app/src/lib/i18n.ts) and add its name under `preferences.locales` in every locale file. Extend [locales.spec.ts](packages/app/src/locales/locales.spec.ts) to check its keys, placeholders and non-empty strings.
2. Add the language to `LOCALES` and its regional formatting tag to `INTL_LOCALES` in [locales.ts](packages/data/locales.ts). Run `pnpm data generate` to generate the migration for `users_locale_check`. The same list also enables the household data language, so translate generated data such as default categories, sample records and import labels.
3. Extend [language.spec.ts](packages/app/e2e/language.spec.ts) with a browser context for the new language. Assert the rendered labels as literal text for sign-in, account creation, import confirmation and the dashboard. Keep the shared administrator preference on browser language and run `pnpm test:e2e`.

## Database

SQLite everywhere, through Drizzle. Local development and self-hosting use a file; a hosted deployment uses Turso. The dialect never changes, so a single schema and a single set of migrations cover both.

Columns are snake_case, mapped to camelCase in TypeScript (`transactedAt: integer("transacted_at")`). Derived types come from `InferSelectModel` / `InferInsertModel` in `packages/data/types.ts`. Never write raw SQL in application code.

## API contract

Success is `{ "data": ... }`, failure is `{ "error": { "code": "...", "message": "..." } }`. A validation failure adds `fields`, one `{ path, code }` per invalid field; a code whose translation names a value, such as a refused QIF type, adds `params`, never an amount, a label or an account number. Codes are a closed union in SCREAMING_SNAKE_CASE, declared in `packages/api/src/lib/errors.ts` as an `AppError` class. A single `app.onError` maps `AppError` to its JSON and anything else to a generic `INTERNAL_ERROR` 500, so an unexpected throw never leaks a stack trace or a provider payload.

`/api/v1` is the exception: Sure's public API, with Sure's fields, pagination and `{ error, message }`, for scripts that send a key in `X-Api-Key` (AD-27). Its Zod schemas live in `packages/api/src/schemas/v1/` and produce `docs/api/openapi.json`; after changing one, run `pnpm --filter @archant/api exec vitest run --project unit -u src/routes/v1/openapi.spec.ts` and commit the file.

Error messages returned by the API are in English. The interface translates them from the code.

`guestReadOnly` in `packages/api/src/routes/middleware/roles.ts` allows only `GET` and `HEAD` from a guest on session-protected routes. A write uses a mutating method. Reserve administration to `requireRole("admin")`, or use `assertRole` when a validated field determines the permission (AD-21). In the interface, `useCanWrite()` controls ledger writes and `useIsAdmin()` controls administration, including reads reserved for administrators. The server enforces both permissions. Ordinary financial routes also apply account ownership and grants through `services/account-access.ts`. The signed-in actor has the same scope through an assistant. Household administration and background maintenance follow AD-21.

## Security

This application holds bank transactions. The bar is higher than the usual side project.

- Every input crossing a boundary is parsed by a Zod schema, including provider responses. A provider is not trusted just because it is a bank.
- Provider tokens and refresh tokens are encrypted at rest, never logged, never returned by an endpoint.
- Sessions are managed by Better Auth. Do not hand-roll session handling, and do not weaken its defaults.
- No secret is ever committed. `.env` is ignored; `.env.example` holds names and comments only.
- Logs and error reports must never contain an amount tied to an identity, an IBAN, or an access token.
- Dependencies stay few and popular. A new dependency needs a reason in the pull request description.
- Every dependency range is a caret. The one exception is `ofx-js`, exact because `patchedDependencies` in `pnpm-workspace.yaml` names its version; Dependabot ignores it, and a bump rewrites the patch by hand.
- Workflow actions, `docker://` actions, the `Dockerfile`'s `FROM` and `# syntax=` images and pnpm are pinned by content, never by a movable tag: each `uses:` is `owner/repo@<commit SHA> # vX.Y.Z`, a `docker://` action takes `@sha256:` after its tag, each `FROM` and the `# syntax=` line name a digest, and `packageManager` carries pnpm's `+sha512.` hash. The `actionlint` job refuses anything else. The images that `docker/setup-qemu-action`, `docker/setup-buildx-action` and the SBOM scanner pull themselves stay tags. Dependabot proposes updates weekly for npm, Actions and Docker, minor and patch npm bumps grouped in one pull request, TypeScript apart.
- The Node major lives in `.node-version`, which CI reads, in `engines.node` and in both `FROM` lines of the `Dockerfile`, kept aligned by hand; Dependabot proposes no Node major. `engine-strict=true` in `.npmrc` makes an older Node fail at install.

A vulnerability is reported privately, as `SECURITY.md` says. Three repository rulesets guard what self-hosters pull. « main: pull request and CI » requires a pull request and every job of `ci.yml`; only an organisation administrator bypasses it, today the owner alone, so planning and tracking commits can reach `main` directly. « main: no rewrite » refuses a force push or a deletion of `main`, and « release tags » refuses moving or deleting a `v*` tag; neither has a bypass. The required checks are the job names of `ci.yml` (`lint:code`, `lint:format`, `typecheck`, `test`, `test:e2e`, `image`, `actionlint`): when a pull request renames or adds a job, « main: pull request and CI » changes as it merges: a renamed job leaves every later pull request waiting for a check that never reports, and an added job is not enforced. Secret scanning with push protection, Dependabot security updates and CodeQL's default setup run on the repository.

## Testing

Vitest for unit and integration tests, Playwright for end-to-end. Coverage is expected to be high but stays pragmatic: the money paths (import, deduplication, balance computation, currency conversion, provider sync) are covered to the branch; wiring and presentational components are not padded with tests that assert nothing.

No test reaches the network. An unmocked request fails the test that sent it, naming the URL.

CI runs `pnpm test` with `TMPDIR=/dev/shm`, so test databases live in memory: on the runner's disk, a test that commits a few dozen times can wait seconds on `fsync` and exceed Vitest's 5 s timeout.

In `@archant/api`, `pnpm test` runs two Vitest projects in turn: `unit`, with coverage, then `volume`, which is `packages/api/src/services/history-volume.spec.ts` alone. It seeds 100,000 transactions over ten years and times NFR10 and asserts the query plans; it runs apart and without coverage because beside the other files and instrumented it times the machine's load, not the code. `pnpm --filter @archant/api exec vitest run --project volume` runs it alone.

End-to-end tests live in `packages/app/e2e/`. They need Chromium once per machine: `pnpm --filter @archant/app exec playwright install chromium`. `pnpm test:e2e` builds the interface, then starts one server on port 8788 that serves it beside the API, as the container does, against a fresh SQLite file the server migrates itself. It runs beside the dev servers without touching `local.db`. That server trusts loopback as a reverse proxy, so the `clientAddress` fixture can give each test its own `x-forwarded-for`, and with it its own sign-in rate-limit bucket. Tests create their own accounts through the API, then drive the interface by role and accessible name.

Seven Playwright projects run in order: `setup`, then `chromium`, then `layout`, then `reset`, then `password`, then `two-factor`, then `ceiling`. `layout` holds `dashboard-layout.spec.ts` and `reports-layout.spec.ts` and runs after every `chromium` test, because the dashboard and reports layouts are the single administrator's and a `chromium` test reading either page would find a section moved, collapsed or hidden; each of its tests puts Sure's default back. `reset` holds the tests of « Réinitialiser le compte » and « Réinitialiser et précharger » and runs after `layout`, because it deletes every account of the shared database; its last test loads the sample household, which the later projects find. `password` holds the password-change test and runs after `reset`, because that change revokes every session of the single user, the saved administrator session included. `two-factor` signs in with the password `password` set: turning two-factor on replaces the session, and its tests share one user's state in order. `ceiling` runs last because it fills the global sign-in ceiling, which then refuses every browser without a device cookie for ten minutes; it turns two-factor on again. None of `password`, `two-factor` and `ceiling` may have `retries`. The TOTP codes they type come from `packages/app/e2e/totp.ts`, a test-only RFC 6238 helper.

Every end-to-end test runs signed in as the administrator that the `setup` Playwright project creates through `/setup`, the only moment the database has no user. Its session is saved to `packages/app/e2e/.auth/admin.json`, which is gitignored. A test that must start signed out sets an empty `storageState`. API specs sign in once per file through `packages/api/src/testing/auth.ts`, never once per test: Better Auth allows three sign-ins per ten seconds. A route's spec sits beside its file in `routes/` and calls `useSignedInApp()` from `packages/api/src/testing/app.ts`; a ledger module's spec sits beside it in `services/ledger/` and calls `useLedgerDatabase()` from `packages/api/src/testing/ledger.ts`. Each gives the file its own database.

## Deployment

The reference target is a container serving the built interface and the API on the same port, against a SQLite file on a volume: `BETTER_AUTH_SECRET=... docker compose up --build --detach --wait`, then http://localhost:8787. `Dockerfile`, `docker-compose.yml` and `.dockerignore` make it the only target with files in the repository. The server applies migrations before it listens and answers `GET /api/health`; it serves the interface only when `WEB_DIST` is set, so `pnpm api start:dev` serves none. Before a pending migration on a local file, the server copies the database with `VACUUM INTO` to `backups/` beside it, keeps the five most recent, and refuses to migrate without the copy. The runtime image holds the production dependencies of `@archant/api` and `@archant/data` only; `.pnpmfile.cjs` drops optional peers that would otherwise pull in vitest, drizzle-kit and TypeScript. The server listens on `HOST`, an IP address defaulting to `127.0.0.1`; the `Dockerfile` sets `HOST=0.0.0.0`, because a published port reaches the container through its network interface, and `docker-compose.yml` never sets it. `docker-compose.yml` publishes the port on `127.0.0.1` only, with a read-only root filesystem, every capability dropped and `no-new-privileges`; only the `/data` volume and a `tmpfs` on `/tmp` accept writes. Every response carries a Content-Security-Policy, built by `contentSecurityPolicy` in `packages/api/src/lib/content-security-policy.ts`: `default-src 'self'`, inline styles allowed because libraries inject them, images from the page's origin, `data:`, `https://enablebanking.com` and the origin of `ENABLE_BANKING_API_URL`, no frame and no form posted elsewhere; an attachment's file is served under `attachmentContentSecurityPolicy`, the same plus `sandbox`, by a second `secureHeaders` the first one leaves out. Its `script-src` admits the theme script of `packages/app/index.html` by hash, never `'unsafe-inline'`, so editing that script means updating `THEME_SCRIPT_HASH` there. The CI job `image` builds it with `APP_VERSION=0.0.0`, starts it with `--pull never` so it only ever runs the pull request's build, probes it, checks the lock-down and the version and checks that it stops on SIGTERM. The CI job `actionlint` checks every workflow, shell scripts included. Variables, reverse proxies, upgrades, backups, the Enable Banking setup and the password reset are in `docs/deployment.md`; the interface links to its `#connecting-a-bank`, `#connecting-an-assistant`, `#using-the-api` and `#exporting-your-data` anchors, so keep those headings. `docs/hosting.md` walks the owner's own setup end to end, a machine at home reachable only through Tailscale, and links to `docs/deployment.md` for every recipe rather than copying it. `docs/troubleshooting.md` gives one section per symptom a self-hoster meets, quoting the exact message, and the rule form links to its « Labels show backslashes or a card prefix » section, so keep that heading; `docs/security-model.md` states what is encrypted, what leaves the server and what is trusted, and changes with the code it describes. Other targets are documented in `docs/deployment.md` and reached through configuration, never through a branch in application code. See `docs/adr/0002-container-reference-target.md`.

Releases come from tags. A `vX.Y.Z` tag runs `.github/workflows/release.yml`: the whole of `ci.yml` as its gate, then a `linux/amd64` and `linux/arm64` image pushed to `ghcr.io/leger-dosage/archant` as `X.Y.Z`, `X.Y` and `latest`, with an SBOM and maximal provenance in its index and a build provenance attestation from `actions/attest-build-provenance`, then a GitHub Release with notes generated from the merged pull requests, grouped by label as `.github/release.yml` says. Planning and tracking pull requests carry the `planning` label, which leaves them out of the notes. A pull request that breaks an upgrade carries `breaking-change`, which lists it under « Before upgrading », and its description says what the self-hoster must do. Releases are immutable, a repository setting, and `docs/deployment.md` « Verifying an image » gives the `gh attestation verify` command. Run by hand, it is a dry run that pushes nothing. The version is the tag: `package.json` stays `0.0.0`, and the image carries the tag without its `v` as `APP_VERSION`, which `GET /api/version` returns to signed-in users for « Réglages » and `GET /api/health` never does. `docker-compose.yml` runs `ghcr.io/leger-dosage/archant:${ARCHANT_VERSION:-latest}` and keeps `build: .`, so `up --build` runs a checkout.

The server syncs every active bank connection each day at « Heure de synchronisation », 02:22 in the household's saved time zone by default, from its own timer, `startSyncSchedule` in `packages/api/src/services/sync-schedule.ts`, started by `index.ts`; « Réglages › Banques » turns it off or moves it, through the `settings` rows `auto_sync_enabled` and `auto_sync_time`, and no environment variable sets either. A wake more than five minutes past the time skips that day's run. The first signed-in request of the day also syncs each active bank connection that no sync has started since midnight, beside the request and after it answers: a host that sleeps misses nothing. « Synchroniser » syncs at once and waits only for a running sync, `409 SYNC_IN_PROGRESS`, never for time since the last one. A protected `POST /api/sync` route stays for any cron, a system cron or a scheduled GitHub Action, and the route does not care which. A bank whose required PSU headers are `Psu-Ip-Address` alone gets the browser's address when it is public, never a private, Tailscale or other special-purpose one, stored on `bank_connections` at a new connection's start and at the callback, on balance and transaction calls; it is never logged nor returned, and the timer clears it once the consent has ended.

## Planning with OpenSpec

Read the relevant contract in [openspec/specs/](openspec/specs/) before changing behaviour. Look for an existing proposal with `pnpm exec openspec list`. Start or update the change in `openspec/changes/<name>/`, and describe changed behaviour in its specification delta. Record architecture decisions in [docs/architecture.md](docs/architecture.md) and update [docs/sure-parity.md](docs/sure-parity.md) when parity changes.

Run OpenSpec commands from skills through `pnpm exec openspec` to use the version in the repository lockfile.

Implement against the scenarios and check off tasks as they pass. Sync the delta and archive the completed change in the implementation pull request, so the updated reference specification ships with the code. [openspec/README.md](openspec/README.md) lists the workflow commands and the history. Update [CONTRIBUTING.md](CONTRIBUTING.md) when a shared convention changes. Agents speak French in chat and write repository documents in English.
