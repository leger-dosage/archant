import type { IsoDate } from "../../domain/dates.ts";
import type { ServiceDeps } from "../deps.ts";

import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { createHash } from "node:crypto";

import { accounts } from "@archant/data/schema/accounts";
import { balances } from "@archant/data/schema/balances";
import { bankAccounts } from "@archant/data/schema/bank-accounts";
import { bankConnections } from "@archant/data/schema/bank-connections";
import { budgetCategories, budgets } from "@archant/data/schema/budgets";
import { categories } from "@archant/data/schema/categories";
import { entries } from "@archant/data/schema/entries";
import { goalAccounts, goals } from "@archant/data/schema/goals";
import { costBasisLocks, holdings } from "@archant/data/schema/holdings";
import { merchants } from "@archant/data/schema/merchants";
import { recurrenceRules } from "@archant/data/schema/recurrence-rules";
import {
	recurringAllocations,
	recurringMatchRejections,
	recurringOccurrences,
	recurringPriceChanges,
} from "@archant/data/schema/recurring-occurrences";
import { recurringTransactions } from "@archant/data/schema/recurring-transactions";
import { rejectedTransfers } from "@archant/data/schema/rejected-transfers";
import { ruleActions, ruleConditions, rules } from "@archant/data/schema/rules";
import { securities, securityPrices } from "@archant/data/schema/securities";
import { taggings } from "@archant/data/schema/taggings";
import { tags } from "@archant/data/schema/tags";
import { trades } from "@archant/data/schema/trades";
import { transactionAttachments } from "@archant/data/schema/transaction-attachments";
import { transactions } from "@archant/data/schema/transactions";
import { transfers } from "@archant/data/schema/transfers";

import { today } from "../../domain/dates.ts";
import { balanceWithCashOn } from "./balances.ts";
import { liveCostBasisLocks } from "./holdings.ts";
import {
	KEYS_PER_LOOKUP,
	asInflow,
	asOutflow,
	inSequence,
	notSplitParent,
	oneByOne,
} from "./shared.ts";

/**
 * Every column the archive reads, by table, under its TypeScript key (AD-23).
 * The archive holds what is listed here and nothing else: a whole row is never
 * serialised, because a column added later would then leave in it unseen, as
 * Sure's `Account#as_json` lets provider ids leave. `export.spec.ts` fails
 * when a column of a migrated database is in neither this list nor
 * `LEFT_OUT`, or in both.
 */
