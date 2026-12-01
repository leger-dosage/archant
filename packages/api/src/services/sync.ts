import type {
	BankBalance,
	BankConnector,
	BankStatement,
	PsuContext,
} from "../connectors/bank-connector.ts";
import type { BalanceContext } from "../domain/balances/balance-context.ts";
import type { IsoDate } from "../domain/dates.ts";
import type { ParsedStatement } from "../domain/statement.ts";
import type { ErrorCode } from "../lib/errors.ts";
import type { BankConnectionDeps } from "./bank-connections.ts";

import { and, asc, eq, gt, isNull, lt, or } from "drizzle-orm";

import { isCurrencyCode } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { bankAccounts } from "@archant/data/schema/bank-accounts";
import { bankConnections } from "@archant/data/schema/bank-connections";
import { merchants } from "@archant/data/schema/merchants";

import { BankProviderError } from "../connectors/bank-connector.ts";
import { balanceContext } from "../domain/balances/balance-context.ts";
import { postedBalance } from "../domain/balances/posted-balance.ts";
import { addDays, addMonths, daysBetween, startOfDay, today } from "../domain/dates.ts";
import { AppError } from "../lib/errors.ts";
import {
	LEASE_MS,
	codeOf,
	logFailure,
	logOtherCurrencies,
	readableSessionId,
} from "./bank-connections.ts";
import { resolveBankConnector } from "./bank-credentials.ts";
import { includesPending } from "./bank-settings.ts";
import { householdLocale } from "./household-locale.ts";
import { ingest } from "./ledger/ingest.ts";
import { cleanUpPending } from "./ledger/pending.ts";
import { runAutomaticRecurring } from "./recurring/pipeline.ts";
import { runRulesAfterSync } from "./rules.ts";

/**
 * The first window of an account never synced, when its connection names no
 * start date: Sure's `3.months.ago`, the default its setup page offers too.
 */
const FIRST_WINDOW_MONTHS = 3;

/** Each window starts this far before the last sync, for lines a bank books late. */
const OVERLAP_DAYS = 7;

/**
 * Who asked: the connection's button refuses what the cron, the schedule and
 * the first visit of the day quietly skip.
 */
type SyncTrigger = "button" | "cron" | "schedule" | "auto" | "settings";

export type SyncResult = "synced" | "failed" | "skipped" | "consent_expired";

/** A connection's sync state, as its page shows it. */
export type SyncStatus = { lastSyncedAt: number | null; lastError: string | null };

/**
 * The first day a bank account's window reads: its own last sync minus the
 * overlap or, when it never synced, its connection's start date, three
 * months back without one. Sure's `determine_sync_start_date`: a start date chosen
 * later never re-reads a synced account's past. Per bank account, not per
 * connection: an account that keeps failing would otherwise come back with a
 * gap once the others moved on. A pending entry older than the window holds
 * nothing back: no sync deletes it, as Sure's.
 */
export function windowStart(
	lastSyncedAt: number | null,
	day: IsoDate,
	timeZone: string,
	syncStartDate: IsoDate | null,
): IsoDate {
	return lastSyncedAt === null
		? (syncStartDate ?? addMonths(day, -FIRST_WINDOW_MONTHS))
		: addDays(today(timeZone, new Date(lastSyncedAt)), -OVERLAP_DAYS);
}

/**
 * The read and its balance, read apart, as the ledger takes them: the bank's
 * balance is today's, whatever day it describes, as Sure's
 * `set_current_balance` dates it (AD-18).
 */
function toParsedStatement(
	statement: BankStatement,
	balance: BankBalance | null,
	day: IsoDate,
): ParsedStatement {
	return {
		transactions: statement.transactions,
		rejected: statement.rejected,
		balance:
			balance === null ? null : { amount: balance.amount, currency: balance.currency, date: day },
	};
}

/**
 * Takes the lease in one statement, so two runs cannot both hold it: free,
 * or older than ten minutes. Only a running sync makes another wait, as
 * Sure's `syncing?` (AD-18): no time between two syncs is enforced. Taking
 * it counts as the day's attempt.
 */
async function takeLease(deps: BankConnectionDeps, connectionId: string, now: number) {
	const [taken] = await deps.db
		.update(bankConnections)
		.set({ syncStartedAt: now, syncAttemptedAt: now })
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

	return taken !== undefined;
}

