# Deployment

One codebase, several targets. `@archant/api` has a single entrypoint, `packages/api/src/index.ts`. A target is a matter of configuration and of the process that starts that file; application code never branches on the platform. The reasoning is in [adr/0002-container-reference-target.md](adr/0002-container-reference-target.md).

This page is the reference for each recipe. [hosting.md](hosting.md) walks one path end to end with them: a machine at home, reachable only through Tailscale, connected to a real bank.

## Docker — the reference target

One image serves the built interface as static files and answers the API on the same origin. The database is a plain SQLite file on a volume. No cloud account, no second service. This is the only target with files in the repository: `Dockerfile`, `docker-compose.yml` and `.dockerignore`.

Every `vX.Y.Z` tag publishes the image to `ghcr.io/leger-dosage/archant` for `linux/amd64` and `linux/arm64`, tagged `X.Y.Z`, `X.Y` and `latest`, with a [GitHub Release](https://github.com/leger-dosage/archant/releases) listing its changes. `docker-compose.yml` runs that image, so the file alone is enough, without a checkout:

```bash
mkdir archant && cd archant
curl --fail --location --remote-name https://raw.githubusercontent.com/leger-dosage/archant/main/docker-compose.yml
export BETTER_AUTH_SECRET="$(openssl rand -base64 32)"   # keep it: rotating it signs everyone out
docker compose up --detach --wait
```

`up` pulls `latest` the first time only, when no local image has that name, and never again on its own. `docker compose pull` fetches the newest image for the tag, then `docker compose up --detach --wait` restarts on it; the pull also replaces an image a `--build` left under the same name. To stay on a release, set `ARCHANT_VERSION`, for instance to `1.2.3`, or to `1.2` so that `docker compose pull` brings that release's fixes and nothing newer. « Réglages » shows the running version, linked to its release notes.

From a checkout, `--build` builds the image from the source instead, and tags it with the same name. The interface then shows « Version de développement »:

```bash
git clone https://github.com/leger-dosage/archant.git
cd archant
export BETTER_AUTH_SECRET="$(openssl rand -base64 32)"
docker compose up --build --detach --wait
```

Open http://localhost:8787. The first visit leads to `/setup`, which creates the administrator. It asks for a setup token, which only someone with access to the server can read: while the database has no user, the server prints a new one at every start, in the `msg` of a JSON `warn` line. `up --detach --wait` prints no log, so read it from the container's:

```bash
docker compose logs archant | grep 'Setup is open'
```

```text
Setup is open. Open /setup and enter the setup token <token>. A new one is printed at every start.
```

Take the token from the last line: each start replaces the previous token.

Open Archant at the address `ARCHANT_URL` names, `http://localhost:8787` when it is empty. From any other address, setup and sign-in are refused, and the page says to set `ARCHANT_URL` to the address in the browser's address bar, then restart. An invitation link from « Réglages » › « Membres » names that address too, so it must be the one the household's members reach, such as a Tailscale name, rather than `localhost`.

Without it, whoever reached `/setup` first would own the instance; a new domain's certificate is public within minutes. Once the administrator exists, no token is printed and setup refuses every request.

If `--wait` reports the container as unhealthy or exited, `docker compose logs archant` says why: a missing or unreadable variable stops the server at startup and names itself there.

The port is published on `127.0.0.1` only, so nothing else on the network reaches the server around a reverse proxy or Tailscale. To reach it from another device on the home network, such as a phone, publish it on every interface in a `compose.override.yml` next to `docker-compose.yml`, which Compose merges on its own and `git pull` never touches:

```yaml
services:
  archant:
    ports: !override
      - "8787:8787"
```

Without `!override`, Compose appends this entry to the port list instead of replacing it, and the loopback entry stays. Then set `ARCHANT_URL` to the address that device uses, for instance `http://192.168.1.20:8787`, and run `docker compose up --detach --wait` again. The server refuses a sign-in from any address other than `ARCHANT_URL`, so the machine itself then has to use that address too. Anything beyond the home network belongs behind a reverse proxy with HTTPS: on a plain `http://` address that is neither loopback nor private, the server logs a `warn` line at start, because the password and session cookies would cross the internet unencrypted.

At start the server applies pending migrations, then listens; see [Upgrading](#upgrading). `GET /api/health` answers `200 {"data":{"status":"ok"}}` once it can query the database and `503` when it cannot; the image's `HEALTHCHECK` calls it, which is what `--wait` waits for.

Run exactly one container per database file. SQLite takes one writer, and two servers on one volume would each believe they own it.

### Variables

Compose reads them from the shell, or from a `.env` file next to `docker-compose.yml`, for interpolation only. It never passes that file to the container: the development `DATABASE_URL` and `BETTER_AUTH_URL` it holds would break it.

| Variable                         | Required | What it does                                                                                                                                                                                            |
| -------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`             | yes      | Signs session cookies, at least 32 characters. Compose refuses to start without it.                                                                                                                     |
| `ARCHANT_URL`                    | no       | The address the browser uses, passed to the server as `BETTER_AUTH_URL`. Defaults to `http://localhost:8787`. Setup, sign-in and every change from any other are refused.                               |
| `TRUSTED_PROXIES`                | no       | The reverse proxies whose `X-Forwarded-For` is believed. See below.                                                                                                                                     |
| `APP_TIMEZONE`                   | no       | Initial household time zone at setup or on upgrade when no zone is saved. Defaults to `Europe/Paris`. Change the saved zone in « Réglages › Préférences ».                                              |
| `LOG_LEVEL`                      | no       | pino level. Defaults to `info`. Above `warn`, the first start does not print the setup token.                                                                                                           |
| `ENCRYPTION_KEY`                 | no       | Encrypts bank session ids and the Enable Banking key at rest, base64 of 32 bytes. See [Connecting a bank](#connecting-a-bank).                                                                          |
| `ENABLE_BANKING_APPLICATION_ID`  | no       | Enable Banking application id, overriding the one saved in the interface. Set with the next one or not at all.                                                                                          |
| `ENABLE_BANKING_PRIVATE_KEY`     | no       | The application's private key, base64 of the PEM, overriding the one saved in the interface.                                                                                                            |
| `ENABLE_BANKING_CONSENT_DAYS`    | no       | The longest bank consent asked for, in days. Defaults to 180; a value that is not a whole number from 1 to 36500 is ignored. See [Connecting a bank](#connecting-a-bank).                               |
| `SYNC_SECRET`                    | no       | The bearer token of `POST /api/sync`, at least 32 characters. See [Scheduled synchronisation](#scheduled-synchronisation).                                                                              |
| `SURE_IMPORT_MAX_NDJSON_SIZE_MB` | no       | The largest `all.ndjson` « Importer depuis Sure » reads, in megabytes, `10` by default, Sure's variable. A larger file is refused before it is read. See [Importing an archive](#importing-an-archive). |
| `SURE_IMPORT_MAX_ROWS`           | no       | The most lines carrying a `type` that archive may hold, `100000` by default, Sure's variable. See [Importing an archive](#importing-an-archive).                                                        |
| `ARCHANT_VERSION`                | no       | The image tag to run, such as `1.2.3` or `1.2`. Defaults to `latest`. Read by Compose only, never by the server.                                                                                        |

Security prices need no variable. Fetching them is off until the owner turns it on from « Réglages › Placements »; it then reaches Yahoo Finance at `YAHOO_FINANCE_URL`, `https://query1.finance.yahoo.com` by default, which only tests change, on the first visit of the day and from « Mettre à jour les cours ». [What leaves the server](security-model.md#security-prices) says what Yahoo learns.

The image sets the rest: `DATABASE_URL=file:/data/archant.db` on the `archant-data` volume, `WEB_DIST=/app/packages/app/dist`, port 8787, `HOST=0.0.0.0`, and `APP_VERSION`, the exact release it was built from, which « Réglages » shows; a local build leaves it empty. Outside a container the server listens on `127.0.0.1` only; the image makes it listen on every interface of the container, because a published port reaches the container through its network interface, never its loopback. That exposes nothing more: who reaches the server is decided by the published port, `127.0.0.1` only unless you open it. The server runs as the unprivileged `node` user, on a read-only root filesystem where only the `/data` volume and an in-memory `/tmp` accept writes, with every Linux capability dropped and `no-new-privileges` set.

### Behind a reverse proxy

For HTTPS, put a reverse proxy such as Caddy or nginx in front, then set `ARCHANT_URL` to the public address, for instance `https://archant.example.org`.

Also set `TRUSTED_PROXIES`. Without it, the server sees every visitor as the proxy's address, and they all share Better Auth's sign-in limit: three failed attempts by a stranger lock you out for ten seconds. A bank that requires the browser's address on its data calls also receives the proxy's address as `Psu-Ip-Address` instead of yours. A proxy on the host reaches the container through the Docker network's gateway, which this command prints:

```bash
docker network inspect archant_default --format '{{(index .IPAM.Config 0).Gateway}}'
```

The network is named after the directory holding `docker-compose.yml`. Keep the default loopback port, without the home-network override above, so no one can reach the container around the proxy and write that header themselves.

Let the proxy pass a request body of at least 11 MB. A receipt or an invoice attached to a transaction is uploaded one file at a time, each up to 10 MB, a statement import up to 5 MB, and an assistant's call up to 1.5 MB, the file it carries included. A script that attaches several files in one request of [the API](#using-the-api) may send up to 25 MB: raise the limit to 26 MB for it. The server refuses anything larger itself. Caddy sets no limit by default. nginx refuses any body over 1 MB unless told otherwise, and the interface then shows a network error rather than the size message:

```nginx
client_max_body_size 11m;
```

### Stopping

`docker compose stop` ends the server at once. `init: true` gives the container a PID 1 that forwards SIGTERM to Node; SQLite in WAL mode keeps every committed transaction, so nothing waits for open connections. CI checks that the container exits with code 143, killed by SIGTERM, within a one-second timeout.

`docker compose down` keeps the data; `docker compose down --volumes` deletes the volume, and with it the database.

### Passkeys

Open Archant over HTTPS or on `http://localhost` to register a key. In **Settings → Security**,
enable two-factor authentication and enter a fresh code from the authenticator app when adding
the key. Keep the password and backup codes available for recovery.

By default the browser's configured origin, `BETTER_AUTH_URL`, supplies the relying party hostname
and the allowed origin. Set `WEBAUTHN_RP_ID` to an explicit hostname if needed. Set
`WEBAUTHN_ALLOWED_ORIGINS` to a comma-separated list of exact origins if you need to pin the origins
used to verify Web Authentication responses. Include `BETTER_AUTH_URL`'s origin. Archant still
accepts authentication requests only at its configured application origin. Changing the relying
party hostname requires registering the keys again.

Set `AUTH_PASSKEY_LOGIN_ENABLED=false` to require a password before a passkey. Turning off
two-factor authentication or resetting the user's password from the terminal revokes their keys.

### OpenID Connect

Register Archant as a confidential client using the authorization code flow. The provider must
support the SHA-256 proof key (PKCE), sign ID tokens with a public-key algorithm, and return a
verified email in the ID token or UserInfo. The provider enforces any second factor on this path.
Register
`${BETTER_AUTH_URL}/api/auth/callback/openid-connect` as the redirect address. Use the public
browser origin for `BETTER_AUTH_URL`. If you set `OIDC_REDIRECT_URI` explicitly, it must match that
address exactly.

Set `OIDC_ISSUER` to the issuer in the provider's discovery document, and set `OIDC_CLIENT_ID`
and `OIDC_CLIENT_SECRET` to the assigned credentials. Archant fetches discovery at startup.
Issuer and endpoint URLs must use HTTPS, except for local tests on loopback.

An existing member signs in to Archant, enters their current password under **Settings → Security
→ OpenID Connect**, and chooses the identity with the same verified email. Afterwards they can use
**Sign in with OpenID Connect**. To replace an identity or change issuer, first ensure local
password sign-in works, then unlink the old identity and link the new one.

New members open their household invitation and choose **Sign in with OpenID Connect**. Archant
matches the invitation to the verified email, assigns the invited role, and creates the member
without a local password. `AUTH_JIT_MODE=link_only` turns off this creation. In the default
`create_and_link` mode, `ALLOWED_OIDC_DOMAINS` optionally limits creation to a comma-separated
list of exact email domains.

Test the administrator's OpenID Connect sign-in before setting `AUTH_LOCAL_LOGIN_ENABLED=false`.
That setting turns off password sign-in and email recovery. Set
`AUTH_LOCAL_ADMIN_OVERRIDE_ENABLED=true` for emergency administrator password sign-in, with the
same second-factor checks. Email recovery stays off. Password acceptance of invitations follows
the same policy as password sign-in. If the provider becomes unavailable, restore
local sign-in in the server configuration. The terminal password reset remains available for
accounts that already have a local password.

## Upgrading

Pin the release you run with `ARCHANT_VERSION` in the `.env` next to `docker-compose.yml`, so that an upgrade is a decision rather than whatever `latest` points at. Set it there rather than with `export`: a new shell forgets an exported variable, and the next `up` from it would return to `latest`. To upgrade, change the line in `.env` to the new release:

```dotenv
ARCHANT_VERSION=1.3.0
```

Then pull and restart:

```bash
docker compose pull
docker compose up --detach --wait
```

There is no separate migration command. The server applies pending migrations before it listens, and `--wait` returns once `GET /api/health` answers, which proves they ran.

Before it migrates, the server copies the database with `VACUUM INTO` to `/data/backups`, named after the time and the release about to migrate it, such as `archant-20260927T083000Z-1.3.0.db`, and keeps the five most recent. Each copy is the size of the database, so the volume needs room for five more of it. It copies nothing when no migration is pending, and nothing from a Turso database. If the copy fails, for lack of disk space or a permission, the server logs a `fatal` line naming the error code and the directory, exits, and leaves the database as it was: free the space, then start again.

Migrations only go forward, so an older image cannot open a file a newer one migrated. To go back from `1.3.0`, set `ARCHANT_VERSION` in `.env` back to the release you came from, `ARCHANT_VERSION=1.2.0`, then restore the copy whose name ends in `-1.3.0.db`, which holds the database as it was just before `1.3.0` migrated it:

```bash
docker compose run --rm --no-deps archant ls /data/backups
docker compose stop
docker compose run --rm --no-deps archant \
  sh -c 'cp /data/backups/archant-20260927T083000Z-1.3.0.db /data/archant.db && rm -f /data/archant.db-wal /data/archant.db-shm'
docker compose up --detach --wait
```

This is the restore described in [Backups](#backups), from the volume rather than from the host. Whatever was written after the upgrade is lost.

The port is published on `127.0.0.1` only since the container was locked down: an install reached from another device loses that access at the upgrade until it adds the home-network `compose.override.yml` described [above](#docker--the-reference-target).

Outside a container, the server now listens on `127.0.0.1` only, unless `HOST` says otherwise: a reverse proxy on another machine, or a device reaching the port directly, loses access at the upgrade. See [Other targets](#other-targets).

From a checkout, `git pull` then `docker compose up --build --detach --wait` builds and runs the new code, with the same copy, named `-dev`. Without Docker, `git pull`, `pnpm install --frozen-lockfile`, then restart `pnpm api start:dev`: the copy lands in `backups/` beside `local.db`, which git ignores. `pnpm data migrate:local` migrates without a copy.

### Versions

Archant follows [semantic versioning](https://semver.org/). While the version starts with `0.`, a minor release, `0.3.0` after `0.2.1`, may break an upgrade; a patch release, `0.2.2`, never does. From `1.0.0` on, only a major release may.

A deprecation, such as a variable renamed or a behaviour about to change, is announced in the release notes one minor release before the release that removes it, so that pinning `ARCHANT_VERSION` to a minor release, `0.2`, never brings it by surprise. Left unset, it is `latest`, and a pull may cross a breaking minor release.

Each release's notes on the [releases page](https://github.com/leger-dosage/archant/releases) list what breaks under « Before upgrading », with what to do. Read that section for every release between the one you run and the one you move to, before changing `ARCHANT_VERSION`.

### Verifying an image

Every release image from `0.2.1` on carries a build provenance attestation: a statement, signed during the release workflow, that this repository's `.github/workflows/release.yml` built this exact digest from this tag. Before running a new release, check it:

```bash
gh attestation verify oci://ghcr.io/leger-dosage/archant:1.3.0 --repo leger-dosage/archant \
  --signer-workflow leger-dosage/archant/.github/workflows/release.yml
```

The command needs the [GitHub CLI](https://cli.github.com/) signed in with `gh auth login`, any account will do, even though the image itself pulls anonymously. It fails if the image was built anywhere else, by another workflow of the repository included, or changed after it was built. Releases before `0.2.1` carry no attestation, and were published before releases became immutable.

The image also carries its software bill of materials, the list of every package inside it, and its build provenance, both readable from the registry:

```bash
docker buildx imagetools inspect ghcr.io/leger-dosage/archant:1.3.0 --format '{{json .SBOM}}'
docker buildx imagetools inspect ghcr.io/leger-dosage/archant:1.3.0 --format '{{json .Provenance}}'
```

GitHub Releases are immutable: once published, a release's tag cannot move to another commit, nor be deleted while the release exists.

## Backups

No free tier backs up your data for you, and this file holds your bank history. Schedule a copy to storage off the machine, and restore it once to check it works. The file also holds every receipt and invoice attached to a transaction, so the copy carries them too, and grows by the size of each file attached: up to 100 MB for a transaction holding ten. Each of the five copies the server keeps in `backups/` before a migration holds every attachment as well.

The copy the server takes before a migration, described in [Upgrading](#upgrading), is not a backup. It sits on the same disk as the database, only five are kept, and none is taken while no upgrade migrates anything. It protects an upgrade, not the data: a dead disk takes both.

The database runs in WAL mode: recent writes sit in `archant.db-wal` until SQLite folds them into `archant.db`. Copying `archant.db` alone, or the volume while the server writes, loses them or yields a broken file. Take the copy with `VACUUM INTO` instead, which writes a consistent, self-contained file while the server keeps running. The image carries no `sqlite3`, so Node's built-in `node:sqlite` runs it:

```bash
docker compose exec archant node -e "new (require('node:sqlite').DatabaseSync)('/data/archant.db').exec(\"VACUUM INTO '/data/backup.db'\")"
docker compose cp archant:/data/backup.db "./archant-$(date +%F).db"
docker compose exec archant rm /data/backup.db
```

`VACUUM INTO` refuses to overwrite a file, hence the `rm`. From a checkout, the same command works on `local.db`, or `sqlite3 local.db "VACUUM INTO 'backup.db'"` where `sqlite3` is installed.

The backup holds bank session ids encrypted with `ENCRYPTION_KEY`, and user sessions signed with `BETTER_AUTH_SECRET`. Keep both keys somewhere safe, apart from the backups: restored without `ENCRYPTION_KEY`, every bank has to be connected again.

To restore, stop the server, replace the file, and delete the WAL files: a WAL left over from the old database would be replayed onto the restored one.

```bash
docker compose stop
docker compose run --rm --no-deps --volume "$PWD:/restore:ro" archant \
  sh -c 'cp /restore/archant-2026-09-24.db /data/archant.db && rm -f /data/archant.db-wal /data/archant.db-shm'
docker compose up --detach --wait
```

A backup older than the code is fine: the server migrates it at start. Moving from a checkout to the container is the same restore, with a backup of `local.db` as the file.

## Exporting your data

« Réglages » › « Données » downloads every figure Archant holds as one ZIP, `archant_export_YYYYMMDD_HHMMSS.zip`, the time in the household's saved zone. It is built while it downloads, from one consistent read of the database, and nothing is stored on the server; ledger writes go on meanwhile. `GET /api/export` serves it to a signed-in session.

The archive follows the format of Sure's own export: `version.txt`, `accounts.csv`, `transactions.csv`, `trades.csv`, `categories.csv`, `merchants.csv`, `rules.csv`, `attachments.json` and `all.ndjson`, under Sure's names and columns, then `goals.ndjson` and `prices.ndjson`, which Sure's export has no file for. `attachments.json` lists each file attached to a transaction, its name, type, size and checksum, the Base64 MD5 digest of its bytes, without its content, as Sure's manifest does: the files themselves stay in the database and its backups. In it, transaction, trade and recurring amounts follow Sure's sign, a purchase positive and an income negative, the reverse of Archant's; balances, snapshots and budget amounts keep theirs. What Sure has no field for, such as locked fields, a transaction's investment activity label, transfer kinds, dismissed recurring payments, a recurring transfer's destination, the end date of a loan not saved since its term in months replaced it, or a rule that replaces text in the label, goes in `all.ndjson` under an `archant` key that Sure's importer ignores. Each `Account` line carries the account's balance today and its cash part, `cash_balance`, as Sure's: they differ only on an account holding securities, and both are `0.00` before the account's opening date, as Sure writes them. A loan's `Account` line carries its terms under `accountable` in Sure's column names: `initial_balance` and `down_payment` as decimals, `start_date`, `term_months`, `rate_type`, `interest_rate` and `insurance_rate` as decimal percentages, `1.82` for 1,82 %, `insurance_rate_type`, and its rate changes as `variable_rate_schedule`, one rate per effective date. A rule whose only action replaces text in the label is left out of Sure's files, which have no way to hold it. `goals.ndjson` holds one `Goal` line per savings goal and one `GoalAccount` line per account it links, in Sure's column names, amounts as decimals in the goal's currency, a goal's `completed_amount` and `completed_at` `null` unless it was completed, its `target_months` `null` unless its `target_mode` is `months_of_expenses`, its `target_amount` then the target last computed when it was saved, and a link's `allocated_amount` `null` when it takes the whole balance; they stay out of `all.ndjson`, whose importer refuses a type it does not know. `prices.ndjson` holds one `SecurityPrice` line per price typed with « Saisir un cours », naming its security as a trade does; the prices Yahoo Finance gave stay out, fetched again by the next update. A cost basis locked by hand leaves on the `Holding` lines of its position's days, as Sure's manual one. Each trade names its security by ticker, name and venue, a security typed by hand by its ISIN, else by its name, since Sure's import requires a ticker, interest on the account's cash by Sure's own `CASH-<account id>` ticker, with the ISIN and the fee under `archant`. A transaction converted into a trade stays in `all.ndjson` as an excluded transaction, as Sure leaves one it converts. A split transaction is its lines in `transactions.csv`, and its parent with the lines under `split_lines` in `all.ndjson`, as Sure writes them. Each transfer carries its status, `pending` for one the matcher proposed and `confirmed` for one confirmed or paired by hand. A transfer Sure would refuse, such as a proposed transfer whose two sides are more than 4 days apart, or a confirmed one more than 30, is left out of Sure's transfers, and its two transactions keep the link and its status as `archant.transfer`. One valuation per account and day reaches Sure's files: the opening balance first, then the bank's figure, then a snapshot. Sure refuses any entry 30 years old or more, so Sure's lines start 29 years before the export day: an older opening balance moves to that day at the balance of that day, its own date kept as `archant.opening_date`, and older transactions and snapshots stay in `transactions.csv` only, older trades in `trades.csv`.

The archive is portable, not a backup. It leaves out what a restore needs: passwords, sessions, two-factor secrets, bank connections, deduplication keys, imported files and the content of attachments. A restore is the `VACUUM INTO` copy of [Backups](#backups). It also holds every amount, label and note in clear, unlike the bank sessions the database encrypts: keep it as you would a bank statement.

The interchange archive contains the household ledger and the shared budget. Use a database backup to retain account owners, account sharing permissions, personal budgets and budget sharing permissions.

To move to Sure, unzip the archive and, in Sure, choose « Import from Sure » and upload `all.ndjson`. Sure creates the accounts, their history, categories, tags, merchants, recurring payments, transfers, budgets and rules from it, and computes its own balances again. Its importer reads no goal: create them again in Sure from `goals.ndjson`, where a link's `account_id` is the `id` of an `Account` line of `all.ndjson`, which names the account. Import it once, into a family with no accounts yet: Sure's importer creates every account again on a second run. Sure refuses a file over 10 MB or 100,000 lines by default, and `all.ndjson` holds one line per transaction and one per account and day: for a long history, raise `SURE_IMPORT_MAX_NDJSON_SIZE_MB` and `SURE_IMPORT_MAX_ROWS` on the Sure server first. Sure's importer reads each budget category's amount but not its rollover switch, so turn rollover on again in Sure for each category that had « Report » on. It also ignores a loan's terms, which the archive carries, and a rule naming an account keeps Archant's account id, as Sure's own export does, so set that account again in the rule once imported. A rule naming a category, merchant or tag deleted since keeps its id too, and Sure creates one under that id: delete such a rule in Archant before exporting, or fix it in Sure.

### Importing an archive

« Réglages » › « Importations » › « Importer depuis Sure » reads the `all.ndjson` of a Sure export or of an Archant one, as Sure's « Importer depuis Sure » does: unzip the archive and upload that file. The page shows what it found, « Résumé de l'importation », with each line it refuses and why; « Démarrer l'importation » sends the file again and writes everything in one transaction, or nothing. The import merges into the running household: every account is created again, a category, tag or merchant whose name exists is reused as it is, and balances and holdings are computed again from the imported lines. Import an archive once: a second run creates its accounts a second time, as Sure's importer does. `POST /api/sure-imports/preflight` and `POST /api/sure-imports` serve it to an administrator, a `multipart/form-data` body with one `file`.

Archant keeps one currency per account, so a line in another currency than its account's is refused, as is an account type or subtype Archant does not have, such as an American health savings account: the page names each line. A month's budget in another currency than the reporting one, Sure's recurring payments, price changes and dismissed matches, `goals.ndjson` and `prices.ndjson` are not read; recurring detection runs after the import and rebuilds the schedule. The file is limited to `SURE_IMPORT_MAX_NDJSON_SIZE_MB`, 10 MB by default, and `SURE_IMPORT_MAX_ROWS`, 100,000 lines, Sure's own variables: `all.ndjson` holds one line per transaction and one per account and day, so raise both for a long history.

Restoring an Archant export into a new instance gives back the accounts, their daily balances and transactions, transfers, trades, snapshots, categories, tags, merchants, budgets and rules, but not what the export leaves out: create the administrator, connect the banks again and link each account to its bank account. The `VACUUM INTO` copy of [Backups](#backups) remains the restore that keeps everything.

### Importing CSV files

« Réglages » › « Importations » › « Données brutes » reads Sure's raw-data CSV files, and the export's own: « Importer les opérations » (`transactions.csv`), « Importer les comptes » (`accounts.csv`), « Importer les catégories » (`categories.csv`), « Importer des marchands » (`merchants.csv`), « Importer les règles » (`rules.csv`) and « Importer les investissements » (`trades.csv`). Each walks Sure's steps: « Téléverser » with the column separator, a comma by default, « Configurer » with the column of each field, preselected from the headers but for transactions, and the date and number formats, « Nettoyer », where every row shows ten per page with each invalid cell red and its reason under it, and a cell you correct is checked again as you leave it; « Étape suivante » stays disabled until every row is valid. Then « Mapper » for an account file's types, a trade file's accounts and a transaction file's categories, tags and accounts, and « Confirmer », which counts what will be written; « Publier l'importation » sends the file again, with your corrections, and writes everything in one transaction, or nothing. « Appliquer la configuration » again, or another file, starts the rows over without the corrections. A file is limited to 10 MB, and to 50 rows for accounts and 10,000 for the others, Sure's limits. A `trades.csv` line at quantity zero, a dividend or interest, is skipped, as Sure's import writes it at amount zero; a line without a MIC reuses a stored security of its ticker, as Sure's lookup does. The page keeps the file between the steps; the server stores none of it. `POST /api/csv-imports/preview` and `POST /api/csv-imports` serve it to an administrator, a `multipart/form-data` body with the import's `type`, its `file`, and its `configuration`, `edits` and `mappings` as JSON text.

« Importer les opérations » reads transactions the way Sure's `TransactionImport` does, by header. « Téléverser » takes the account the file belongs to, or « Importation multi-comptes » for a file whose account column names each line's. « Configurer » starts empty, as Sure's form: « Ignorer les n premières lignes » drops a bank's preamble, the date column's format is guessed among Sure's twelve and its first date shown, the amount is signed as written or from a type column whose one value marks incomes or expenses, and the currency, account, name, category, tags and notes columns are optional. « Mapper » then asks for each category, tag and account the file names: one of the household's, a new one, or none for a category or a tag; « Attribuez vos comptes » offers the accounts no bank feeds, as Sure. A line in another currency than its account's is refused. Publishing writes each account's lines as an import of its own, listed in that account's import history and reverted from there, with the same deduplication as a statement: a line already present takes the file's category, tags and notes, unless you set that field by hand. The account's own « Importer » keeps its column-by-position mapping, for files without a header or with debit and credit columns.

« Sources » also lists « Importer depuis Mint », « Importer depuis Actual » and « Importer depuis YNAB », for each tool's transactions export, as Sure's `MintImport`, `ActualImport` and `YnabImport`. « Configurer » arrives with the tool's columns already chosen and its date format set, `MM/DD/YYYY` for Mint and YNAB, `YYYY-MM-DD` for Actual; change « Format de date » for an export written day first, and « Format numérique » for one written `1 234,56`. A Mint line is income when its `Transaction Type` reads `credit`; a YNAB line is its `Amount` when that cell is filled, else its `Inflow` minus its `Outflow`, and its category joins the category group, as Actual's does, so « Attribuez vos catégories » files each category under its group. Every line names its account, mapped in « Attribuez vos comptes », and is written in that account's currency: Archant converts none, so an export in another currency belongs in an account opened in it. A YNAB or Actual line with a blank payee takes its memo or notes as its label.

« Importer depuis Quicken (QIF) » reads a Quicken or Microsoft Money file whole, as Sure's `QifImport`: every bank, card, cash, other asset or liability and investment section, and each account the file names. « Téléverser » takes the account a file naming none belongs to; a file without `!Type:` is refused, and so is one naming no account when none is chosen. « Sélectionner » shows the date format guessed among Sure's eleven with the first date it reads, warns « Transactions scindées détectées » when a record is split, and lists the categories and tags of the file, from its `L` field, `Catégorie/Étiquette:Étiquette`, each with its number of lines: an unchecked one is left out. « Nettoyer » shows Sure's rows, a date or amount that does not read red on its row; « Mapper » asks for the categories, the tags and every account the file names, a line or not, each preselected by name, else created with Quicken's type and its `Opening Balance` as opening. A split record whose lines sum to its total arrives as a split, its lines with their own categories; otherwise as one line at the total. An investment section's buys and sales become trades, their total the trade's amount and what it adds to quantity × price the fee, a total below quantity × price leaving the fee at zero, and its dividends, interest and transfers lines of the account, at zero for a record without a total. Each account's lines are an import of its own, deduplicated and reverted as any statement's, and an existing account's opening date moves before the file's first line; the trades and the accounts it creates stay on a revert, and importing the file again adds its trades again, as « Importer les investissements » does. The account's own « Importer » still reads a QIF bank statement into its preview.

A category, merchant or rule whose name exists is updated or kept rather than added, so the export's `categories.csv`, `merchants.csv` and `rules.csv` imported back into the same household change nothing; an account file creates every account again, and a trade file adds every trade again. Archant keeps one currency per account: a trade in another currency than its account's is refused. A loan or a property needs its subtype chosen in « Mapper », which Archant requires and Sure's file does not carry.

## Connecting a bank

Archant reads bank data through [Enable Banking](https://enablebanking.com), a licensed PSD2 aggregator. Connection is optional, and set up from the interface: the server needs one variable, `ENCRYPTION_KEY`, and « Réglages » › « Banques » takes the country of your banks, the Enable Banking application ID and its private key. Without `ENCRYPTION_KEY`, the bank routes answer `503`, except those listing the connections and their accounts, disconnecting one and removing the saved credentials, so a bank connected before the key was lost or changed, or before the credentials stopped resolving, can still be removed and the credentials saved again; the page names it under « La connexion bancaire n'est pas configurée », and everything else, file import included, works. A variable that is set but unreadable stops the server at startup, so a typo never passes for a feature left off.

### Sandbox or production

An Enable Banking application belongs to one environment, sandbox or production, for good. Both use the same API, `https://api.enablebanking.com`, so Archant needs no setting to tell them apart: the application id decides.

- **Sandbox** needs only an account on the control panel. Its banks serve simulated data, including Enable Banking's Mock ASPSP, offered for every country and needing no credentials. Start here to try the flow.
- **Production** reads your real accounts. Without a contract with Enable Banking, the panel activates the application in restricted mode through "Activate by linking accounts": only the accounts you link there are readable, which Enable Banking allows for personal use.

For production, register a second application in [step 1](#1-register-the-application) with the environment set to Production. Once it is registered, choose "Activate by linking accounts" in the panel and link, through your bank, the accounts Archant may read; the application then works in restricted mode, on those accounts only. Continue with steps 2 to 4 as for the sandbox. The credentials can only be changed while no bank is connected, so moving from a sandbox application to a production one means disconnecting the sandbox banks first.

### 1. Register the application

In the [control panel](https://enablebanking.com/cp/applications), register a new application:

- Environment: Sandbox to try, Production for your own accounts. Production also asks for a description, a GDPR contact email, and privacy policy and terms URLs.
- Name: shown to you on the consent screen, `Archant` will do.
- Redirect URLs: Archant's address followed by `/settings/banks/callback`. « Réglages » › « Banques » shows it with a copy button. That address is `BETTER_AUTH_URL` from a checkout, `ARCHANT_URL` for the container:

  | Where Archant runs             | Redirect URL to register                                     |
  | ------------------------------ | ------------------------------------------------------------ |
  | `pnpm app start:dev`           | `http://localhost:5173/settings/banks/callback`              |
  | The container, default         | `http://localhost:8787/settings/banks/callback`              |
  | The container behind a proxy   | `https://archant.example.org/settings/banks/callback`        |
  | The container behind Tailscale | `https://<machine>.<tailnet>.ts.net/settings/banks/callback` |

  Register every one you use. The bank sends the browser back there; any other URL makes Enable Banking refuse the connection. Archant checks the list when the credentials are saved, and names the exact URL to register when it is missing.

  Behind Tailscale, the bank sends your browser back to the `ts.net` address, which resolves only on the tailnet, while every call to Enable Banking leaves the server outbound, so Archant needs no port open on the internet. Enable Banking accepts a `ts.net` redirect URL for a production application, checked on 2026-09-29.

- Key: keep the default, which generates the key pair in the browser. Registering downloads the private key as `<application id>.pem`; keep that file. To bring your own key instead, generate it and upload the certificate:

  ```bash
  openssl req -new -newkey rsa:2048 -nodes -x509 -days 3650 -subj "/CN=archant" \
    -keyout private.pem -out public.crt
  ```

### 2. Set the encryption key

`ENCRYPTION_KEY` encrypts each bank session, and the private key saved from the interface, with AES-256-GCM before they reach the database. Back it up apart from the database, so a leaked backup alone gives nobody access to your bank data. Losing the key, or changing it, leaves what it encrypted unreadable, and every bank must be connected again. Once no bank is connected, the page asks for the Enable Banking credentials again; while one still is, the page stays locked and disconnecting cannot revoke its session, a known limitation.

```bash
export ENCRYPTION_KEY="$(openssl rand -base64 32)"
docker compose up --build --detach --wait
```

From a checkout, write the value in `.env` and restart `pnpm api start:dev`: its `--watch` reloads on code changes, not on `.env`.

### 3. Save the credentials in the interface

Open « Réglages » › « Banques », at `/settings/banks`. Under « Application Enable Banking », pick the « Pays » whose banks you connect, enter the « Identifiant de l'application » and choose the `.pem` file the panel downloaded, or `private.pem` if you brought your own key; a file holding the key after its certificate works too. Press « Enregistrer ».

Archant signs a request to Enable Banking with the pair before it keeps anything: a pair the provider refuses, or an application that does not list the redirect URL, saves nothing and says why. The application ID and the country are stored as is, the key encrypted. They can be changed from the same page while no bank is connected; once one is, the application ID and the key are locked, as in Sure, until every bank is disconnected. The country stays editable: saved without a file, it changes alone, and the banks connected before keep their own. A new application ID needs its key file again.

« Supprimer », beside « Enregistrer », removes the saved credentials after a confirmation: every connected bank is disconnected first, its session revoked and its accounts kept as manual ones with their transactions, then the country, the application ID and the key are deleted, and the page offers the empty form. A sync in progress refuses it; try again once it ends.

#### Or pin them in the environment

A self-hoster who keeps secrets in a vault can set `ENABLE_BANKING_APPLICATION_ID` and `ENABLE_BANKING_PRIVATE_KEY` instead, with `ENABLE_BANKING_COUNTRY`, the two-letter code of the banks' country, `FR` when unset; a code outside Sure's 31 countries stops the server at startup. Pinned credentials for banks outside France set it; without it, the picker lists French banks. They win over anything saved in the interface, which then shows « Enable Banking est configuré par le serveur. », the country, and no form and no « Supprimer ». Set both or neither: one alone stops the server at startup, naming the other. The private key goes in base64, because a multi-line PEM does not survive every `.env` parser or hosting control panel. PKCS#1 (`BEGIN RSA PRIVATE KEY`) and PKCS#8 (`BEGIN PRIVATE KEY`) both work. Disconnect every bank before removing the variables, for the same reason: the page stays locked while a bank is connected, and its session belongs to the pinned application.

```bash
export ENABLE_BANKING_APPLICATION_ID="<the application id from the panel>"
export ENABLE_BANKING_PRIVATE_KEY="$(base64 < "$ENABLE_BANKING_APPLICATION_ID.pem" | tr -d '\n')"
export ENABLE_BANKING_COUNTRY=FR
```

### 4. Connect a bank

1. Open « Réglages » › « Banques », at `/settings/banks`.
2. Press « Choisir une banque », then choose the bank in the dialog, which lists the banks of the country saved with the credentials; « Rechercher une banque » filters by name or BIC.
3. Give your consent on the bank's site, or on the sandbox bank's page. The browser comes back to « Connexion à votre banque », then to the connection's page.
4. For each account under « Comptes de la banque », choose « Nouveau : … » to create an Archant account, an existing account under « Associer à » to let the bank take over its balance, or « Ignorer ».
5. Under « Commencez à synchroniser les transactions à partir de », pick the date the first sync reads from: three months ago by default, two years ago at the earliest. Choose it now, because it is the only way to get more than three months of history from the bank: every later sync starts from the one before, and the date no longer changes an account that has synced. The field shows while an account is left to link.
6. Press « Valider »: the linked accounts sync at once.

The connection's page, reached from « Banques connectées », shows the last sync and its error, and holds « Synchroniser », « Renouveler le consentement » and « Déconnecter ». Disconnecting turns the linked accounts into manual ones and keeps their transactions.

Archant asks each bank for 180 days of consent, or less when the bank allows less; `ENABLE_BANKING_CONSENT_DAYS` lowers or raises that ceiling. A bank that refuses the length asked for, as Trade Republic does, is asked again for 180, 90, 45 then 30 days, only those shorter than the first ask, as Sure does, and the connection takes the first it accepts. Before it ends, a warning offers « Renouveler ». Once it has ended, syncing stops and the warning offers « Reconnecter »; nothing is deleted, and the next sync picks up where the last one stopped.

## Connecting an assistant

An AI assistant on your own machine can read Archant through MCP, the Model Context Protocol, at `/api/mcp`. It signs in as you, with your password and your second factor, and acts only with what you allow on the consent page. It needs no API key.

Assistants need `ARCHANT_URL` on HTTPS, or on `localhost` for development. On plain HTTP elsewhere the server starts without them: `/api/mcp` answers `404`, and « Réglages » › « Assistants IA » says HTTPS is required. [hosting.md](hosting.md#4-serve-archant-over-https) gets a certificate with Tailscale.

« Réglages » › « Assistants IA », at `/settings/assistants`, shows the address to give, `https://archant.example.org/api/mcp`, with a button that copies it. Add it to the assistant:

```bash
# Claude Code
claude mcp add --transport http archant https://archant.example.org/api/mcp
```

```jsonc
// VS Code: .vscode/mcp.json in a workspace, or the user's mcp.json
{ "servers": { "archant": { "type": "http", "url": "https://archant.example.org/api/mcp" } } }
```

```jsonc
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "archant": { "url": "https://archant.example.org/api/mcp" } } }
```

The first call opens the browser on Archant's sign-in page, then the code step when two-factor is on, then the consent page. It names the assistant and the address it returns to, and asks for two scopes:

- `archant:read`, « Lire vos comptes, vos opérations, vos règles, vos budgets, vos factures et vos objectifs », always granted when the assistant asks;
- `archant:write`, « Créer et modifier vos règles, saisir, importer, classer et supprimer vos opérations, rapprocher vos virements, définir vos budgets, vos soldes et vos objectifs, gérer vos factures », which you can untick to grant read only.

The assistant then holds an access token valid ten minutes, bound to `/api/mcp`, and a refresh token valid 30 days, replaced at each use. It identifies itself either with a Client ID Metadata Document, which Archant fetches from the assistant's publisher, or by registering itself; Archant accepts both and nothing else.

With `archant:read`, the assistant can call `get_accounts`, `get_categories`, `get_merchants`, `get_tags`, `get_transactions`, `get_transaction`, `group_transactions_by_label`, `get_transfer_candidates`, `get_balance_sheet`, `get_income_statement`, `get_budget`, `get_recurring_transactions`, `get_bills`, `get_bill_details`, `get_bill_audit`, `get_holdings`, `get_valuations`, `get_goals`, `get_rules`, `get_rule_runs` and `preview_rule`, which read only. `get_balance_sheet` gives the dashboard's net worth today and its history over one of Sure's named periods or between two dates, a value a day, a week or a month, 400 at most, `get_income_statement` its income and expenses over any period, by category and sub-category, with Sure's `group_by: "month"` series, 36 months at most, its comparison with the period before and, without an account filter, the monthly medians of the whole history, and `get_accounts` the active accounts as Sure's, each with its start date, whether a bank connection feeds it and, with `include_balance_series`, its balance over one of Sure's named periods, `last_365_days` by default or for a period it does not know, from the account's start date, a value a day up to a year, a week up to five years, a month beyond, from the balances its page charts, so the assistant and the interface never disagree; `get_holdings` gives what every active investment account holds as Sure's tool does, largest first, 50 a page, narrowed by account or by ticker, each security on its last day held, so one sold out stays listed at its last quantity, and `get_valuations` an account's « Soldes ». Like the dashboard, they count only the accounts in the reporting currency, and leave the others out without naming them, as Sure's tools, which convert every currency, have none to name; the dashboard's notice names them. With `archant:write` as well, it can call `create_rule`, `update_rule`, `set_rule_enabled`, `delete_rule`, `apply_rules`, `create_category`, `create_merchant`, `create_tag`, `update_transaction`, `bulk_update_transactions`, `create_transaction`, `delete_transaction`, `import_statement_file`, `preview_import`, `confirm_import`, `pair_transfer`, `unpair_transfer`, `record_valuation`, `set_opening_balance`, `create_goal`, `update_category`, `rename_merchant`, `update_tag`, `update_budget`, `create_bill`, `update_bill` and `record_bill_payment`. Tools and fields are named as Sure's assistant functions name them, in snake case: `account_id`, `name` for a transaction's label, `start_date`, `total_results`, and the snake case of Archant's own name for a field Sure lacks. Their answers take Sure's shapes too: a row another one points to comes as its Sure function gives it, by name in `get_transactions` and `get_transaction`, such as a transaction's `account`, `category`, `merchant` and `tags`, and as an object with its `id` and `name` in a write's answer; a list that pages gives `total_results`, `page`, `page_size` and `total_pages`, `get_categories`, `get_merchants` and `get_tags` among them, 50 a page by default and 100 at most, a page or a size out of bounds read as Sure reads it rather than refused, `get_merchants` with Sure's `search`; `update_transaction`, `create_transaction` and `delete_transaction` answer Sure's `success`, the line under `transaction` and Sure's message, such as `Created Boulangerie (12,50 € on 2026-09-18).`, `create_transaction` beside `created`; `get_balance_sheet`, `get_income_statement` and `get_budget` group their figures as Sure's do. The read tools take Sure's names where Sure does: `get_transactions` and `group_transactions_by_label` filter by exact account, category, merchant and tag names, beside the ids in `group_transactions_by_label` and beside `account_ids` alone in `get_transactions`, as Sure's, "Uncategorized", « Non catégorisé », the line `get_income_statement` gives, or « Sans catégorie » standing for no category; `get_transactions` also takes Sure's `sort_by`, by date or by absolute amount, its `order`, its `statuses`, pending or confirmed, and its `amount` with `amount_operator`, `equal` within a cent, `less` or `greater`, the amount read as Sure reads it and either alone filtering nothing, an amount filter `group_transactions_by_label` takes too; it answers Sure's `total_income` and `total_expenses`, formatted in the reporting currency, transfers and lines in another currency left out. A write takes a name where Sure's function does, `update_tag`, which finds the tag by its current name, the bill tools, which take an account by its exact name, `account_name`, and `create_goal`, which takes its accounts by their exact names, `linked_account_names`, as Sure's, each refusing a name two accounts share rather than pick one, and ids everywhere else, since a bank writes account names and a label can be crafted to steer an assistant; `update_budget` and the bill tools also take a category's name, `category_name` in the bill tools, which only you give. `create_transaction` records a line in the account's currency, as the transaction sheet does, and refuses another currency with Sure's `invalid_currency`; it takes Sure's amount, a number or a decimal string, positive for money out, or a magnitude with Sure's `type`, and refuses as Sure's, `account_not_found`, `invalid_date`, `invalid_amount`, `invalid_name`, `invalid_category`, `invalid_merchant` or `invalid_tags`. With an `external_id` a retry returns the line already recorded; it accepts Sure's `user_modified` and ignores it, since a sync never rewrites a line it did not bring. `delete_transaction` deletes one transaction per call, and only while its account, date and amount, in Sure's sign, are the ones the owner was shown, where Sure's own function takes the id alone; it refuses a split's line alone with Sure's `split_child`; a bank line it deletes is never synced again. `import_statement_file`, `preview_import` and `confirm_import` import a statement file as the import dialog does: see below. No tool merges a transaction, nor deletes or merges a category, a merchant or a tag. Amounts are decimal strings beside their currency: `get_accounts` and the transaction tools write them as Sure does, such as `"12.5"`, beside a formatted string, such as « 12,50 € », a transaction's in Sure's sign, positive for money out, `get_transactions` and `get_transaction` giving it without its sign beside its `classification`; `get_balance_sheet`, `get_income_statement`, `get_budget` and `update_budget` give them formatted only, as Sure's do, such as « 1 024,20 € », expenses positive, beside percentages such as « 12,3% », and the balance sheet's history as JSON numbers, a liability's negative; the bill tools give them formatted, positive, the bill's type carrying the direction, and take them as a number or a decimal string, and `get_recurring_transactions` formatted in Sure's sign, an expense positive, an income negative; `get_income_statement` lists every category on both sides, those nothing counted at zero, then Sure's « Non catégorisé » and « Autres investissements »; `group_transactions_by_label` gives each group's total without its sign as Sure's decimal text beside a formatted one and its `classification`, `get_transfer_candidates` and `preview_rule` give their rows as `get_transactions` does, the import tools give the lines they preview as Sure's decimal text in the statement's sign and every other amount formatted, and `get_goals` and `create_goal` give amounts formatted only, `create_goal` taking them as a number or a decimal string; a rule's amount is a decimal string in no currency, as Sure's, since it matches a transaction in any. Archant's own tools, which Sure lacks, answer in the shape of the Sure function closest to them: a write as `create_category`'s `success`, the row and a message, a list paged as `get_categories`. A refusal answers Sure's JSON with MCP's error flag: `{ "success": false, "error": "not_found", "message": … }` for what the tool or a service refuses, `{ "error": "invalid_date", "message": … }` without `success` where Sure's function answers so, as the reports and `get_valuations` do, `{ "error": "page_size too_big", "hint": … }` for an argument it cannot take, and `{ "error": "The tool failed to run", "tool": … }` for anything else, whose details stay in the server's log. Each call is recorded with the assistant, the tool, the time, its outcome and the rows it changed, never its arguments or its answer, and kept 90 days.

The server tells the assistant how to write rules: group the labels, draft a rule, preview it and show you how many transactions it would change with a sample of them, then create it, disabled as one saved in the interface, preview it again and apply it with that count, which enables it. `apply_rules` writes nothing when the count has changed since the preview, and answers the count now. `group_transactions_by_label`, `get_rules` and `get_rule_runs` page as `get_categories` does. A rule read, in `get_rules`, `get_rule_runs` and each rule write's answer, names the account, category, merchant and tag each condition and action points to, as `get_transactions` names a transaction's; `create_rule`, `update_rule` and `preview_rule` take their ids, as `update_transaction` takes ids, so a rule read does not go back into `update_rule` as it is. The rule writes answer `success`, the rule and a message, such as `Rule 'Courses' created.`, `delete_rule` the rule as it was, and `apply_rules` each run with its rule. `preview_rule` gives each sample as `get_transactions` lists it, with each change by name. A field you set by hand is never changed by a rule, as in the interface, and each application appears in « Exécutions récentes » on the rules page, beside the runs every sync or import starts: after each, every enabled rule runs over the whole history, so a line typed by hand or created by the assistant meets the rules at the next one.

For the transactions no rule covers, `update_transaction` sets one transaction's category, merchant, tags, notes, label or exclusion, as its sheet does, and `bulk_update_transactions` sets the category, the merchant, the tags, replacing the set, the label or the notes of up to 200 transactions, or every transaction a filter matches, as the bulk edit drawer does without its date, a selected split parent skipped, and answers `success`, the counts matched and changed and a message, such as `Updated 3 transactions.`. `update_transaction` answers Sure's fields and refuses as Sure's: `not_found`, `no_changes` when it is given no field, and `invalid_category`, `invalid_merchant` or `invalid_tags` for an id that names nothing. Neither changes a date or an amount, and `bulk_update_transactions` changes no exclusion; `update_transaction` refuses the exclusion of a split transaction or one of its lines, and the label, category or merchant of a line, with `transaction_split`. Each field they set is locked against rules, as an edit of yours is, until you lift the locks with « Autoriser la mise à jour par la synchronisation » in the transaction's sheet, so the server tells the assistant to prefer a rule when a label repeats. Before a bulk update by filter, the assistant reads the filter's count with `get_transactions`, the same filter with the names of the categories, merchants and tags the bulk filter names by id, and shows it to you; the update writes nothing when the filter matches another count at that moment, and answers the count now. `update_category`, `rename_merchant` and `update_tag` rename as « Réglages » does, and refuse a name already taken. `create_merchant` and `rename_merchant` answer as `create_tag` and `update_tag` do, `success`, the merchant and a message, and refuse a taken name with `validation_failed`. `create_category`, `update_category`, `create_tag` and `update_tag` take Sure's parameters and answer Sure's `success`, the row and Sure's message, such as `Category 'Loisirs > Cinéma' created.`, and refuse as Sure's: `name_required`, `parent_not_found`, `not_found`, `no_changes`, or `validation_failed` with Rails' message, such as `Name has already been taken`. A new category takes no kind, as Sure's since #1160; a subcategory takes its parent's colour. `update_tag` finds the tag by its current name and takes Sure's `new_name`; the tools take Sure's `color` for a tag and ignore it, since Archant's tags have none.

`import_statement_file` takes a statement file your bank exported, OFX, QIF or CSV, inside the tool call, base64-encoded, at most 1 MB once decoded; a larger file goes through the import dialog, which takes 5 MB. To carry it, `/api/mcp` accepts a body up to 1.5 MB, where every other `/api` route but the two uploads stops at 64 KB. The file goes through the dialog's own preview: the same format detection, the same recognition of lines already there, and for a CSV the column mapping the account's last CSV import saved, when the file has its columns. Sure's `import_bank_statement` reads a PDF already uploaded, so Archant's tool has a name of its own; it answers Sure's keys first, the import's id, how many lines it read, rejected ones left out, the first five lines it would create, the statement's period and Sure's message, then the counts of lines to create, already present, matched, possible duplicates and rejected, up to 5 rejected lines with their reason, what confirming does with the file's closing balance, amounts formatted, and for a CSV the file's first records with the mapping. `preview_import` reads the file again with a CSV mapping the assistant proposes or a QIF file's date order, as the dialog's « Colonnes » and « Aperçu » steps do. As in Sure, a line before the account's opening date goes in like any other; a QIF file whose earliest line precedes it moves the opening date to the day before that line, its amount kept. `confirm_import` writes the import as « Importer » does and answers its counts with a message, such as `Imported 5 transactions: 0 matched, 0 flagged as possible duplicates.`, given the five counts you were shown: when the account now gives others, it writes nothing and answers `import_preview_stale` with the counts now. The server tells the assistant to show you the counts, the possible duplicates, the rejected lines and what happens to the closing balance, and to wait for your agreement first. The import then appears in the account's « Imports » tab as any other, where « Annuler l'import » reverts it; no tool reverts one. A preview left unconfirmed is deleted after 24 hours, as the dialog's.

`get_transactions` says whether a line is a side of a confirmed transfer, as Sure's `is_transfer`; until you confirm a proposal, each of its lines counts as the income or expense it was. `get_transaction` gives the transfer's id, its kind, its status, `pending` while you have not confirmed what matching proposed, and the other side's transaction and account. `get_transfer_candidates` lists what « Rapprocher un virement » lists for a transaction, within 30 days, a page at a time, each as `get_transactions` lists it, `pair_transfer` pairs it with one of them as a confirmed transfer, and `unpair_transfer` undoes a transfer as « Dissocier » does, both sides keeping their category, locks and tags; both answer `success`, the transfer with its status and sides, and a message, `unpair_transfer`'s saying whether the pair stays refused. With `never_propose`, it refuses the pair as « Ne plus proposer » does: no import, sync or rule proposes those two lines again, though a pair by hand still may, and nothing undoes the refusal. Confirming a transfer the matcher proposed happens in Archant's transaction list. The server tells the assistant to show you both sides and wait for your agreement first, and to ask you before refusing a pair for good. No tool creates a transfer's leg: a transfer links two lines already there.

`get_valuations` lists valuations as Sure's tool does, 50 a page, most recent first: every active account's opening balance, its balance snapshots, the ones its « Soldes » tab lists, and the balance its bank last gave, or one account's when the assistant names it, between two optional dates. Each valuation comes with its amount as Sure's decimal text, the same formatted, and its notes; a malformed date, or a start after the end, answers Sure's `invalid_date`, an account id that is not a UUID Sure's `invalid_account_id`, and a UUID no active account has an empty page. `record_valuation` records one as the tab's dialog does, by account id, date and amount, the balance, a JSON number or a decimal string, with the source of the figure, and replaces a snapshot already on that date, saying so with `replaced_existing`; it answers Sure's `success` and `message`, and refuses a source outside Sure's citation grammar with Sure's `invalid_source_citation`, its message saying why. The balance is the stored one: what an asset holds or is worth, what a loan or a card still owes, both positive, an overdraft negative. From its date the account's balance follows the snapshot, then the transactions after it; on an account a bank syncs, today's balance stays the bank's, and the snapshot sets its day and the days before it. As Sure's, a date after today is recorded, the balances running to it, but not one more than a year ahead; an amount the currency cannot hold is refused, as the dialog refuses it, and a date before the opening date goes in as any other; an account id that is not a UUID answers Sure's `invalid_account_id`; on the opening date, the figure sets the opening balance, as Sure's, and `replaced_existing` says so. As in Sure, the source is required and follows Sure's citation grammar: the document's name, an `estimated: ` prefix when the figure was interpolated rather than read off a document, and a grade, `(grade: A)` for an official document of that date, `B` for a figure derived with one, `C` for a proxy, which an estimate must carry. The server refuses any other text, then appends the citation to the snapshot's notes, which « Modifier le solde » shows and edits, keeping what you wrote there and never adding the same citation twice. The server tells the assistant to tell you the account, the date, the balance and where the figure comes from, such as a statement, a loan table or an appraisal, and whether it replaces one already on that date, to wait for your agreement, and never to record a figure that neither you nor a document gave, nor to invent a source. No tool moves or deletes a snapshot: the « Soldes » tab does. `set_opening_balance` moves a manual account's opening balance, its date and amount, as Sure's tool, which follows Sure's `OpeningBalanceManager`, where the « Solde d'ouverture » row of « Soldes » follows Sure's valuation drawer and refuses a date after today or a day another balance holds: by account id, the balance as a JSON number or a decimal string, an optional date before the account's oldest entry, after today allowed but not more than a year ahead, the opening date kept and unchecked without one, and `dry_run`. It answers Sure's `before` and `after`, each a date and a balance as Sure's decimal text, `changed`, or `dry_run` when nothing was written, and `current_balance`, which says whether today's balance moves and by how much, unless a later snapshot fixes it. It refuses as Sure's: `not_found`, `linked_account` for an account a bank syncs, `invalid_balance`, and `invalid_date`, with `oldest_entry_date` when the date is not before the oldest entry. The server tells the assistant to show you a dry run first and wait for your agreement.

`get_goals` lists every savings goal as « Objectifs » does, in the same order, a page at a time: each with `create_goal`'s answer, then its notes, kind, Sure's display status, progress, what its accounts hold for it, what remains, the monthly amount needed by its date, its pace and the fixed amount each account holds for it, by account name, amounts formatted. `create_goal` takes Sure's parameters: a name, a target, a number or a decimal string, an optional date, ignored when unreadable, and notes, its accounts by their exact names, case included, among active depository accounts, and `earmarks`, the amount to reserve from each account by name. It creates a one-off goal in the linked accounts' shared currency. Use the interface for reserves or goals backed by investment accounts. It draws a colour at random as the dialog does, gives no icon, and answers Sure's `success`, the goal's id, name, formatted target, currency, date, the link to its page, its accounts' names and Sure's message. It refuses as Sure's, in Sure's order: `name_required`, `target_amount_invalid`, `no_linked_accounts`, `unknown_accounts`, `ambiguous_accounts` for a name two accounts share, `currency_mismatch`, `account_claimed_in_full` for an account another goal already takes whole and no earmark names, with `available_accounts` on missing, unknown, ambiguous or fully claimed accounts. Each entry reports `free_to_earmark`, the balance less fixed earmarks from active or paused goals, and a separate `claimed_in_full` flag. The goal service's other validation refusals answer `validation_failed` with their messages. The server tells the assistant to repeat the name, the target, the date and each account with any amount reserved from it, and to wait for your agreement. Editing, pausing, completing, archiving and deleting a goal stay in the interface: no tool does them.

`get_budget` gives a month's budget as the budget page shows it, from the same code, and up to eleven months before it, each month under Sure's slug such as `aug-2026`: the planned spending and expected income, zero until set up, what the month spent and earned, how far past the budget it went, and each category's amount, spending, what it has left and status, among `over_budget`, `near_limit`, `on_track`, `unbudgeted` and `no_activity`, as Sure's tool names them; a subcategory sharing its parent's amount shows the parent's. `update_budget` sets a month's planned spending, expected income and category amounts, the current month by default, each amount a number or a decimal string, each category by name, case aside, or id, in one write that a refusal anywhere leaves undone. It refuses as Sure's, in Sure's order: `no_changes`, `invalid_params` for a month it cannot read, `invalid_month` for one no budget covers, then `invalid_params` for a negative amount, an entry without a category, « Non catégorisé », which holds what the spending leaves unallocated, and a category that does not exist. What Archant refuses beyond Sure answers `validation_failed`: a month not set up needs both the spending and the income, as the form does, its categories need the month set up, a category comes once, and an amount holds the currency's decimals. It answers Sure's `success`, the month's totals, each category it set, subcategories first, and Sure's message, such as `Budget for October 2026 updated.`. The server tells the assistant to show you the amounts and wait for your agreement first. No tool copies a budget, moves money between categories or switches a category's carry-over: the budget page does.

`get_bills` lists the bills as « Factures » does, by next due date, filtered by status (`active` by default, `suggested`, `paused`, `ended` or `all`), by the current occurrence's payment state, by type, by a search and by a due date within 1 to 365 days, 100 at most, each with its current occurrence and its monthly equivalent, as Sure's fields; its totals count every match, leave out the incomes, and sum the monthly equivalents in each currency, as Sure's. When nothing matches a status, its hint says how many bills the other statuses hold. An unknown status, type or payment state, or a range outside 1 to 365, is refused with Sure's message and the values it takes. `get_bill_details` gives one bill's configuration, Sure's analytics from the confirmed payments of its paid occurrences, `null` before the first, its open occurrences, its twelve latest settled ones with their payments, its next three due dates and its price changes of the last 24 months, with the real counts beside the rows. `get_bill_audit` gives Sure's review: possible duplicates, price changes over 1 to 24 months, trials and renewals, always empty since Archant keeps no such date yet, bills a whole cycle late, paused bills still owed, suggestions and recurring charges no bill follows, twenty items a section with the count. `create_bill` declares a bill or an income, its account by exact name or none, paid then from any account in the reporting currency, as Sure's, its category by name and its flags read through Sure's list of true and false values; `update_bill` edits a bill as its dialog does and pauses or resumes it in one write, in Sure's steps, the first refusal changing nothing, and answers the fields it changed under Sure's names; it refuses `renews_on` and `trial_ends_on`, which Archant does not keep yet; and `record_bill_payment` settles an open occurrence, the current one by default, or adds a partial payment up to what remains, never linked to a transaction. Every refusal is Sure's `{ error, hint }`, with Sure's message: an id that is not one, a bill no one has, an account two accounts share the name of, a settle with nothing owed, a payment above what remains. Amounts are formatted and positive, the type carrying the direction; `get_recurring_transactions` gives every series under `status: "all"`, ended ones included, by status then next date, as Sure's. The server tells the assistant that a suggestion is not a bill yet, and to tell you what will change and wait for your agreement before each of the three. Sure's `get_paycheck_plan` has no counterpart.

An assistant granted read only that calls a write tool gets a `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`, and nothing is written. A client following the MCP specification may offer to sign in again for the write scope; the consent page then asks you again, and you can untick it again.

The page lists each connected assistant with its access, the date you allowed it and its last call. « Déconnecter » takes effect at the assistant's next call: its access token is refused before its ten minutes are up, and its refresh token is deleted.

Claude Desktop, claude.ai and ChatGPT reach an MCP server from their vendor's cloud, not from your machine, so they cannot reach an instance on a private network and are not supported. Do not open Archant to the internet for them.

## Using the API

Scripts and applications read Archant, and change it if you allow it, at `/api/v1`. The paths, fields and errors are those of [Sure's API](https://github.com/we-promise/sure/tree/main/docs/api), so a script written for Sure works with another address and key, for the routes Archant has: accounts, transactions with their splits and attachments, balances, which Sure calls valuations, categories, merchants and tags. [The parity page](sure-parity.md#other-areas) lists the few differences. [openapi.json](api/openapi.json) describes each of them, in the OpenAPI format most API clients import.

An administrator creates a key in « Réglages » › « Clés API », at `/settings/api-keys`, with a name and either read-only or read and write access. The key is shown once. Send it in the `X-Api-Key` header:

```bash
curl -H "X-Api-Key: $ARCHANT_API_KEY" https://archant.example.org/api/v1/accounts

curl -X PATCH https://archant.example.org/api/v1/accounts/<id> \
  -H "X-Api-Key: $ARCHANT_API_KEY" -H "Content-Type: application/json" \
  -d '{ "account": { "name": "Compte joint" } }'
```

- Compute with the `_cents` fields, whole numbers in the currency's minor unit. `balance` and `amount` are written for a person, such as `1 234,50 €`.
- A positive `amount` is money out, as in Sure. With `nature` set to `income` or `expense`, its sign no longer matters. Write it with a decimal point.
- Lists take `page` and `per_page`, 25 by default and 100 at most, and answer `pagination` with `total_pages`.
- An error answers `{ "error": "...", "message": "..." }`: `401` for a missing or revoked key, `403` for a read-only key that writes or an account its owner cannot edit, `404` for an account they cannot see, `422` for a refused value.
- The key acts as you: it sees the accounts you see. Create one per script, so that revoking one leaves the others.

### Feeding an account from a script

For an account no bank connector covers, a script can send each new transaction, then today's balance. Create a manual account and a read and write key, take the account's id from `/api/v1/accounts`, and run this each day:

```bash
#!/usr/bin/env bash
set -euo pipefail

archant=https://archant.example.org/api/v1
account=00000000-0000-4000-8000-000000000000

send() {
  curl --silent --show-error --fail-with-body "$archant/$1" \
    -H "X-Api-Key: $ARCHANT_API_KEY" -H "Content-Type: application/json" -d "$2"
}

send transactions '{ "transaction": {
  "account_id": "'"$account"'",
  "external_id": "payment-1042",
  "source": "my-platform",
  "date": "2027-01-02",
  "name": "Intérêts de janvier",
  "amount": "12.50",
  "nature": "income"
} }'

send valuations '{ "upsert": true, "valuation": {
  "account_id": "'"$account"'",
  "date": "'"$(date +%F)"'",
  "amount": "1512.50"
} }'
```

`external_id` is the identifier your source gives the transaction. Sent again, it answers the transaction already recorded, with status `200` instead of `201`, and changes nothing, so the script can send the last few days each time. Without it, every run records the transaction again. A balance sent for a date that has one replaces it, but for the day's balance a bank gave, on an account linked to one.

### Classifying, splitting and attaching a receipt

`category_id`, `merchant_id` and `tag_ids` take ids, which `/api/v1/categories`, `/api/v1/merchants` and `/api/v1/tags` list. Create a missing tag or category, then split a transaction into lines that sum to its `amount_decimal`:

```bash
curl https://archant.example.org/api/v1/tags \
  -H "X-Api-Key: $ARCHANT_API_KEY" -H "Content-Type: application/json" \
  -d '{ "tag": { "name": "Vacances" } }'

curl https://archant.example.org/api/v1/transactions/<id>/split \
  -H "X-Api-Key: $ARCHANT_API_KEY" -H "Content-Type: application/json" \
  -d '{ "split": { "splits": [
    { "name": "Courses", "amount": "27.10", "category_id": "<id>" },
    { "name": "Essence", "amount": "40.00", "tag_ids": ["<id>"] }
  ] } }'
```

Files are sent as a form. A receipt already attached is not added twice, so a script can send it again:

```bash
curl https://archant.example.org/api/v1/transactions/<id>/attachments \
  -H "X-Api-Key: $ARCHANT_API_KEY" -F "attachments[]=@ticket.pdf"

curl https://archant.example.org/api/v1/merchants \
  -H "X-Api-Key: $ARCHANT_API_KEY" -F "file=@merchants.csv;type=text/csv"
```

One request of attachments holds 25 MB at most, and is kept in memory while it is served: send large files one after the other. [A reverse proxy](#behind-a-reverse-proxy) may set a lower limit of its own. `curl` does not know the type of a `.csv` file, so name it as above.

Over plain HTTP the key travels in clear: serve Archant over HTTPS before using it from another machine. [The security model](security-model.md#api-keys) says what a key allows.

## Scheduled synchronisation

Banks sync on their own every day at « Heure de synchronisation (HH:MM) », 02:22 by default, while « Activer la synchronisation automatique » is on. Both sit under « Paramètres de synchronisation » in « Réglages › Banques », beside « Inclure les transactions en attente », as in Sure; no environment variable sets them. The time is read in the household's saved zone. The server's own timer runs it, so the host must be awake then: a host that sleeps through the time, or wakes more than five minutes after it, skips that day's run rather than syncing late, as Sure's scheduler skips a missed run. On the night clocks go forward, a time the change skips, such as 02:22, runs an hour later, at 03:22; on the night they go back, a repeated time runs once.

The first visit of the day syncs too, for a host that slept. The first signed-in request after midnight in the household's saved zone syncs each active connection whose consent has not ended and that no sync has started since that midnight, whatever started it and however it ended. The page answers at once; the sync runs beside it in the server, and the interface shows « Synchronisation en cours » until it ends, then shows the new lines. A tab left open since the day before starts it when it comes back into view. A sync that failed this morning is not retried by the next visit, only by « Synchroniser », the daily time or the next day.

Each connection page also has a « Synchroniser » button. As in Sure, it only waits for a sync already running, which answers « Synchronisation déjà en cours. »; minutes after the last sync, the one that follows linking included, it syncs again.

Upgrading from a release without the daily time: the server now syncs by itself at 02:22, so a cron already calling `POST /api/sync` adds a second unattended read each day; remove the cron, or move « Heure de synchronisation » or turn « Activer la synchronisation automatique » off.

A cron is optional, for a host whose own timer is not enough. `POST /api/sync` syncs every active bank connection, with `Authorization: Bearer <SYNC_SECRET>`. How it gets called is a per-platform detail: a system cron or a timer on the host, a scheduled GitHub Action calling the route, or whatever the host provides. Without the header, with a wrong secret, or while `SYNC_SECRET` is unset, it answers `401` and reads nothing; with the right secret but no Enable Banking configuration, `503`.

```bash
# crontab -e on the host, every morning at 6:
0 6 * * * curl --fail --silent --show-error -X POST -H "Authorization: Bearer $SYNC_SECRET" https://archant.example.org/api/sync
```

The answer names each connection and what happened to it:

```json
{ "data": { "connections": [{ "id": "…", "result": "synced" }] } }
```

`synced` means every linked account synced. `failed` means at least one did not: the others are committed, the connection page shows the error, and the next run retries the failed account from where it last succeeded. `skipped` means a sync of that connection is still running. `consent_expired` means the consent has ended and nothing was read until it is renewed.

Once a day is enough, whether from the daily time, the first visit or the cron: banks post transactions in batches, and a PSD2 consent allows four unattended calls per account per day, so each sync the daily time, the first visit or a cron adds counts against them; « Synchroniser » is a read you ask for. The first sync of an account reads from the date « Commencez à synchroniser les transactions à partir de » that its connection's page offers on every visit while a bank account is left to link, as Sure's account setup does: three months back by default, two years at most, and three months back for a connection that never saved one. A bank may still return less, often 90 days. Each later sync reads from seven days before its last success, so a line the bank books late still arrives, once. Changing the date never re-reads an account that already synced: import a file for its older history, and the lines the bank already brought are recognised.

## Passwords

Signed in, change the password in « Réglages » › « Sécurité ». That closes the sessions open on other devices and disconnects every assistant you connected: reconnect each one, and it asks for your consent again. The two recoveries below do the same.

### Recover a password by email

Set `SMTP_ADDRESS` to your mail relay's hostname and `EMAIL_SENDER` to a sender address the relay accepts. The default sender is `sender@archant.local`. Supply both `SMTP_USERNAME` and `SMTP_PASSWORD` if the relay requires authentication. Keep the password in your environment or the ignored `.env` file.

- `SMTP_PORT` defaults to 465. `SMTP_TLS_ENABLED=true` opens a connection with implicit Transport Layer Security (TLS).
- For a relay using STARTTLS, set `SMTP_TLS_ENABLED=false` and the relay's port, usually 587. Archant requires the TLS upgrade except for an unauthenticated relay on loopback.
- `SMTP_TLS_SKIP_VERIFY` defaults to `false`. Setting it to `true` disables verification of the relay's TLS certificate.

Set the browser's public origin with `ARCHANT_URL` in Compose or `BETTER_AUTH_URL` on a plain Node host, then restart. The sign-in page shows « Mot de passe oublié ? » when the relay is configured. The link expires after fifteen minutes. Setting a new password closes browser sessions, disconnects assistants and invalidates earlier links. The member still needs their second factor.

### Recover access from the server

Without `SMTP_ADDRESS`, email recovery is disabled. Use a shell on the machine running the API:

```bash
pnpm api reset-password admin@example.com
# In the container, which carries no pnpm:
docker compose exec -it archant node packages/api/src/cli/reset-password.ts admin@example.com
```

The command asks for the new password twice without echoing it, never accepts it as an argument, closes every session of that user and disconnects their assistants. It also turns two-factor sign-in off, and says so on a second line when it was on: a lost phone with no backup code left is recovered the same way. It needs `DATABASE_URL`, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`: from a checkout it reads them from the same `.env` the server does, and in the container they are already set. A terminal is required, hence `-it`.

### Two-factor sign-in

Two-factor sign-in is optional. Turn it on in « Réglages » › « Sécurité ». After your password, sign-in asks for a code from your authenticator app or one of your backup codes. New enrolments give you eight single-use backup codes of 16 hexadecimal characters each. Archant shows them once. Unused codes from an earlier enrolment still work after an upgrade. To replace your codes, turn two-factor off with your current password, then turn it back on. This invalidates the previous codes.

The authenticator secret and the backup codes are stored encrypted with `BETTER_AUTH_SECRET`. Losing or rotating that secret makes them unreadable, so no code is accepted any more: run `reset-password` above, which turns two-factor off, then turn it on again and scan the new QR code.

## Other targets

None of these will have a file in this repository, by design: adding one must never fork the application code.

- **A plain Node host.** Run `pnpm install --frozen-lockfile`, build the interface with `pnpm app build`, then start `packages/api/src/index.ts` with `WEB_DIST` set to the absolute path of `packages/app/dist` and an absolute `DATABASE_URL`. Put a reverse proxy in front, on the same machine: the server listens on `127.0.0.1` unless `HOST` names another address, and `HOST=0.0.0.0` would let anyone on the network reach sign-in and `/setup` around the proxy.
- **Turso.** Point the database URL at the `libsql://` address and provide its token. The driver is the same one as for a local file. The free plan allows 5 GB and 500 million rows read a month.
- **Render, Fly and the like.** The container, deployed as is. A Render free web service spins down after 15 minutes of inactivity, which delays the first request after a quiet night.
- **Cloudflare Workers with D1.** Does not fit the free plan. A request gets 10 ms of CPU and 50 subrequests, and each D1 query counts as one. D1 has no interactive transaction, where the API opens 46. Past 100,000 rows written in a day, every query is refused for the rest of the day. [ADR 0002](adr/0002-container-reference-target.md) had already set it aside for the cost of a second entrypoint; these limits settle it.