export const EXPORTED_COLUMNS = {
	accounts: {
		id: accounts.id,
		name: accounts.name,
		type: accounts.type,
		subtype: accounts.subtype,
		currency: accounts.currency,
		details: accounts.details,
		active: accounts.active,
		excludedFromReports: accounts.excludedFromReports,
		institutionName: accounts.institutionName,
		institutionDomain: accounts.institutionDomain,
		notes: accounts.notes,
		createdAt: accounts.createdAt,
		updatedAt: accounts.updatedAt,
	},
	balances: {
		accountId: balances.accountId,
		date: balances.date,
		balance: balances.balance,
		cash: balances.cash,
		currency: balances.currency,
	},
	categories: {
		id: categories.id,
		name: categories.name,
		color: categories.color,
		icon: categories.icon,
		parentId: categories.parentId,
		createdAt: categories.createdAt,
		updatedAt: categories.updatedAt,
	},
	tags: {
		id: tags.id,
		name: tags.name,
		color: tags.color,
		createdAt: tags.createdAt,
		updatedAt: tags.updatedAt,
	},
	merchants: {
		id: merchants.id,
		name: merchants.name,
		color: merchants.color,
		websiteUrl: merchants.websiteUrl,
		createdAt: merchants.createdAt,
		updatedAt: merchants.updatedAt,
	},
	recurring_transactions: {
		id: recurringTransactions.id,
		accountId: recurringTransactions.accountId,
		destinationAccountId: recurringTransactions.destinationAccountId,
		merchantId: recurringTransactions.merchantId,
		label: recurringTransactions.label,
		amount: recurringTransactions.amount,
		expectedAmountMin: recurringTransactions.expectedAmountMin,
		expectedAmountMax: recurringTransactions.expectedAmountMax,
		expectedAmountAvg: recurringTransactions.expectedAmountAvg,
		currency: recurringTransactions.currency,
		expectedDayOfMonth: recurringTransactions.expectedDayOfMonth,
		lastOccurrenceDate: recurringTransactions.lastOccurrenceDate,
		nextExpectedDate: recurringTransactions.nextExpectedDate,
		occurrenceCount: recurringTransactions.occurrenceCount,
		status: recurringTransactions.status,
		manual: recurringTransactions.manual,
		dedupScope: recurringTransactions.dedupScope,
		name: recurringTransactions.name,
		anchorDate: recurringTransactions.anchorDate,
		endAfterCount: recurringTransactions.endAfterCount,
		billType: recurringTransactions.billType,
		categoryId: recurringTransactions.categoryId,
		autopay: recurringTransactions.autopay,
		notes: recurringTransactions.notes,
		paymentUrl: recurringTransactions.paymentUrl,
		schedulePinnedAt: recurringTransactions.schedulePinnedAt,
		nameAliases: recurringTransactions.nameAliases,
		learnedTolerance: recurringTransactions.learnedTolerance,
		createdAt: recurringTransactions.createdAt,
		updatedAt: recurringTransactions.updatedAt,
	},
	recurrence_rules: {
		id: recurrenceRules.id,
		recurringTransactionId: recurrenceRules.recurringTransactionId,
		frequency: recurrenceRules.frequency,
		interval: recurrenceRules.interval,
		dayOfMonth: recurrenceRules.dayOfMonth,
		weekday: recurrenceRules.weekday,
		monthOfYear: recurrenceRules.monthOfYear,
		position: recurrenceRules.position,
	},
	recurring_occurrences: {
		id: recurringOccurrences.id,
		recurringTransactionId: recurringOccurrences.recurringTransactionId,
		originalDueOn: recurringOccurrences.originalDueOn,
		dueOn: recurringOccurrences.dueOn,
		currency: recurringOccurrences.currency,
		expectedAmount: recurringOccurrences.expectedAmount,
		status: recurringOccurrences.status,
		snoozedUntil: recurringOccurrences.snoozedUntil,
		closedAt: recurringOccurrences.closedAt,
		closedSource: recurringOccurrences.closedSource,
		notes: recurringOccurrences.notes,
	},
	recurring_allocations: {
		id: recurringAllocations.id,
		recurringOccurrenceId: recurringAllocations.recurringOccurrenceId,
		entryId: recurringAllocations.entryId,
		allocatedAmount: recurringAllocations.allocatedAmount,
		state: recurringAllocations.state,
		source: recurringAllocations.source,
		matchConfidence: recurringAllocations.matchConfidence,
		matchSignals: recurringAllocations.matchSignals,
		paidOn: recurringAllocations.paidOn,
	},
	recurring_match_rejections: {
		id: recurringMatchRejections.id,
		recurringTransactionId: recurringMatchRejections.recurringTransactionId,
		entryId: recurringMatchRejections.entryId,
	},
	recurring_price_changes: {
		id: recurringPriceChanges.id,
		recurringTransactionId: recurringPriceChanges.recurringTransactionId,
		effectiveOn: recurringPriceChanges.effectiveOn,
		previousAmount: recurringPriceChanges.previousAmount,
		newAmount: recurringPriceChanges.newAmount,
		currency: recurringPriceChanges.currency,
		entryId: recurringPriceChanges.entryId,
	},
	entries: {
		id: entries.id,
		accountId: entries.accountId,
		kind: entries.kind,
		valuationKind: entries.valuationKind,
		reconciliationStatus: entries.reconciliationStatus,
		date: entries.date,
		amount: entries.amount,
		currency: entries.currency,
		parentEntryId: entries.parentEntryId,
		createdAt: entries.createdAt,
		updatedAt: entries.updatedAt,
	},
	transactions: {
		entryId: transactions.entryId,
		label: transactions.label,
		notes: transactions.notes,
		reference: transactions.reference,
		excluded: transactions.excluded,
		oneTime: transactions.oneTime,
		possibleDuplicate: transactions.possibleDuplicate,
		pending: transactions.pending,
		consumedGoalId: transactions.consumedGoalId,
		lockedFields: transactions.lockedFields,
		categoryId: transactions.categoryId,
		categoryOrigin: transactions.categoryOrigin,
		merchantId: transactions.merchantId,
		investmentActivityLabel: transactions.investmentActivityLabel,
	},
	taggings: {
		transactionId: taggings.transactionId,
		tagId: taggings.tagId,
	},
	trades: {
		entryId: trades.entryId,
		securityId: trades.securityId,
		incomeKind: trades.incomeKind,
		quantity: trades.quantity,
		price: trades.price,
		fee: trades.fee,
	},
	holdings: {
		accountId: holdings.accountId,
		securityId: holdings.securityId,
		date: holdings.date,
		quantity: holdings.quantity,
		price: holdings.price,
		amount: holdings.amount,
		costBasis: holdings.costBasis,
	},
	// A cost basis the owner locked, which a `Holding` line on a day the
	// account holds the security writes as a manual one, as Sure's.
	cost_basis_locks: {
		accountId: costBasisLocks.accountId,
		securityId: costBasisLocks.securityId,
		costBasis: costBasisLocks.costBasis,
	},
	// The prices typed by hand, in prices.ndjson: the provider's are fetched again.
	security_prices: {
		securityId: securityPrices.securityId,
		date: securityPrices.date,
		price: securityPrices.price,
		currency: securityPrices.currency,
		source: securityPrices.source,
	},
	// What a `Trade` or a `Holding` line names its security by, as Sure's
	// exporter: Sure's all.ndjson has no `Security` line, which its importer
	// refuses.
	securities: {
		id: securities.id,
		isin: securities.isin,
		ticker: securities.ticker,
		mic: securities.mic,
		name: securities.name,
	},
	transaction_attachments: {
		id: transactionAttachments.id,
		transactionId: transactionAttachments.transactionId,
		filename: transactionAttachments.filename,
		contentType: transactionAttachments.contentType,
		byteSize: transactionAttachments.byteSize,
		createdAt: transactionAttachments.createdAt,
	},
	transfers: {
		id: transfers.id,
		outflowTransactionId: transfers.outflowTransactionId,
		inflowTransactionId: transfers.inflowTransactionId,
		kind: transfers.kind,
		status: transfers.status,
		notes: transfers.notes,
		createdAt: transfers.createdAt,
	},
	rejected_transfers: {
		id: rejectedTransfers.id,
		outflowTransactionId: rejectedTransfers.outflowTransactionId,
		inflowTransactionId: rejectedTransfers.inflowTransactionId,
		createdAt: rejectedTransfers.createdAt,
	},
	budgets: {
		id: budgets.id,
		month: budgets.month,
		startDate: budgets.startDate,
		endDate: budgets.endDate,
		currency: budgets.currency,
		budgetedSpending: budgets.budgetedSpending,
		expectedIncome: budgets.expectedIncome,
		createdAt: budgets.createdAt,
		updatedAt: budgets.updatedAt,
	},
	budget_categories: {
		id: budgetCategories.id,
		budgetId: budgetCategories.budgetId,
		categoryId: budgetCategories.categoryId,
		budgetedSpending: budgetCategories.budgetedSpending,
		rolloverEnabled: budgetCategories.rolloverEnabled,
		createdAt: budgetCategories.createdAt,
		updatedAt: budgetCategories.updatedAt,
	},
	goals: {
		id: goals.id,
		name: goals.name,
		targetAmount: goals.targetAmount,
		currency: goals.currency,
		targetDate: goals.targetDate,
		color: goals.color,
		icon: goals.icon,
		notes: goals.notes,
		state: goals.state,
		kind: goals.kind,
		progressBasis: goals.progressBasis,
		targetMode: goals.targetMode,
		targetMonths: goals.targetMonths,
		consumedAmount: goals.consumedAmount,
		completedAmount: goals.completedAmount,
		completedAt: goals.completedAt,
		createdAt: goals.createdAt,
		updatedAt: goals.updatedAt,
	},
	goal_accounts: {
		goalId: goalAccounts.goalId,
		accountId: goalAccounts.accountId,
		allocatedAmount: goalAccounts.allocatedAmount,
	},
	rules: {
		id: rules.id,
		name: rules.name,
		enabled: rules.enabled,
		position: rules.position,
		stopProcessing: rules.stopProcessing,
		applyImmediately: rules.applyImmediately,
		effectiveDate: rules.effectiveDate,
		createdAt: rules.createdAt,
		updatedAt: rules.updatedAt,
	},
	rule_conditions: {
		id: ruleConditions.id,
		ruleId: ruleConditions.ruleId,
		parentId: ruleConditions.parentId,
		position: ruleConditions.position,
		conditionType: ruleConditions.conditionType,
		operator: ruleConditions.operator,
		value: ruleConditions.value,
	},
	rule_actions: {
		id: ruleActions.id,
		ruleId: ruleActions.ruleId,
		position: ruleActions.position,
		actionType: ruleActions.actionType,
		value: ruleActions.value,
		replacement: ruleActions.replacement,
	},
};