/**
 * Syncs every linked bank account of the connection whose account is active,
 * one `ingest` each: a failed account rolls back alone and keeps its window.
 * A read the bank cut short after its first page is synced with the pages
 * read and its balance, as Sure's importer keeps them. The household's
 * `syncs_include_pending` is read once per run, as Sure's importer reads
 * `Setting.syncs_include_pending` before each fetch. A balance the bank
 * does not give costs the balance alone. The connection's last sync moves
 * only when every account succeeded; its last error holds the first failed
 * account's code, else `BANK_BALANCE_UNAVAILABLE` when a balance was
 * missing. The recurring pipeline runs once, after every account, and never
 * fails the sync.
 */
async function runSync(
	deps: BankConnectionDeps,
	connector: BankConnector,
	connectionId: string,
	startedAt: number,
): Promise<{ failed: number; created: number; synced: number }> {
	const day = today(deps.timeZone, new Date(startedAt));
	const connection = await deps.db
		.select({
			syncStartDate: bankConnections.syncStartDate,
			requiredPsuHeaders: bankConnections.requiredPsuHeaders,
			psuIpAddress: bankConnections.psuIpAddress,
		})
		.from(bankConnections)
		.where(eq(bankConnections.id, connectionId))
		.get();
	// Sure's `build_psu_headers` inputs, read once per run; the connector
	// decides whether they can be sent.
	const psu: PsuContext = {
		requiredHeaders: connection?.requiredPsuHeaders ?? [],
		ipAddress: connection?.psuIpAddress ?? null,
	};
	const linked = await deps.db
		.select({
			bankAccountId: bankAccounts.id,
			providerUid: bankAccounts.providerUid,
			lastSyncedAt: bankAccounts.lastSyncedAt,
			accountId: accounts.id,
			currency: accounts.currency,
			type: accounts.type,
			treatBalanceAsAvailableCredit: bankAccounts.treatBalanceAsAvailableCredit,
			creditLimit: bankAccounts.creditLimit,
		})
		.from(bankAccounts)
		.innerJoin(accounts, eq(accounts.bankAccountId, bankAccounts.id))
		// Sure's `linked_accounts_query`: an account a renewal left out is still
		// read under its last uid, and a refusal fails the run as Sure's syncer
		// does, rather than letting the account stop without a word.
		.where(and(eq(bankAccounts.bankConnectionId, connectionId), eq(accounts.active, true)))
		.orderBy(asc(bankAccounts.createdAt), asc(bankAccounts.id));
	const includePending = await includesPending(deps);
	const errors: ErrorCode[] = [];
	let created = 0;
	let balanceMissing = false;

	/**
	 * The balance after a complete read, in the account's currency when the
	 * bank lists several; `null`, logged by its code, when the bank fails it.
	 * Anything else is no answer from the bank and fails the account.
	 */
	const readBalance = async (
		uid: string,
		accountId: string,
		currency: string,
		context: BalanceContext,
	): Promise<BankBalance | null> => {
		try {
			const balance = await connector.fetchBalance(
				uid,
				isCurrencyCode(currency) ? currency : null,
				psu,
				context,
			);

			logOtherCurrencies(deps, { connectionId, accountId }, balance);

			return balance;
		} catch (error) {
			if (!(error instanceof BankProviderError)) {
				throw error;
			}

			balanceMissing = true;
			logFailure(deps, connectionId, error);
			deps.logger.warn(
				{ connectionId, accountId, code: codeOf(error) },
				"bank account balance unavailable",
			);

			return null;
		}
	};

	// In sequence: every ingest takes the write lock, and a bank reads one
	// account at a time anyway.
	await linked.reduce<Promise<void>>(async (previous, item) => {
		await previous;

		try {
			const since = windowStart(
				item.lastSyncedAt,
				day,
				deps.timeZone,
				connection?.syncStartDate ?? null,
			);
			// Read again for each account, as Sure's `known_merchant_names` per
			// account batch: the account before may have created some. The order
			// decides between two names of the same length a line holds: the
			// first listed wins, as Sure's `max_by`.
			const knownMerchants = (
				await deps.db
					.select({ name: merchants.name })
					.from(merchants)
					.orderBy(asc(merchants.createdAt), asc(merchants.id))
			).map(({ name }) => name);
			const statement = await connector.fetchStatement(
				item.providerUid,
				since,
				day,
				knownMerchants,
				includePending,
				psu,
				await householdLocale(deps.db),
			);
			const { cutShort } = statement;

			if (statement.from !== since) {
				deps.logger.info(
					{ connectionId, accountId: item.accountId, windowDays: daysBetween(statement.from, day) },
					"bank account window shortened",
				);
			}

			const balance = await readBalance(
				item.providerUid,
				item.accountId,
				item.currency,
				balanceContext(
					item.type,
					item,
					statement.transactions.flatMap(({ externalId, date, pending }) =>
						externalId === null || pending ? [] : [{ reference: externalId, date }],
					),
				),
			);
			const posted =
				balance === null
					? null
					: {
							...balance,
							...postedBalance(item, balance, statement.pending, statement.pendingComplete),
						};
			// Read before `ingest`, so the lines and the anchor commit together.
			const result = await ingest(
				deps,
				item.accountId,
				toParsedStatement(statement, posted, day),
				{ connectionId, pendingTotal: posted?.pendingTotal ?? null },
				{ origin: "sync" },
			);

			created += result.created.length;

			// Error, not warn, as Sure's: the unread pages are lines lost for any
			// bank this happens to, not only Trade Republic's rejected key.
			if (cutShort !== null) {
				deps.logger.error(
					{
						connectionId,
						accountId: item.accountId,
						code: cutShort.providerCode,
						status: cutShort.status,
						lines: statement.transactions.length,
					},
					"bank account read cut short",
				);
			}

			await deps.db
				.update(bankAccounts)
				.set({ lastSyncedAt: startedAt })
				.where(eq(bankAccounts.id, item.bankAccountId));
			deps.logger.info(
				{
					connectionId,
					accountId: item.accountId,
					created: result.created.length,
					matched: result.groups.matched.length,
					present: result.groups.present.length,
					duplicates: result.groups.duplicates.length,
					rejected: result.rejected.length,
				},
				"bank account synced",
			);

			// After the lines only, as Sure skips it when the batch raised; a
			// failure is logged and the account stays synced, as Sure's rescue.
			try {
				const cleaned = await cleanUpPending(deps, item.accountId, connectionId, day);

				if (cleaned.reconciled + cleaned.suggested + cleaned.stale > 0) {
					deps.logger.info(
						{ connectionId, accountId: item.accountId, ...cleaned },
						"bank account pending cleaned up",
					);
				}
			} catch (error) {
				deps.logger.error(
					{ connectionId, accountId: item.accountId, code: codeOf(error) },
					"bank account pending cleanup failed",
				);
			}
		} catch (error) {
			const code = codeOf(error);

			errors.push(code);
			logFailure(deps, connectionId, error);
			deps.logger.warn(
				{ connectionId, accountId: item.accountId, code },
				"bank account sync failed",
			);
		}
	}, Promise.resolve());

	const [firstError] = errors;

	// Nothing linked is a clean run, as Sure's item sync completes with no
	// account to read: stamped, so no stopped-sync banner shows on it.
	await deps.db
		.update(bankConnections)
		.set(
			firstError === undefined
				? {
						lastSyncedAt: startedAt,
						lastError: balanceMissing ? "BANK_BALANCE_UNAVAILABLE" : null,
						updatedAt: Date.now(),
					}
				: { lastError: firstError, updatedAt: Date.now() },
		)
		.where(eq(bankConnections.id, connectionId));

	if (linked.length > errors.length) {
		try {
			await runAutomaticRecurring(deps);
		} catch (error) {
			// The code only: an unexpected error's message may embed bound amounts.
			deps.logger.error({ connectionId, code: codeOf(error) }, "recurring detection failed");
		}
	}

	return { failed: errors.length, created, synced: linked.length - errors.length };
}

