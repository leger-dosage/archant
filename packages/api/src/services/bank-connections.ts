import type { BankBalance, BankConnector } from "../connectors/bank-connector.ts";
import type { BalanceContext } from "../domain/balances/balance-context.ts";
import type { ConnectionAlert } from "../domain/bank-connection-alert.ts";
import type { IsoDate } from "../domain/dates.ts";
import type { Env } from "../env.ts";
import type { ErrorCode, FieldError } from "../lib/errors.ts";
import type {
	CompleteConnectionInput,
	LinkBankAccountsInput,
	StartConnectionInput,
} from "../schemas/bank-connections.ts";
import type { BankCredentialDeps, BankSetup } from "./bank-credentials.ts";
import type { ServiceDeps } from "./deps.ts";
import type { AnyColumn } from "drizzle-orm";

import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import type { AccountSubtype, AccountType, BankAccountTarget } from "@archant/data/account-types";
import type { CurrencyCode } from "@archant/data/money";
import { DEFAULT_CURRENCY, isCurrencyCode, toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { bankAccounts } from "@archant/data/schema/bank-accounts";
import type { BankConnectionStatus } from "@archant/data/schema/bank-connections";
import { bankConnections } from "@archant/data/schema/bank-connections";
import type { Account, BankAccount } from "@archant/data/types";

import { BankProviderError } from "../connectors/bank-connector.ts";
import { balanceContext } from "../domain/balances/balance-context.ts";
import { toStoredBankBalance } from "../domain/balances/stored-balance.ts";
import { isLinkCandidate, suggestedTarget } from "../domain/bank-accounts.ts";
import { connectionAlert } from "../domain/bank-connection-alert.ts";
import { addDays, addMonths, minDate, today } from "../domain/dates.ts";
import { AppError } from "../lib/errors.ts";
import { accountIds, requireAccount } from "./account-access.ts";
import {
	assertRemovable,
	bankSetup,
	deleteStoredCredentials,
	resolveBankConnector,
} from "./bank-credentials.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { createAccount } from "./ledger/accounts.ts";
import { linkBankAccount, unlinkBankAccount } from "./ledger/bank-link.ts";

/** The value an upsert tried to insert into `column`, named from the schema. */
const excluded = (column: AnyColumn) => sql`excluded.${sql.identifier(column.name)}`;

/** Where the bank sends the browser back: a page of the interface, not an API route. */
const REDIRECT_PATH = "/settings/banks/callback";

/** How long a `state` stays valid: time enough to sign in at the bank, no more. */
const AUTHORIZATION_TTL_MS = 30 * 60 * 1000;

/** A run that crashed leaves its sync lease behind; after this long, it is free again. */
export const LEASE_MS = 10 * 60 * 1000;

/** What a bank route needs: the connector is resolved per call from these. */
export type BankConnectionDeps = BankCredentialDeps;

export type InstitutionRecord = {
	name: string;
	country: string;
	logo: string | null;
	bic: string | null;
};

/** A connection as the API returns it: no session id, no state. */
export type BankConnectionRecord = {
	id: string;
	connector: string;
	institutionName: string;
	country: string;
	status: BankConnectionStatus;
	consentExpiresAt: number | null;
	/** Epoch milliseconds of the last run where every account synced. */
	lastSyncedAt: number | null;
	/** The error code of the latest failed run, `null` once a run succeeds. */
	lastError: string | null;
	/**
	 * A run holds the lease: the interface shows it and polls until it ends,
	 * since the first visit of the day syncs after its request has answered.
	 */
	syncing: boolean;
	/** The banner the connection shows, `null` for none. */
	alert: ConnectionAlert | null;
	/** The day a bank account's first sync reads from, `null` for three months back. */
	syncStartDate: IsoDate | null;
	createdAt: number;
};

type BankEnv = Pick<
	Env,
	| "ENABLE_BANKING_APPLICATION_ID"
	| "ENABLE_BANKING_PRIVATE_KEY"
	| "ENABLE_BANKING_COUNTRY"
	| "ENCRYPTION_KEY"
	| "ENABLE_BANKING_API_URL"
	| "ENABLE_BANKING_CONSENT_DAYS"
	| "BETTER_AUTH_URL"
>;

/** The bank part of the app's dependencies, from the validated environment. */
export function bankDepsFromEnv(
	env: BankEnv,
): Pick<
	BankConnectionDeps,
	"bankCredentials" | "encryptionKey" | "bankApiUrl" | "bankConsentDays" | "redirectUrl"
> {
	const applicationId = env.ENABLE_BANKING_APPLICATION_ID;
	const privateKey = env.ENABLE_BANKING_PRIVATE_KEY;

	return {
		// `validateEnv` refuses one without the other.
		bankCredentials:
			applicationId === undefined || privateKey === undefined
				? null
				: { applicationId, privateKey, country: env.ENABLE_BANKING_COUNTRY },
		encryptionKey: env.ENCRYPTION_KEY ?? null,
		bankApiUrl: env.ENABLE_BANKING_API_URL,
		bankConsentDays: env.ENABLE_BANKING_CONSENT_DAYS,
		redirectUrl: new URL(REDIRECT_PATH, env.BETTER_AUTH_URL).toString(),
	};
}

const invalidAuthorization = () =>
	new AppError("BANK_AUTHORIZATION_INVALID", "This bank authorisation is unknown or has expired.");

/**
 * Logs a provider failure with what a log may hold (AD-14): the connection
 * id, the provider's HTTP status and error code. Anything else is rethrown
 * as is, for `app.onError`.
 */
export function logFailure(
	deps: Pick<BankConnectionDeps, "logger">,
	connectionId: string | null,
	error: unknown,
) {
	if (error instanceof BankProviderError) {
		deps.logger.warn(
			{ connectionId, code: error.code, ...error.failure },
			"bank provider request failed",
		);
	}
}

/**
 * Sure's `capture_skipped_currency_balances`: a balance in another currency
 * holding money is money the account leaves out, said with the currency kept
 * and how many, never an amount.
 */
export function logOtherCurrencies(
	deps: Pick<BankConnectionDeps, "logger">,
	ids: { connectionId: string; accountId?: string; bankAccountId?: string },
	balance: BankBalance | null,
) {
	if (balance !== null && balance.otherCurrencies > 0) {
		deps.logger.info(
			{ ...ids, currency: balance.currency, otherCurrencies: balance.otherCurrencies },
			"bank balances in other currencies left out",
		);
	}
}

function toRecord(row: typeof bankConnections.$inferSelect, now: number): BankConnectionRecord {
	return {
		id: row.id,
		connector: row.connector,
		institutionName: row.institutionName,
		country: row.country,
		status: row.status,
		consentExpiresAt: row.consentExpiresAt,
		lastSyncedAt: row.lastSyncedAt,
		lastError: row.lastError,
		syncing: row.syncStartedAt !== null && row.syncStartedAt >= now - LEASE_MS,
		alert: connectionAlert(row, now),
		syncStartDate: row.syncStartDate,
		createdAt: row.createdAt,
	};
}

const byName = new Intl.Collator("fr", { sensitivity: "base", numeric: true });

/** Sure's `select_bank`: the banks of the country saved with the credentials. */
export async function listInstitutions(deps: BankConnectionDeps): Promise<InstitutionRecord[]> {
	const { connector, country } = await resolveBankConnector(deps);

	try {
		const institutions = await connector.listInstitutions(country);

		return institutions
			.map(({ name, country: code, logo, bic }) => ({ name, country: code, logo, bic }))
			.toSorted((left, right) => byName.compare(left.name, right.name));
	} catch (error) {
		logFailure(deps, null, error);
		throw error;
	}
}

/** The bank as the provider lists it now, `undefined` once it no longer does. */
async function findInstitution(
	deps: BankConnectionDeps,
	connector: BankConnector,
	connectionId: string | null,
	country: string,
	name: string,
) {
	try {
		const institutions = await connector.listInstitutions(country);

		return institutions.find((candidate) => candidate.name === name);
	} catch (error) {
		logFailure(deps, connectionId, error);
		throw error;
	}
}

/**
 * Sure's `authorize`: reads the bank again from the provider, in the country
 * saved with the credentials, so only a listed name goes through, stores a
 * pending row keyed by a fresh `state`, with the PSU headers the bank
 * requires and the browser's `address`, and returns the bank's consent URL.
 * A failure removes the row.
 */
export async function startConnection(
	deps: BankConnectionDeps,
	input: StartConnectionInput,
	address: string | null = null,
): Promise<{ url: string }> {
	const { connector, country } = await resolveBankConnector(deps);
	const now = Date.now();

	// Abandoned attempts: the user closed the bank's page, or never came back.
	// By `updatedAt`, which the callback's claim bumps: a row claimed at minute
	// 29 is still waiting on the provider's session, and must survive.
	await deps.db
		.delete(bankConnections)
		.where(
			and(
				eq(bankConnections.status, "pending"),
				lt(bankConnections.updatedAt, now - AUTHORIZATION_TTL_MS),
			),
		);

	const institution = await findInstitution(deps, connector, null, country, input.institution);

	if (institution === undefined) {
		throw new AppError("VALIDATION_ERROR", "The request is invalid.", [
			{ path: "institution", code: "invalid_value" },
		]);
	}

	const id = randomUUID();
	const state = randomUUID();

	await deps.db.insert(bankConnections).values({
		id,
		connector: connector.id,
		institutionName: institution.name,
		country: institution.country,
		status: "pending",
		authorizationState: state,
		authorizationStartedAt: now,
		// Sure's `start_authorization` stores them before calling the provider.
		requiredPsuHeaders: institution.requiredPsuHeaders,
		psuIpAddress: address,
		createdAt: now,
		updatedAt: now,
	});

	try {
		const { url } = await connector.startAuthorization({
			institution,
			state,
			redirectUrl: deps.redirectUrl,
		});

		deps.logger.info({ connectionId: id }, "bank authorisation started");

		return { url };
	} catch (error) {
		await deps.db.delete(bankConnections).where(eq(bankConnections.id, id));
		logFailure(deps, id, error);
		throw error;
	}
}

/**
 * Sure's `reauthorize`: a new consent on the same connection, so its bank
 * accounts and the accounts they feed stay as they are. Reads the bank again
 * from the provider and stores a fresh `state` on the active row, which keeps
 * syncing on its old session until the callback succeeds, and the PSU
 * headers the bank requires now, as Sure's `start_authorization`; no
 * address, as Sure's `reauthorize` stores none. A failure clears the state
 * and leaves the connection as it was.
 */
export async function renewConnection(
	deps: BankConnectionDeps,
	connectionId: string,
): Promise<{ url: string }> {
	const { connector } = await resolveBankConnector(deps);
	const connection = await activeConnection(deps, connectionId);
	const institution = await findInstitution(
		deps,
		connector,
		connection.id,
		connection.country,
		connection.institutionName,
	);

	if (institution === undefined) {
		const error = new BankProviderError(
			"BANK_PROVIDER_ERROR",
			"The bank provider no longer lists this bank.",
			{ status: 200, providerCode: null },
		);

		logFailure(deps, connection.id, error);
		throw error;
	}

	const now = Date.now();
	const state = randomUUID();

	await deps.db
		.update(bankConnections)
		.set({
			authorizationState: state,
			authorizationStartedAt: now,
			requiredPsuHeaders: institution.requiredPsuHeaders,
			updatedAt: now,
		})
		.where(eq(bankConnections.id, connection.id));

	try {
		const { url } = await connector.startAuthorization({
			institution,
			state,
			redirectUrl: deps.redirectUrl,
		});

		deps.logger.info({ connectionId: connection.id }, "bank renewal started");

		return { url };
	} catch (error) {
		// This attempt's state only: a second renewal may have replaced it.
		await deps.db
			.update(bankConnections)
			.set({ authorizationState: null, updatedAt: Date.now() })
			.where(
				and(eq(bankConnections.id, connection.id), eq(bankConnections.authorizationState, state)),
			);
		logFailure(deps, connection.id, error);
		throw error;
	}
}

/**
 * Sure's `callback`: claims the row by its `state`, once and within 30
 * minutes of the redirect, storing the browser's `address` with the claim,
 * as Sure's refreshes `last_psu_ip` before asking for the session, then
 * trades the code for a session and stores it encrypted. No believable
 * address keeps the stored one. The row is pending for a new connection, active for a renewal,
 * whose bank accounts are refreshed on their `identification_hash`: each
 * keeps its id and the account it feeds, a new one appears unlinked, and one
 * the bank no longer lists, or sends unreadable, stays as it was, its link
 * and its last uid with it, as Sure's importer. A failure after the claim deletes a
 * pending row, since the code is single use at the provider too; an active
 * one keeps its old session, which the bank has not revoked (Sure).
 */
export async function completeConnection(
	deps: BankConnectionDeps,
	input: CompleteConnectionInput,
	address: string | null = null,
): Promise<BankConnectionRecord> {
	const { connector, encryptionKey } = await resolveBankConnector(deps);
	const now = Date.now();

	// One statement, so two posts of the same state cannot both claim it.
	const [claimed] = await deps.db
		.update(bankConnections)
		.set({
			authorizationState: null,
			...(address === null ? {} : { psuIpAddress: address }),
			updatedAt: now,
		})
		.where(
			and(
				eq(bankConnections.authorizationState, input.state),
				inArray(bankConnections.status, ["pending", "active"]),
				gte(bankConnections.authorizationStartedAt, now - AUTHORIZATION_TTL_MS),
			),
		)
		.returning({ id: bankConnections.id, status: bankConnections.status });

	if (claimed === undefined) {
		throw invalidAuthorization();
	}

	let session;

	try {
		session = await connector.completeAuthorization(input.code);
	} catch (error) {
		if (claimed.status === "pending") {
			await deps.db.delete(bankConnections).where(eq(bankConnections.id, claimed.id));
		}

		logFailure(deps, claimed.id, error);
		throw error;
	}

	const result = await deps.db.transaction(async (tx) => {
		const updatedAt = Date.now();
		const [updated] = await tx
			.update(bankConnections)
			.set({
				status: "active",
				sessionId: encrypt(encryptionKey, session.sessionId),
				consentExpiresAt: session.consentExpiresAt,
				updatedAt,
			})
			.where(eq(bankConnections.id, claimed.id))
			.returning();

		if (updated === undefined) {
			throw invalidAuthorization();
		}

		// Sure's `upsert_enable_banking_snapshot!`: an account the bank gave no
		// usable currency keeps the one its stored row already has, which a
		// linked row shares with its Archant account, else `EUR`.
		// A hash the session lists twice is one row, so it counts once.
		const unknown = [
			...new Set(
				session.accounts
					.filter((account) => account.currency === null)
					.map((account) => account.identificationHash),
			),
		];
		const stored =
			unknown.length === 0
				? []
				: await tx
						.select({
							identificationHash: bankAccounts.identificationHash,
							currency: bankAccounts.currency,
						})
						.from(bankAccounts)
						.where(
							and(
								eq(bankAccounts.bankConnectionId, updated.id),
								inArray(bankAccounts.identificationHash, unknown),
							),
						);
		const storedCurrency = new Map(stored.map((row) => [row.identificationHash, row.currency]));

		// Sure's `import_accounts_from_session`: the provider lists a
		// session's accounts only here, so they are kept with it.
		if (session.accounts.length > 0) {
			await tx
				.insert(bankAccounts)
				.values(
					session.accounts.map((account) => {
						const currency =
							account.currency ??
							storedCurrency.get(account.identificationHash) ??
							DEFAULT_CURRENCY;

						return {
							id: randomUUID(),
							bankConnectionId: updated.id,
							identificationHash: account.identificationHash,
							providerUid: account.uid,
							name: account.name,
							ibanLast4: account.ibanLast4,
							currency,
							cashAccountType: account.cashAccountType,
							// No conversion: a limit in another currency is as good as none.
							creditLimit:
								account.creditLimit?.currency === currency ? account.creditLimit.amount : null,
							createdAt: updatedAt,
							updatedAt,
						};
					}),
				)
				.onConflictDoUpdate({
					target: [bankAccounts.bankConnectionId, bankAccounts.identificationHash],
					set: {
						providerUid: excluded(bankAccounts.providerUid),
						name: excluded(bankAccounts.name),
						ibanLast4: excluded(bankAccounts.ibanLast4),
						currency: excluded(bankAccounts.currency),
						cashAccountType: excluded(bankAccounts.cashAccountType),
						creditLimit: excluded(bankAccounts.creditLimit),
						updatedAt,
					},
				});
		}

		return { updated, defaulted: unknown.length };
	});
	const row = result.updated;

	deps.logger.info(
		{
			connectionId: row.id,
			accounts: session.accounts.length,
			renewed: claimed.status === "active",
		},
		"bank connected",
	);

	// Counts only: a uid, a name or an IBAN would tie the line to an account.
	if (result.defaulted > 0) {
		deps.logger.warn(
			{ connectionId: row.id, accounts: result.defaulted },
			"bank accounts without a usable currency",
		);
	}

	if (session.dropped.count > 0) {
		deps.logger.warn(
			{ connectionId: row.id, dropped: session.dropped.count, fields: session.dropped.fields },
			"bank accounts the provider sent unreadable",
		);
	}

	return toRecord(row, Date.now());
}

/**
 * Sure's `DataCleanerJob#clean_stale_enable_banking_psu_ips`: forgets the
 * browser's address of every connection whose consent has ended, and of
 * every pending attempt older than the 30 minutes its `state` lives, since
 * no callback can claim it any more. Answers how many were cleared; the
 * address itself is never logged.
 */
export async function clearEndedPsuAddresses(
	deps: Pick<BankConnectionDeps, "db">,
	now: number,
): Promise<number> {
	const cleared = await deps.db
		.update(bankConnections)
		.set({ psuIpAddress: null })
		.where(
			and(
				isNotNull(bankConnections.psuIpAddress),
				or(
					and(
						eq(bankConnections.status, "active"),
						isNotNull(bankConnections.consentExpiresAt),
						lte(bankConnections.consentExpiresAt, now),
					),
					and(
						eq(bankConnections.status, "pending"),
						lt(bankConnections.updatedAt, now - AUTHORIZATION_TTL_MS),
					),
				),
			),
		)
		.returning({ id: bankConnections.id });

	return cleared.length;
}

/** Every open connection, oldest first. */
export async function listConnections(deps: BankConnectionDeps): Promise<BankConnectionRecord[]> {
	const rows = await deps.db
		.select()
		.from(bankConnections)
		.where(eq(bankConnections.status, "active"))
		.orderBy(asc(bankConnections.createdAt), asc(bankConnections.id));
	const now = Date.now();

	return rows.map((row) => toRecord(row, now));
}

/** A way to feed a bank account into the ledger, as the page offers it. */
type BankAccountTargetRecord = { type: AccountType; subtype: AccountSubtype | null };

/** An existing account the bank account may feed. */
type LinkCandidateRecord = {
	id: string;
	name: string;
	type: AccountType;
	subtype: AccountSubtype | null;
};

/** A bank account as the connection page shows it: no uid, no hash, never the full IBAN. */
export type BankAccountRecord = {
	id: string;
	name: string;
	ibanLast4: string | null;
	currency: string;
	/** What the bank's type suggests creating; `null` suggests skipping it. */
	suggestion: BankAccountTargetRecord | null;
	/** The account it feeds, `null` while it feeds none. */
	account: { id: string; name: string } | null;
	/** Existing accounts it may feed, by name; empty once linked. */
	candidates: LinkCandidateRecord[];
};

async function activeConnection(deps: BankConnectionDeps, connectionId: string) {
	const row = await deps.db
		.select({
			id: bankConnections.id,
			country: bankConnections.country,
			institutionName: bankConnections.institutionName,
			sessionId: bankConnections.sessionId,
			syncStartDate: bankConnections.syncStartDate,
			requiredPsuHeaders: bankConnections.requiredPsuHeaders,
			psuIpAddress: bankConnections.psuIpAddress,
		})
		.from(bankConnections)
		.where(and(eq(bankConnections.id, connectionId), eq(bankConnections.status, "active")))
		.get();

	if (row === undefined) {
		throw new AppError("NOT_FOUND", "No bank connection has this id.");
	}

	return row;
}

function candidatesFor(bankAccount: BankAccount, all: readonly Account[]): LinkCandidateRecord[] {
	return all
		.filter((account) => isLinkCandidate(account, bankAccount))
		.map(({ id, name, type, subtype }) => ({ id, name, type, subtype }))
		.toSorted((left, right) => byName.compare(left.name, right.name));
}

function targetRecord(target: BankAccountTarget | null): BankAccountTargetRecord | null {
	return target === null ? null : { type: target.type, subtype: target.subtype };
}

/**
 * Sure's `setup_accounts`: every bank account of a connection, the account
 * it feeds or, until it feeds one, the choices the page offers for it.
 */
export async function listBankAccounts(
	deps: BankConnectionDeps,
	connectionId: string,
): Promise<BankAccountRecord[]> {
	await activeConnection(deps, connectionId);

	const rows = await deps.db
		.select()
		.from(bankAccounts)
		.where(eq(bankAccounts.bankConnectionId, connectionId))
		.orderBy(asc(bankAccounts.createdAt), asc(bankAccounts.name), asc(bankAccounts.id));
	const all = await deps.db.select().from(accounts);
	const readable = await accountIds(deps);
	const writable = await accountIds(deps, "edit");
	const linked = new Map(
		all.flatMap((account) =>
			account.bankAccountId === null ? [] : [[account.bankAccountId, account] as const],
		),
	);

	return rows
		.filter((row) => {
			const account = linked.get(row.id);
			return account === undefined || readable === undefined || readable.includes(account.id);
		})
		.map((row): BankAccountRecord => {
			const account = linked.get(row.id);

			return {
				id: row.id,
				name: row.name,
				ibanLast4: row.ibanLast4,
				currency: row.currency,
				suggestion: targetRecord(suggestedTarget(row.cashAccountType)),
				account: account === undefined ? null : { id: account.id, name: account.name },
				candidates:
					account === undefined
						? candidatesFor(
								row,
								all.filter(({ id }) => writable === undefined || writable.includes(id)),
							)
						: [],
			};
		});
}

const invalidLink = (path: string): FieldError => ({ path, code: "invalid_value" });

/**
 * How far back the first sync may read, Sure's `2.years.ago`, which is also
 * the default opening date of an account a link creates.
 */
const HISTORY_MONTHS = 24;

/** A stored bank account's currency, which the connector checked on the way in. */
function currencyOf(bankAccount: BankAccount): CurrencyCode {
	if (!isCurrencyCode(bankAccount.currency)) {
		throw new Error("A bank account holds a currency the connector should have refused.");
	}

	return bankAccount.currency;
}

/**
 * Sure's `complete_account_setup` and `link_existing_account` in one post:
 * checks every link against what `listBankAccounts` offers, reads each
 * chosen bank account's balance, then creates or links them all in one
 * transaction. A refused link or a provider failure writes nothing.
 */
export async function linkBankAccounts(
	deps: BankConnectionDeps,
	connectionId: string,
	input: LinkBankAccountsInput,
): Promise<BankAccountRecord[]> {
	const { connector } = await resolveBankConnector(deps);
	const connection = await activeConnection(deps, connectionId);

	const ids = input.links.map((link) => link.bankAccountId);
	const rows = await deps.db
		.select()
		.from(bankAccounts)
		.where(and(eq(bankAccounts.bankConnectionId, connectionId), inArray(bankAccounts.id, ids)));
	const byId = new Map(rows.map((row) => [row.id, row]));
	const all = await deps.db.select().from(accounts);
	const writable = await accountIds(deps, "edit");
	const taken = new Set(all.map((account) => account.bankAccountId));
	const errors: FieldError[] = [];
	const seenBankAccounts = new Set<string>();
	const seenAccounts = new Set<string>();
	const planned: {
		link: LinkBankAccountsInput["links"][number];
		bankAccount: BankAccount;
		context: BalanceContext;
	}[] = [];

	for (const [index, link] of input.links.entries()) {
		const bankAccount = byId.get(link.bankAccountId);

		if (
			bankAccount === undefined ||
			taken.has(bankAccount.id) ||
			seenBankAccounts.has(bankAccount.id)
		) {
			errors.push(invalidLink(`links.${index}.bankAccountId`));
			continue;
		}

		seenBankAccounts.add(bankAccount.id);
		let type: AccountType;

		if (link.action === "link") {
			const target = all.find((account) => account.id === link.accountId);

			if (
				target === undefined ||
				(writable !== undefined && !writable.includes(target.id)) ||
				seenAccounts.has(target.id) ||
				!isLinkCandidate(target, bankAccount)
			) {
				errors.push(invalidLink(`links.${index}.accountId`));
				continue;
			}

			seenAccounts.add(target.id);
			type = target.type;
		} else {
			type = link.type;
		}

		planned.push({
			link,
			bankAccount,
			// No line read yet: a type listed twice is settled without bookings.
			context: balanceContext(type, bankAccount, []),
		});
	}

	const day = today(deps.timeZone);
	const { syncStartDate } = input;

	// Sure's setup screen offers two years back to today; a bank may still
	// answer with less.
	if (syncStartDate !== undefined && syncStartDate > day) {
		errors.push({ path: "syncStartDate", code: "date_in_future" });
	} else if (syncStartDate !== undefined && syncStartDate < addMonths(day, -HISTORY_MONTHS)) {
		errors.push({ path: "syncStartDate", code: "sync_start_too_early" });
	}

	if (errors.length > 0) {
		throw new AppError("VALIDATION_ERROR", "The request is invalid.", errors);
	}

	// Every balance before any write: one failure leaves the connection as it was.
	let balances: (BankBalance | null)[];

	try {
		balances = await Promise.all(
			planned.map(async ({ bankAccount, context }) => {
				// Sure's `build_psu_headers`, as on a sync's balance read.
				const balance = await connector.fetchBalance(
					bankAccount.providerUid,
					currencyOf(bankAccount),
					{ requiredHeaders: connection.requiredPsuHeaders, ipAddress: connection.psuIpAddress },
					context,
				);

				logOtherCurrencies(deps, { connectionId, bankAccountId: bankAccount.id }, balance);

				// No conversion (FR56 wants the bank's own figure): a balance in
				// another currency is as good as none.
				return balance !== null && balance.currency === bankAccount.currency ? balance : null;
			}),
		);
	} catch (error) {
		logFailure(deps, connectionId, error);
		throw error;
	}

	const firstDay = syncStartDate ?? connection.syncStartDate;
	// Sure's `OpeningBalanceManager.default_date`: two years back, or the day
	// before the first day the sync reads when that is earlier, as Sure's
	// `[oldest_entry_date - 1.day, 2.years.ago].min`.
	const openingDate =
		firstDay === null
			? addMonths(day, -HISTORY_MONTHS)
			: minDate(addMonths(day, -HISTORY_MONTHS), addDays(firstDay, -1));

	await deps.db.transaction(async (tx) => {
		const inner: ServiceDeps = { ...deps, db: tx };

		if (syncStartDate !== undefined) {
			await tx
				.update(bankConnections)
				.set({ syncStartDate, updatedAt: Date.now() })
				.where(eq(bankConnections.id, connectionId));
		}

		const write = async ({ link, bankAccount }: (typeof planned)[number], index: number) => {
			if (link.action === "link") {
				await requireAccount(inner, link.accountId, "edit");
			}
			const bankBalance = balances[index] ?? null;
			const balance = bankBalance?.amount ?? null;
			const accountId =
				link.action === "link"
					? link.accountId
					: (
							await createAccount(
								inner,
								{
									name: bankAccount.name,
									type: link.type,
									subtype: link.subtype,
									currency: currencyOf(bankAccount),
									// Sure's `create_and_sync`: the bank's balance, dated
									// `OpeningBalanceManager.default_date`, two years back.
									openingBalance:
										balance === null
											? toMinorUnits(0)
											: toStoredBankBalance({ type: link.type }, balance),
									openingDate,
								},
								{ origin: "sync" },
							)
						).id;

			await linkBankAccount(
				inner,
				accountId,
				{
					bankAccountId: bankAccount.id,
					balance,
					pendingCounted: bankBalance?.pendingCounted ?? null,
				},
				{ origin: "sync" },
			);
			// A new link starts a new window: the account it now feeds gets the
			// first sync's three months, not seven days from an earlier link.
			await tx
				.update(bankAccounts)
				.set({ lastSyncedAt: null, updatedAt: Date.now() })
				.where(eq(bankAccounts.id, bankAccount.id));
		};

		// In sequence: each ledger call opens a savepoint on this one connection.
		await planned.reduce<Promise<void>>(
			(previous, item, index) => previous.then(() => write(item, index)),
			Promise.resolve(),
		);
	});

	deps.logger.info({ connectionId, linked: planned.length }, "bank accounts linked");

	return listBankAccounts(deps, connectionId);
}

export const codeOf = (error: unknown): ErrorCode =>
	error instanceof AppError ? error.code : "INTERNAL_ERROR";

/**
 * The stored session id in clear; `null`, logged as `SESSION_UNREADABLE`
 * under `message`, when it no longer decrypts, as after an `ENCRYPTION_KEY`
 * change. Never logged itself.
 */
export function readableSessionId(
	deps: Pick<BankConnectionDeps, "logger">,
	encryptionKey: Uint8Array,
	connectionId: string,
	stored: string,
	message: string,
): string | null {
	try {
		return decrypt(encryptionKey, stored);
	} catch {
		deps.logger.warn({ connectionId, code: "SESSION_UNREADABLE" }, message);

		return null;
	}
}

/**
 * Sure's `revoke_session`, best effort: the provider may be down, or the
 * session unreadable after an `ENCRYPTION_KEY` change, and neither may keep
 * the user from disconnecting. Each is logged by its code, never with the
 * session.
 */
async function revokeSession(
	deps: BankConnectionDeps,
	connector: BankConnector,
	encryptionKey: Uint8Array,
	connection: { id: string; sessionId: string | null },
) {
	if (connection.sessionId === null) {
		return;
	}

	const sessionId = readableSessionId(
		deps,
		encryptionKey,
		connection.id,
		connection.sessionId,
		"bank session not revoked",
	);

	if (sessionId === null) {
		return;
	}

	try {
		await connector.revokeAuthorization(sessionId);
	} catch (error) {
		logFailure(deps, connection.id, error);
		deps.logger.warn(
			{ connectionId: connection.id, code: codeOf(error) },
			"bank session not revoked",
		);
	}
}

/**
 * The connector the revocation needs; `null`, logged by its code, when none
 * resolves, as after an `ENCRYPTION_KEY` change: Sure's `revoke_session`
 * returns unless a provider is configured, and the deletion goes on.
 */
async function revokingConnector(deps: BankConnectionDeps, connectionId: string) {
	try {
		return await resolveBankConnector(deps);
	} catch (error) {
		if (!(error instanceof AppError && error.code === "BANK_CONNECTOR_UNAVAILABLE")) {
			throw error;
		}

		deps.logger.warn({ connectionId, code: error.code }, "bank session not revoked");

		return null;
	}
}

/**
 * Sure's `destroy` on a connection: revokes its session at the provider,
 * turns every account it feeds into a manual one, computed forward from
 * its valuations (AD-8), then deletes the connection, its bank accounts
 * with it. Synced lines keep their keys, their connection cleared, so
 * connecting the same bank again recognises every one of them. Takes the
 * sync lease: a running sync answers `SYNC_IN_PROGRESS`.
 * Needs no connector, so a lost key never keeps a bank connected.
 */
export async function disconnectConnection(
	deps: BankConnectionDeps,
	connectionId: string,
): Promise<{ id: string; accounts: number }> {
	const connection = await activeConnection(deps, connectionId);
	const now = await takeWriteLease(deps, connection.id);

	try {
		// Sure's `revoke_session` returns before looking for a provider when
		// there is no session to revoke.
		const revocation =
			connection.sessionId === null ? null : await revokingConnector(deps, connection.id);

		if (revocation !== null) {
			await revokeSession(deps, revocation.connector, revocation.encryptionKey, connection);
		}

		// One transaction, the write lock taken up front: an account linked
		// meanwhile is unlinked too, rather than losing its link through the
		// foreign key with its bank balance left behind. A failed unlink leaves
		// the connection and every link.
		const linked = await deps.db.transaction(
			async (tx) => {
				const inner: ServiceDeps = { ...deps, db: tx };
				const rows = await tx
					.select({ id: accounts.id })
					.from(accounts)
					.innerJoin(bankAccounts, eq(bankAccounts.id, accounts.bankAccountId))
					.where(eq(bankAccounts.bankConnectionId, connection.id))
					.orderBy(asc(accounts.id));

				// In sequence: each ledger call opens a savepoint on this one connection.
				await rows.reduce<Promise<void>>(
					(previous, account) =>
						previous.then(() => unlinkBankAccount(inner, account.id, { origin: "sync" })),
					Promise.resolve(),
				);
				await tx.delete(bankConnections).where(eq(bankConnections.id, connection.id));

				return rows;
			},
			{ behavior: "immediate" },
		);

		deps.logger.info({ connectionId: connection.id, accounts: linked.length }, "bank disconnected");

		return { id: connection.id, accounts: linked.length };
	} catch (error) {
		await releaseWriteLease(deps, connection.id, now);
		throw error;
	}
}

/**
 * Sure's `unlink` on one account: it turns manual with every line and
 * valuation it holds, computed forward (AD-8), while its bank account stays
 * with the connection, which keeps syncing the others and offers it for
 * linking again. Takes the connection's sync lease, so no run writes the
 * bank's figures back onto the account while it turns manual.
 */
export async function unlinkAccount(
	deps: BankConnectionDeps,
	accountId: string,
): Promise<{ id: string }> {
	const connectionId = await feedingConnection(deps, accountId);
	const startedAt = await takeWriteLease(deps, connectionId);

	try {
		// Read again under the lease: a concurrent unlink, or a relink to another
		// connection's bank account, may have changed it since the first read.
		if ((await feedingConnection(deps, accountId)) !== connectionId) {
			throw new AppError("SYNC_IN_PROGRESS", "This account's link changed meanwhile.");
		}
		await unlinkBankAccount(deps, accountId, { origin: "user" });
	} finally {
		await releaseWriteLease(deps, connectionId, startedAt);
	}

	deps.logger.info({ connectionId, accountId }, "bank account unlinked");

	return { id: accountId };
}

/** The connection whose bank account feeds the account, refused as Sure's `ensure_linked_account`. */
async function feedingConnection(deps: BankConnectionDeps, accountId: string): Promise<string> {
	const row = await deps.db
		.select({ connectionId: bankAccounts.bankConnectionId })
		.from(accounts)
		.leftJoin(bankAccounts, eq(bankAccounts.id, accounts.bankAccountId))
		.where(eq(accounts.id, accountId))
		.get();

	if (row === undefined) {
		throw new AppError("NOT_FOUND", "No account has this id.");
	}

	if (row.connectionId === null) {
		throw new AppError("ACCOUNT_NOT_LINKED", "This account is not linked to a provider.");
	}

	return row.connectionId;
}

/**
 * Takes the connection's sync lease for a write other than a run: a running
 * sync answers `SYNC_IN_PROGRESS`.
 * Returns the time it holds it by, which `releaseWriteLease` needs.
 */
async function takeWriteLease(deps: BankConnectionDeps, connectionId: string): Promise<number> {
	const now = Date.now();
	const [leased] = await deps.db
		.update(bankConnections)
		.set({ syncStartedAt: now })
		.where(
			and(
				eq(bankConnections.id, connectionId),
				or(
					isNull(bankConnections.syncStartedAt),
					lt(bankConnections.syncStartedAt, now - LEASE_MS),
				),
			),
		)
		.returning({ id: bankConnections.id });

	if (leased === undefined) {
		throw new AppError("SYNC_IN_PROGRESS", "This bank connection is already syncing.");
	}

	return now;
}

/** Frees a lease `takeWriteLease` took, unless it expired and another run holds it now. */
async function releaseWriteLease(
	deps: BankConnectionDeps,
	connectionId: string,
	startedAt: number,
) {
	await deps.db
		.update(bankConnections)
		.set({ syncStartedAt: null })
		.where(and(eq(bankConnections.id, connectionId), eq(bankConnections.syncStartedAt, startedAt)));
}

/**
 * Sure's « Supprimer » on the Enable Banking panel, for Archant's one set of
 * credentials: every active connection is disconnected as `destroy` does
 * (session revoked, accounts kept as manual ones), attempts in flight are
 * dropped, then the stored credentials are deleted. Banks are disconnected
 * before the rows go, so each session is revoked with them. A running sync
 * refuses it before anything is disconnected; the environment's
 * credentials refuse it outright.
 */
export async function removeBankCredentials(deps: BankConnectionDeps): Promise<BankSetup> {
	assertRemovable(deps);

	const now = Date.now();
	const active = await deps.db
		.select({ id: bankConnections.id, syncStartedAt: bankConnections.syncStartedAt })
		.from(bankConnections)
		.where(eq(bankConnections.status, "active"))
		.orderBy(asc(bankConnections.createdAt));

	if (active.some((row) => row.syncStartedAt !== null && row.syncStartedAt >= now - LEASE_MS)) {
		throw new AppError("SYNC_IN_PROGRESS", "This bank connection is already syncing.");
	}

	// In sequence: each takes its connection's lease and the write lock.
	await active.reduce<Promise<unknown>>(
		(previous, row) => previous.then(() => disconnectConnection(deps, row.id)),
		Promise.resolve(),
	);
	await deps.db.transaction(
		async (tx) => {
			await tx.delete(bankConnections).where(eq(bankConnections.status, "pending"));
			await deleteStoredCredentials({ db: tx });
		},
		{ behavior: "immediate" },
	);

	deps.logger.info({ connections: active.length }, "bank credentials removed");

	return bankSetup(deps);
}