const SECRETS = "Credentials, sessions or keys: nothing in the archive may let anyone sign in.";

/** Why the three columns of a sync's pending suggestion stay out. */
const POSTED_MATCH_LEFT_OUT =
	"A sync's suggestion that a pending line repeats a booked one, which Sure keeps in `extra`, a column its exporter never writes.";

/**
 * What the archive leaves out, and why: a reason per column under its
 * TypeScript key, or one for a whole table under its SQL name.
 */
export const LEFT_OUT = {
	account_shares:
		"Account permissions reference users of this instance and are kept by database backups.",
	budget_shares:
		"Personal budget permissions reference users of this instance and are kept by database backups.",
	budgets: {
		ownerId:
			"The interchange archive contains the shared budget. Personal budgets are kept by database backups.",
	},
	rules: {
		authorId:
			"The author belongs to this instance. Imported rules run with the importing user's permissions.",
	},
	__drizzle_migrations: "Drizzle's record of the migrations applied, not the household's data.",
	accounts: {
		bankAccountId: "The link to a bank connection, which is never exported.",
		ownerId: "Ownership references a user of this instance and is kept by database backups.",
	},
	api_keys: SECRETS,
	assistant_calls: "The log of what assistants did, with their client ids: not money.",
	auth_accounts: SECRETS,
	bank_accounts:
		"Provider ids and IBAN hashes: the archive holds the accounts and, as Sure's `institution_name`, their bank's name, never the bank account behind them.",
	bank_connections:
		"Encrypted bank sessions, consent state and the browser address sent to the bank, useless outside this instance; only the bank's name leaves, on its accounts' lines as Sure's `institution_name`.",
	budget_categories: {
		rolledOverAmount:
			"What the last budget write carried in, which a recategorised transaction leaves stale: the archive computes the chain again.",
	},
	entries: {
		importId: "The import that wrote the entry; imports and their raw files never leave.",
		notes:
			"A valuation's notes, which Sure's `Family::DataExporter` leaves out of its Valuation lines and its importer never reads.",
	},
	entry_keys: "Deduplication keys, meaningful to this instance only.",
	goal_deposits: "Reconciliation state tied to this ledger's entry identities.",
	goal_pledges: "Pledges have no supported interchange record. A database backup keeps them.",
	import_mappings: "A saved CSV column mapping, a setting.",
	imports: "Raw import files and their previews.",
	invitations: SECRETS,
	jwks: SECRETS,
	oauth_access_tokens: SECRETS,
	oauth_client_assertions: SECRETS,
	oauth_client_resources: SECRETS,
	oauth_clients: SECRETS,
	oauth_consents: SECRETS,
	oauth_refresh_tokens: SECRETS,
	oauth_resources: SECRETS,
	passkeys: SECRETS,
	rate_limits: "Sign-in throttling.",
	recurring_transactions: {
		labelKey: "The normalised label detection groups by, derived from the label again.",
	},
	recurring_occurrences: {
		createdAt: "Sure's `RecurringOccurrence` line carries no timestamps.",
		updatedAt: "Sure's `RecurringOccurrence` line carries no timestamps.",
	},
	recurring_allocations: {
		createdAt: "Sure's `RecurringAllocation` line carries no timestamps.",
		updatedAt: "Sure's `RecurringAllocation` line carries no timestamps.",
	},
	recurring_match_rejections: {
		createdAt: "Sure's `RecurringMatchRejection` line carries no timestamps.",
		updatedAt: "Sure's `RecurringMatchRejection` line carries no timestamps.",
	},
	recurring_price_changes: {
		createdAt: "Sure's `RecurringPriceChange` line carries no timestamps.",
		updatedAt: "Sure's `RecurringPriceChange` line carries no timestamps.",
	},
	rule_runs: "The history of rule applications, as Sure's export leaves it out.",
	securities: {
		currency: "A trade's currency is its account's, which its line carries (AD-6).",
		provider: "Where prices come from, a setting of this instance: Sure picks its own provider.",
		offline: "Fetch bookkeeping, recounted by the next fetches.",
		failedFetchCount: "Fetch bookkeeping, recounted by the next fetches.",
		firstPriceOn: "The provider's first day, which its next fetch finds again.",
		createdAt: "Sure's Trade line names a security without its timestamps.",
		updatedAt: "Sure's Trade line names a security without its timestamps.",
	},
	cost_basis_locks: {
		lockedOn:
			"The day the owner locked it, which Sure's `Holding` line does not carry: it only tells which days the lock stands on.",
	},
	security_prices: {
		provisional:
			"Fetch bookkeeping of the provider's last seven days; a typed price, the only kind exported, is never provisional.",
	},
	sessions: SECRETS,
	settings:
		"Instance settings, the saved Enable Banking credentials and « Inclure les transactions en attente » among them.",
	sign_in_failures: "Sign-in throttling.",
	sso_audit_logs: "OpenID Connect sign-in history for this instance.",
	transactions: {
		expectedTransferAccountId:
			"A rule's « Virement avec » waiting for its other side, read once by the next matching.",
		postedMatchId: POSTED_MATCH_LEFT_OUT,
		postedMatchConfidence: POSTED_MATCH_LEFT_OUT,
		postedMatchDismissed: POSTED_MATCH_LEFT_OUT,
		staleExcluded:
			"The mark of a pending line a sync excluded as stale, which Sure keeps in `extra`, a column its exporter never writes; the exclusion itself leaves.",
		extra:
			"What the bank sent beside a line, Sure's `extra`, which its exporter never writes; the next sync brings it back for the lines it reads.",
	},
	transfer_fees:
		"Which lines are a transfer's fees, which Sure's `Family::DataExporter` leaves out of its Transfer lines: each fee leaves as the transaction it is.",
	transfers: {
		idempotencyKey: "The form's key against a double submit, meaningful to this instance only.",
	},
	transaction_attachments: {
		content:
			"The file itself: the archive lists each attachment, as Sure's manifest does, without its bytes; only their checksum leaves.",
	},
	two_factors: SECRETS,
	users: SECRETS,
	verifications: SECRETS,
} satisfies Record<string, string | Record<string, string>>;