type Connection = { id: string; consentExpiresAt: number | null };

/** The connector and the key its connection's session id is decrypted with. */
type Bank = { connector: BankConnector; encryptionKey: Uint8Array };

/** What Sure's `fetch_session_data` may answer for a session, besides a valid one. */
const REFUSED_SESSION = new Set([401, 404]);

/**
 * Sure's `fetch_session_data`, before any account is read: the session as
 * the provider holds it. A valid one updates the stored consent end when it
 * names one that moved, and answers `null`. A 401 or a 404, or a stored session id that no
 * longer decrypts, which only a renewal replaces, ends the consent now, as
 * Sure's `requires_update`: every reader then asks for a reconnection.
 * Any other failure is the run's error, and no account is read.
 */
async function readSession(
	deps: BankConnectionDeps,
	{ connector, encryptionKey }: Bank,
	connectionId: string,
	startedAt: number,
): Promise<"consent_expired" | "failed" | null> {
	const stored = await deps.db
		.select({
			sessionId: bankConnections.sessionId,
			consentExpiresAt: bankConnections.consentExpiresAt,
		})
		.from(bankConnections)
		.where(eq(bankConnections.id, connectionId))
		.get();
	const sessionId =
		stored?.sessionId === null || stored?.sessionId === undefined
			? null
			: readableSessionId(
					deps,
					encryptionKey,
					connectionId,
					stored.sessionId,
					"bank session unreadable",
				);

	if (sessionId !== null) {
		let session: { consentExpiresAt: number | null } | null;

		// The provider call alone: a local write failing below is no provider answer.
		try {
			session = await connector.readSession(sessionId);
		} catch (error) {
			logFailure(deps, connectionId, error);

			if (!(error instanceof BankProviderError && REFUSED_SESSION.has(error.failure.status ?? 0))) {
				const code = codeOf(error);

				await deps.db
					.update(bankConnections)
					.set({ lastError: code, updatedAt: Date.now() })
					.where(eq(bankConnections.id, connectionId));
				deps.logger.warn({ connectionId, code }, "bank session read failed");

				return "failed";
			}

			session = null;
		}

		if (session !== null) {
			const { consentExpiresAt } = session;

			// No end in the answer keeps the stored one, as Sure's `reconcile_session_expiry!`.
			if (consentExpiresAt !== null && consentExpiresAt !== stored?.consentExpiresAt) {
				await deps.db
					.update(bankConnections)
					.set({ consentExpiresAt, updatedAt: Date.now() })
					.where(eq(bankConnections.id, connectionId));
			}

			return null;
		}
	}

	await deps.db
		.update(bankConnections)
		.set({ consentExpiresAt: startedAt, lastError: "CONSENT_EXPIRED", updatedAt: Date.now() })
		.where(eq(bankConnections.id, connectionId));
	deps.logger.info({ connectionId, code: "CONSENT_EXPIRED" }, "bank consent revoked");

	return "consent_expired";
}