type Reader = Pick<ServiceDeps["db"], "select">;

/** Rows per keyset page of the tables that grow with history. */
const PAGE_ROWS = 2000;

/**
 * Every account, oldest first, with its balance today and that balance's cash
 * part, `null` before its opening date, and its linked bank connection's
 * name, which Sure's `Account#institution_name` falls back to; null for a
 * manual account. Both figures come from one row, as Sure's
 * `update_account_info` takes them, so their difference is the holdings' value.
 */
export async function exportedAccounts(deps: ServiceDeps) {
	const rows = await deps.db
		.select({ ...EXPORTED_COLUMNS.accounts, bankName: bankConnections.institutionName })
		.from(accounts)
		.leftJoin(bankAccounts, eq(bankAccounts.id, accounts.bankAccountId))
		.leftJoin(bankConnections, eq(bankConnections.id, bankAccounts.bankConnectionId))
		.orderBy(asc(accounts.createdAt), asc(accounts.id));
	const date = today(deps.timeZone);

	return Promise.all(
		rows.map(async (row) => ({
			...row,
			balance: await balanceWithCashOn(deps.db, row.id, date),
		})),
	);
}

/**
 * Every page `read` gives after the last row of the one before, in order,
 * until an empty one. Each is read only when the caller asks for it, so a
 * slow client holds no more than one page.
 */
async function* keysetPages<Row>(
	read: (after: Row | null) => Promise<Row[]>,
	after: Row | null = null,
): AsyncGenerator<Row[]> {
	const page = await read(after);
	const last = page.at(-1);

	if (last === undefined) {
		return;
	}

	yield page;
	yield* keysetPages(read, last);
}

/** Every stored daily balance, by account then day, `size` rows at a time, along the primary key. */
export function balancePages(db: Reader, size = PAGE_ROWS) {
	return keysetPages(async (after: { accountId: string; date: string } | null) =>
		db
			.select(EXPORTED_COLUMNS.balances)
			.from(balances)
			.where(
				after === null
					? undefined
					: sql`(${balances.accountId}, ${balances.date}) > (${after.accountId}, ${after.date})`,
			)
			.orderBy(asc(balances.accountId), asc(balances.date))
			.limit(size),
	);
}

type HoldingKey = { accountId: string; date: string; securityId: string };

/**
 * Every holding dated `from` on, with its security and its account's
 * currency, by account, day then security, `size` rows at a time, along the
 * primary key.
 */
export function holdingPages(db: Reader, from: IsoDate, size = PAGE_ROWS) {
	return keysetPages(async (after: HoldingKey | null) =>
		db
			.select({
				...EXPORTED_COLUMNS.holdings,
				currency: EXPORTED_COLUMNS.accounts.currency,
				security: EXPORTED_COLUMNS.securities,
			})
			.from(holdings)
			.innerJoin(accounts, eq(accounts.id, holdings.accountId))
			.innerJoin(securities, eq(securities.id, holdings.securityId))
			.where(
				and(
					gte(holdings.date, from),
					after === null
						? undefined
						: sql`(${holdings.accountId}, ${holdings.date}, ${holdings.securityId}) > (${after.accountId}, ${after.date}, ${after.securityId})`,
				),
			)
			.orderBy(asc(holdings.accountId), asc(holdings.date), asc(holdings.securityId))
			.limit(size),
	);
}

export function exportedCategories(db: Reader) {
	return db.select(EXPORTED_COLUMNS.categories).from(categories).orderBy(asc(categories.name));
}

export function exportedTags(db: Reader) {
	return db.select(EXPORTED_COLUMNS.tags).from(tags).orderBy(asc(tags.name));
}