/**
 * The run of a connection whose lease was taken at `startedAt`, released
 * here: the session first, then every account.
 */
async function runLeased(
	deps: BankConnectionDeps,
	bank: Bank,
	connectionId: string,
	startedAt: number,
	trigger: SyncTrigger,
): Promise<Outcome> {
	try {
		const stopped = await readSession(deps, bank, connectionId, startedAt);

		if (stopped !== null) {
			deps.logger.info(
				{ connectionId, trigger, result: stopped, durationMs: Date.now() - startedAt },
				"bank connection not synced",
			);

			return { result: stopped, synced: 0 };
		}

		const outcome = await runSync(deps, bank.connector, connectionId, startedAt);

		deps.logger.info(
			{ connectionId, trigger, ...outcome, durationMs: Date.now() - startedAt },
			"bank connection synced",
		);

		return { result: outcome.failed === 0 ? "synced" : "failed", synced: outcome.synced };
	} finally {
		// Only this run's lease: a run that outlived it may have lost it to another.
		await deps.db
			.update(bankConnections)
			.set({ syncStartedAt: null })
			.where(
				and(eq(bankConnections.id, connectionId), eq(bankConnections.syncStartedAt, startedAt)),
			);
	}
}

/** A run's result, and how many of its accounts it read. */
type Outcome = { result: SyncResult; synced: number };

/**
 * Sure's `Family::Syncer#perform_post_sync` once the household's sync ends:
 * every enabled rule over the history, when a run read at least one account.
 */
async function afterSyncs(deps: BankConnectionDeps, synced: number): Promise<void> {
	if (synced > 0) {
		await runRulesAfterSync(deps);
	}
}

const consentExpired = () =>
	new AppError("CONSENT_EXPIRED", "This bank connection's consent has expired.");