export function exportedMerchants(db: Reader) {
	return db.select(EXPORTED_COLUMNS.merchants).from(merchants).orderBy(asc(merchants.name));
}

export function exportedRecurring(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.recurring_transactions)
		.from(recurringTransactions)
		.orderBy(asc(recurringTransactions.createdAt), asc(recurringTransactions.id));
}

/** Each series' rules, by series and position, as Sure's `RecurrenceRule` lines. */
export function exportedRecurrenceRules(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.recurrence_rules)
		.from(recurrenceRules)
		.innerJoin(
			recurringTransactions,
			eq(recurringTransactions.id, recurrenceRules.recurringTransactionId),
		)
		.orderBy(
			asc(recurringTransactions.createdAt),
			asc(recurringTransactions.id),
			asc(recurrenceRules.position),
		);
}

/** Every occurrence, by series then original due date, as Sure's `RecurringOccurrence` lines. */
export function exportedOccurrences(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.recurring_occurrences)
		.from(recurringOccurrences)
		.orderBy(
			asc(recurringOccurrences.recurringTransactionId),
			asc(recurringOccurrences.originalDueOn),
		);
}

/** Every payment, with its occurrence's currency, as Sure's `RecurringAllocation` lines. */
export function exportedAllocations(db: Reader) {
	return db
		.select({
			...EXPORTED_COLUMNS.recurring_allocations,
			currency: EXPORTED_COLUMNS.recurring_occurrences.currency,
		})
		.from(recurringAllocations)
		.innerJoin(
			recurringOccurrences,
			eq(recurringOccurrences.id, recurringAllocations.recurringOccurrenceId),
		)
		.orderBy(
			asc(recurringOccurrences.recurringTransactionId),
			asc(recurringOccurrences.originalDueOn),
			asc(recurringAllocations.createdAt),
			asc(recurringAllocations.id),
		);
}

/** Every price change, by series then date, as Sure's `RecurringPriceChange` lines. */
export function exportedPriceChanges(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.recurring_price_changes)
		.from(recurringPriceChanges)
		.orderBy(
			asc(recurringPriceChanges.recurringTransactionId),
			asc(recurringPriceChanges.effectiveOn),
		);
}

/** Every rejected pair, by series then transaction, as Sure's `RecurringMatchRejection` lines. */
export function exportedMatchRejections(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.recurring_match_rejections)
		.from(recurringMatchRejections)
		.orderBy(
			asc(recurringMatchRejections.recurringTransactionId),
			asc(recurringMatchRejections.entryId),
		);
}

/** The tag ids of each transaction of `ids`, sorted. */
async function tagsOf(db: Reader, ids: readonly string[]): Promise<Map<string, string[]>> {
	const found = new Map<string, string[]>();

	await inSequence(ids, KEYS_PER_LOOKUP, async (chunk) => {
		const rows = await db
			.select(EXPORTED_COLUMNS.taggings)
			.from(taggings)
			.where(inArray(taggings.transactionId, chunk))
			.orderBy(asc(taggings.tagId));

		for (const row of rows) {
			found.set(row.transactionId, [...(found.get(row.transactionId) ?? []), row.tagId]);
		}
	});

	return found;
}

/**
 * Which rows of a split a page holds: its lines and never its parent, as
 * `transactions.csv` lists them, or its parent with its lines under
 * `splitLines`, as `all.ndjson` nests them (AD-20). An unsplit transaction is
 * in both.
 */
export type SplitView = "lines" | "nested";

type PageKey = { date: string; createdAt: number; id: string };

/** The tag ids and the split lines, empty unless `nested`, of each of `rows`. */
async function withDetails<Row extends { id: string }>(
	db: Reader,
	rows: readonly Row[],
	view: SplitView,
) {
	const ids = rows.map((row) => row.id);
	const lines: Awaited<ReturnType<typeof splitLinesOf>> = [];

	if (view === "nested") {
		await inSequence(ids, KEYS_PER_LOOKUP, async (chunk) => {
			lines.push(...(await splitLinesOf(db, chunk)));
		});
	}

	const tagIds = await tagsOf(db, [...ids, ...lines.map((line) => line.id)]);
	const linesOf = new Map<string | null, ((typeof lines)[number] & { tagIds: string[] })[]>();

	for (const line of lines) {
		linesOf.set(line.parentEntryId, [
			...(linesOf.get(line.parentEntryId) ?? []),
			{ ...line, tagIds: tagIds.get(line.id) ?? [] },
		]);
	}

	return rows.map((row) => ({
		...row,
		tagIds: tagIds.get(row.id) ?? [],
		splitLines: linesOf.get(row.id) ?? [],
	}));
}

/** The split lines of `parentIds`, by creation, as Sure orders them. */
function splitLinesOf(db: Reader, parentIds: readonly string[]) {
	return db
		.select({ ...EXPORTED_COLUMNS.entries, transaction: EXPORTED_COLUMNS.transactions })
		.from(entries)
		.innerJoin(transactions, eq(transactions.entryId, entries.id))
		.where(inArray(entries.parentEntryId, [...parentIds]))
		.orderBy(asc(entries.createdAt), asc(entries.id));
}

/**
 * One page of transactions after `after`, by date then creation, each with
 * its tags, its transfer side, and its split lines as `view` says.
 */
async function transactionPage(db: Reader, view: SplitView, size: number, after: PageKey | null) {
	const page = await db
		.select({
			...EXPORTED_COLUMNS.entries,
			transaction: EXPORTED_COLUMNS.transactions,
			// `null` for a transaction outside a transfer, or on its other side.
			outflowOf: { id: asOutflow.id, kind: asOutflow.kind, status: asOutflow.status },
			inflowOf: { id: asInflow.id, kind: asInflow.kind, status: asInflow.status },
		})
		.from(entries)
		.innerJoin(transactions, eq(transactions.entryId, entries.id))
		.leftJoin(asOutflow, eq(asOutflow.outflowTransactionId, entries.id))
		.leftJoin(asInflow, eq(asInflow.inflowTransactionId, entries.id))
		.where(
			and(
				eq(entries.kind, "transaction"),
				view === "lines" ? notSplitParent : isNull(entries.parentEntryId),
				after === null
					? undefined
					: sql`(${entries.date}, ${entries.createdAt}, ${entries.id}) > (${after.date}, ${after.createdAt}, ${after.id})`,
			),
		)
		.orderBy(asc(entries.date), asc(entries.createdAt), asc(entries.id))
		.limit(size);

	return withDetails(db, page, view);
}

/** A transaction as the archive reads it. */
export type ExportedTransactionRow = Awaited<ReturnType<typeof transactionPage>>[number];

/**
 * Every transaction, by date then creation, `size` rows at a time, a split
 * as `view` says. The keyset follows `entries_kind_date`, so a page costs the
 * same at the end of a decade as at its start.
 */
export function transactionPages(db: Reader, view: SplitView, size = PAGE_ROWS) {
	return keysetPages(async (after: PageKey | null) => transactionPage(db, view, size, after));
}

const outflowEntry = alias(entries, "outflow_entry");
const inflowEntry = alias(entries, "inflow_entry");

function sideOf(side: typeof outflowEntry | typeof inflowEntry) {
	return {
		accountId: side.accountId,
		date: side.date,
		amount: side.amount,
		currency: side.currency,
	};
}

/** Every transfer, oldest first, with what Sure checks of its two sides. */
export function exportedTransfers(db: Reader) {
	return db
		.select({
			...EXPORTED_COLUMNS.transfers,
			outflow: sideOf(outflowEntry),
			inflow: sideOf(inflowEntry),
		})
		.from(transfers)
		.innerJoin(outflowEntry, eq(outflowEntry.id, transfers.outflowTransactionId))
		.innerJoin(inflowEntry, eq(inflowEntry.id, transfers.inflowTransactionId))
		.orderBy(asc(transfers.createdAt), asc(transfers.id));
}

export function exportedRejectedTransfers(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.rejected_transfers)
		.from(rejectedTransfers)
		.orderBy(asc(rejectedTransfers.createdAt), asc(rejectedTransfers.id));
}

/**
 * Every trade with its security, `null` for interest on cash, by date then
 * creation, as `transactions.csv` orders its lines. A converted trade names
 * its transaction in `parentEntryId`.
 */
export function exportedTrades(db: Reader) {
	return db
		.select({
			...EXPORTED_COLUMNS.entries,
			trade: EXPORTED_COLUMNS.trades,
			security: EXPORTED_COLUMNS.securities,
		})
		.from(trades)
		.innerJoin(entries, eq(entries.id, trades.entryId))
		.leftJoin(securities, eq(securities.id, trades.securityId))
		.orderBy(asc(entries.date), asc(entries.createdAt), asc(entries.id));
}

/**
 * Every cost basis the owner locked on a position still running, with the
 * position's last day at quantity zero or below before it, `null` when none:
 * the `Holding` lines of the days after it that hold the security carry it.
 * `lockedOn` only tells a running position from an ended one, and stays.
 */
export async function exportedCostBasisLocks(db: Reader) {
	return liveCostBasisLocks(db, null);
}