/**
 * One connection's sync, lease taken and released here. The button refuses a
 * held lease with `SYNC_IN_PROGRESS`; the cron and the schedule skip it. An
 * ended consent reads nothing and writes nothing, and a session the provider
 * refuses ends it: the button answers `CONSENT_EXPIRED`, the cron reports it.
 */
async function syncOne(
	deps: BankConnectionDeps,
	bank: Bank,
	connection: Connection,
	trigger: SyncTrigger,
): Promise<Outcome> {
	const startedAt = Date.now();

	// Nothing to read without consent, and nothing deleted: a renewal picks
	// the connection up where it stopped.
	if (connection.consentExpiresAt !== null && connection.consentExpiresAt <= startedAt) {
		deps.logger.info(
			{ connectionId: connection.id, trigger, code: "CONSENT_EXPIRED" },
			"bank sync skipped",
		);

		if (trigger === "button") {
			throw consentExpired();
		}

		return { result: "consent_expired", synced: 0 };
	}

	if (!(await takeLease(deps, connection.id, startedAt))) {
		const error = new AppError("SYNC_IN_PROGRESS", "This bank connection is already syncing.");

		deps.logger.info(
			{ connectionId: connection.id, trigger, code: error.code },
			"bank sync skipped",
		);

		if (trigger === "button") {
			throw error;
		}

		return { result: "skipped", synced: 0 };
	}

	const outcome = await runLeased(deps, bank, connection.id, startedAt, trigger);

	if (outcome.result === "consent_expired" && trigger === "button") {
		throw consentExpired();
	}

	return outcome;
}

const connectionColumns = {
	id: bankConnections.id,
	consentExpiresAt: bankConnections.consentExpiresAt,
};

/**
 * The connection's « Synchroniser » button: syncs it now and answers its
 * state. `NOT_FOUND` for a connection that is not active.
 */
export async function syncConnection(
	deps: BankConnectionDeps,
	connectionId: string,
): Promise<SyncStatus> {
	const bank = await resolveBankConnector(deps);

	const connection = await deps.db
		.select(connectionColumns)
		.from(bankConnections)
		.where(and(eq(bankConnections.id, connectionId), eq(bankConnections.status, "active")))
		.get();

	if (connection === undefined) {
		throw new AppError("NOT_FOUND", "No bank connection has this id.");
	}

	const { synced } = await syncOne(deps, bank, connection, "button");
	await afterSyncs(deps, synced);

	const status = await deps.db
		.select({ lastSyncedAt: bankConnections.lastSyncedAt, lastError: bankConnections.lastError })
		.from(bankConnections)
		.where(eq(bankConnections.id, connectionId))
		.get();

	return status ?? { lastSyncedAt: null, lastError: null };
}

/**
 * The scheduled sync, from `POST /api/sync` or the daily schedule: every
 * active connection in turn, oldest first. A connection that fails never
 * stops the next one.
 */
export async function syncAll(
	deps: BankConnectionDeps,
	trigger: "cron" | "schedule" = "cron",
): Promise<{ id: string; result: SyncResult }[]> {
	// Once for the whole run: every connection syncs under the same credentials.
	const bank = await resolveBankConnector(deps);

	const connections = await deps.db
		.select(connectionColumns)
		.from(bankConnections)
		.where(eq(bankConnections.status, "active"))
		.orderBy(asc(bankConnections.createdAt), asc(bankConnections.id));
	const results: { id: string; result: SyncResult }[] = [];
	let synced = 0;

	await connections.reduce<Promise<void>>(async (previous, connection) => {
		await previous;

		try {
			const outcome = await syncOne(deps, bank, connection, trigger);

			synced += outcome.synced;
			results.push({ id: connection.id, result: outcome.result });
		} catch (error) {
			deps.logger.error({ connectionId: connection.id, code: codeOf(error) }, "bank sync failed");
			results.push({ id: connection.id, result: "failed" });
		}
	}, Promise.resolve());

	await afterSyncs(deps, synced);

	return results;
}

/** The first visit's leases, and the run that syncs them once the request has answered. */
export type DailySync = {
	/** The connections whose lease this visit took, oldest first. */
	leased: string[];
	/** Syncs them one after another; never rejects, each failure is logged. */
	run: () => Promise<void>;
};