/** Every price typed by hand, with its security, by day then security. */
export function exportedTypedPrices(db: Reader) {
	return db
		.select({ ...EXPORTED_COLUMNS.security_prices, security: EXPORTED_COLUMNS.securities })
		.from(securityPrices)
		.innerJoin(securities, eq(securities.id, securityPrices.securityId))
		.where(eq(securityPrices.source, "manual"))
		.orderBy(asc(securityPrices.date), asc(securityPrices.securityId));
}

/** Every valuation, by account and day. */
export function exportedValuations(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.entries)
		.from(entries)
		.where(eq(entries.kind, "valuation"))
		.orderBy(asc(entries.accountId), asc(entries.date), asc(entries.createdAt), asc(entries.id));
}

export function exportedBudgets(db: Reader) {
	return db
		.select(EXPORTED_COLUMNS.budgets)
		.from(budgets)
		.where(isNull(budgets.ownerId))
		.orderBy(asc(budgets.month));
}

/** Every category amount of every month, with its month and that budget's currency. */
export function exportedBudgetCategories(db: Reader) {
	return db
		.select({
			...EXPORTED_COLUMNS.budget_categories,
			month: EXPORTED_COLUMNS.budgets.month,
			currency: EXPORTED_COLUMNS.budgets.currency,
		})
		.from(budgetCategories)
		.innerJoin(budgets, eq(budgets.id, budgetCategories.budgetId))
		.where(isNull(budgets.ownerId))
		.orderBy(asc(budgets.month), asc(budgetCategories.createdAt), asc(budgetCategories.id));
}

export function exportedGoals(db: Reader) {
	return db.select(EXPORTED_COLUMNS.goals).from(goals).orderBy(asc(goals.createdAt), asc(goals.id));
}

/** Every goal's links, with that goal's currency, by goal then account. */
export function exportedGoalAccounts(db: Reader) {
	return db
		.select({ ...EXPORTED_COLUMNS.goal_accounts, currency: EXPORTED_COLUMNS.goals.currency })
		.from(goalAccounts)
		.innerJoin(goals, eq(goals.id, goalAccounts.goalId))
		.orderBy(asc(goals.createdAt), asc(goalAccounts.goalId), asc(goalAccounts.accountId));
}

/** Every rule in application order, with its conditions and actions in the form's order. */
export async function exportedRules(db: Reader) {
	const [ruleRows, conditionRows, actionRows] = await Promise.all([
		db
			.select(EXPORTED_COLUMNS.rules)
			.from(rules)
			.orderBy(asc(rules.position), asc(rules.createdAt), asc(rules.id)),
		db
			.select(EXPORTED_COLUMNS.rule_conditions)
			.from(ruleConditions)
			.orderBy(asc(ruleConditions.position), asc(ruleConditions.id)),
		db
			.select(EXPORTED_COLUMNS.rule_actions)
			.from(ruleActions)
			.orderBy(asc(ruleActions.position), asc(ruleActions.id)),
	]);

	return ruleRows.map((rule) => ({
		...rule,
		conditions: conditionRows.filter((condition) => condition.ruleId === rule.id),
		actions: actionRows.filter((action) => action.ruleId === rule.id),
	}));
}

/**
 * Every attachment, without its bytes, with its transaction's account and
 * its checksum, by transaction, name and id, as Sure's manifest sorts them.
 */
export async function exportedAttachments(db: Reader) {
	const rows = await db
		.select({ ...EXPORTED_COLUMNS.transaction_attachments, accountId: entries.accountId })
		.from(transactionAttachments)
		.innerJoin(entries, eq(entries.id, transactionAttachments.transactionId))
		.orderBy(
			asc(transactionAttachments.transactionId),
			asc(transactionAttachments.filename),
			asc(transactionAttachments.id),
		);
	const listed: ((typeof rows)[number] & { checksum: string })[] = [];

	// One file at a time: a household's receipts together may not fit in memory.
	await oneByOne(rows, async (row) => {
		listed.push({ ...row, checksum: await checksumOf(db, row.id) });
	});

	return listed;
}

/**
 * Sure's `blob.checksum`: the Base64 MD5 digest of the file's bytes, which
 * Active Storage keeps from the upload. Computed here from the stored bytes,
 * so a file saved before Story 30.7 has the same as one saved after, with no
 * migration: SQLite cannot compute MD5 to backfill a column. The bytes never
 * leave.
 */
async function checksumOf(db: Reader, id: string): Promise<string> {
	const row = await db
		.select({ content: transactionAttachments.content })
		.from(transactionAttachments)
		.where(eq(transactionAttachments.id, id))
		.get();

	// Never the digest of nothing: a reader outside one snapshot can lose the row.
	if (row === undefined) {
		throw new Error("An attachment listed for the export is gone.");
	}

	return createHash("md5").update(row.content).digest("base64");
}