const NOTHING_TO_SYNC: DailySync = { leased: [], run: async () => {} };

/**
 * Sure's `AutoSync`: the first authenticated request of the day, in the
 * app's zone, syncs each active connection with an unexpired consent and no
 * attempt since that day's midnight. Only the selection and the leases are
 * awaited, local writes; the bank is read by `run`, which the caller starts
 * once it has answered. A lease held by a running sync is skipped without a
 * word, as the cron skips it. Nothing is selected while the bank
 * connector is unconfigured.
 */
export async function startDailySync(deps: BankConnectionDeps): Promise<DailySync> {
	// No key, no connector: every request of an install without a bank ends here.
	if (deps.encryptionKey === null) {
		return NOTHING_TO_SYNC;
	}

	const now = Date.now();
	const due = await deps.db
		.select({ id: bankConnections.id })
		.from(bankConnections)
		.where(
			and(
				eq(bankConnections.status, "active"),
				or(isNull(bankConnections.consentExpiresAt), gt(bankConnections.consentExpiresAt, now)),
				or(
					isNull(bankConnections.syncAttemptedAt),
					lt(bankConnections.syncAttemptedAt, startOfDay(deps.timeZone, now)),
				),
			),
		)
		.orderBy(asc(bankConnections.createdAt), asc(bankConnections.id));

	if (due.length === 0) {
		return NOTHING_TO_SYNC;
	}

	let bank: Bank;

	try {
		bank = await resolveBankConnector(deps);
	} catch (error) {
		if (error instanceof AppError && error.code === "BANK_CONNECTOR_UNAVAILABLE") {
			return NOTHING_TO_SYNC;
		}

		throw error;
	}

	return leaseAll(
		deps,
		bank,
		due.map(({ id }) => id),
		now,
		"auto",
	);
}

/**
 * Takes the lease of each connection it can, quietly skipping one held, and
 * returns the run that syncs those it took.
 */
async function leaseAll(
	deps: BankConnectionDeps,
	bank: Bank,
	ids: readonly string[],
	now: number,
	trigger: SyncTrigger,
): Promise<DailySync> {
	// In turn: each `takeLease` is one statement, so of two requests racing
	// here only one holds any given connection.
	const leased = await ids.reduce<Promise<string[]>>(async (previous, id) => {
		const taken = await previous;

		return (await takeLease(deps, id, now)) ? [...taken, id] : taken;
	}, Promise.resolve([]));

	return {
		leased,
		run: async () => {
			// One after another, as `syncAll` runs them.
			const synced = await leased.reduce<Promise<number>>(async (previous, connectionId) => {
				const before = await previous;

				try {
					return before + (await runLeased(deps, bank, connectionId, now, trigger)).synced;
				} catch (error) {
					deps.logger.error({ connectionId, code: codeOf(error) }, "bank sync failed");

					return before;
				}
			}, Promise.resolve(0));

			await afterSyncs(deps, synced);
		},
	};
}

/**
 * Sure's `sync_later` after a setting that changes how a connection's
 * balances read: its lease taken now, the bank read by `run`, which the
 * caller starts once it has answered. Skipped without a word, as the daily sync skips
 * it, when the connection is not active, its consent has ended, its lease is
 * held, or no connector is set up.
 */
export async function startConnectionSync(
	deps: BankConnectionDeps,
	connectionId: string,
): Promise<DailySync> {
	if (deps.encryptionKey === null) {
		return NOTHING_TO_SYNC;
	}

	const now = Date.now();
	const connection = await deps.db
		.select({ id: bankConnections.id })
		.from(bankConnections)
		.where(
			and(
				eq(bankConnections.id, connectionId),
				eq(bankConnections.status, "active"),
				or(isNull(bankConnections.consentExpiresAt), gt(bankConnections.consentExpiresAt, now)),
			),
		)
		.get();

	if (connection === undefined) {
		return NOTHING_TO_SYNC;
	}

	let bank: Bank;

	try {
		bank = await resolveBankConnector(deps);
	} catch (error) {
		if (error instanceof AppError && error.code === "BANK_CONNECTOR_UNAVAILABLE") {
			return NOTHING_TO_SYNC;
		}

		throw error;
	}

	return leaseAll(deps, bank, [connection.id], now, "settings");
}
