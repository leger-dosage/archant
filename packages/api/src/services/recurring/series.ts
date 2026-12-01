import type { IsoDate } from "../../domain/dates.ts";
import type { Classification } from "../../domain/recurring/classifier.ts";
import type { Frequency } from "../../domain/recurring/frequency.ts";
import type { TransferSide } from "../../domain/recurring/identifier.ts";
import type { RecurrenceRule } from "../../domain/recurring/schedule.ts";
import type { StoredSeries } from "../../domain/recurring/series.ts";
import type { RecurringView } from "../../schemas/recurring.ts";
import type { ServiceDeps } from "../deps.ts";
import type { Transaction } from "../ledger/shared.ts";
import type { CurrentOccurrence } from "./occurrences.ts";
import type { SQL } from "drizzle-orm";

import { and, asc, between, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import type { AccountType } from "@archant/data/account-types";
import { holdsSecurities } from "@archant/data/account-types";
import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import type { BillType } from "@archant/data/recurring";
import { accounts } from "@archant/data/schema/accounts";
import { merchants } from "@archant/data/schema/merchants";
import {
	recurringAllocations,
	recurringOccurrences,
} from "@archant/data/schema/recurring-occurrences";
import type { RecurringStatus } from "@archant/data/schema/recurring-transactions";
import { recurringTransactions } from "@archant/data/schema/recurring-transactions";

import { direction } from "../../domain/cash-flow.ts";
import { addDays, addMonths, today } from "../../domain/dates.ts";
import { classify } from "../../domain/recurring/classifier.ts";
import { detectFrequency, onceDateOf } from "../../domain/recurring/frequency.ts";
import {
	claimOf,
	detectRecurring as detectPatterns,
	seriesKeyOf,
} from "../../domain/recurring/identifier.ts";
import { monthlyOn } from "../../domain/recurring/schedule.ts";
import {
	MANUAL_LOOKBACK_MONTHS,
	cleanerSteps,
	currentNextDate,
	isKept,
	nextDateFrom,
	nextExpectedDate,
	refreshSeries,
	syncMonthlyRuleDay,
} from "../../domain/recurring/series.ts";
import { AppError } from "../../lib/errors.ts";
import { accountIdFilter, limitedEditableAccounts, requireEntry } from "../account-access.ts";
import { findTransaction } from "../ledger/queries.ts";
import { transferDestinations } from "../ledger/recurring.ts";
import { ruleCandidates } from "../ledger/rule-plans.ts";
import { recurringProcessingScope, recurringScope, requireSeries } from "./access.ts";
import { backfillOccurrences, currentOccurrences, regenerateFuture } from "./occurrences.ts";
import { insertRules, replaceRules, rulesBySeries } from "./rules.ts";

export type DetectionResult = { detected: number };

export type CleanupResult = { inactive: number };

/** A stored pattern as the page lists it, with its account's and merchant's names. */
export type RecurringRecord = {
	id: string;
	/** `null`, with its name and type, for a series paid from any account. */
	accountId: string | null;
	accountName: string | null;
	accountType: AccountType | null;
	/** Set for a recurring transfer, Sure's `destination_account`: the account its payments go into. */
	destinationAccountId: string | null;
	destinationAccountName: string | null;
	destinationAccountType: AccountType | null;
	merchantId: string | null;
	merchantName: string | null;
	label: string;
	amount: MinorUnits;
	/** Signed like `amount`: for an expense the minimum is the largest magnitude. */
	expectedAmountMin: MinorUnits | null;
	expectedAmountMax: MinorUnits | null;
	currency: string;
	expectedDayOfMonth: number;
	lastOccurrenceDate: IsoDate;
	nextExpectedDate: IsoDate;
	occurrenceCount: number;
	status: RecurringStatus;
	manual: boolean;
	/** What the owner calls it; the interface shows it before the merchant or the label. */
	name: string | null;
	billType: BillType;
	categoryId: string | null;
	autopay: boolean;
	notes: string | null;
	paymentUrl: string | null;
	anchorDate: IsoDate | null;
	endAfterCount: number | null;
	/** Never empty, by position. */
	rules: RecurrenceRule[];
	/** The rules as the frequency picker reads them. */
	frequency: Frequency;
	/** The earliest open occurrence, else the latest; `null` before the first. */
	currentOccurrence: CurrentOccurrence | null;
};

// Twenty-eight columns a row: 500 rows bind 14 000 parameters, below SQLite's
// cap of 32 766.
const ROWS_PER_INSERT = 500;
const IDS_PER_UPDATE = 500;

export const notFound = (what: string) => new AppError("NOT_FOUND", `No ${what} has this id.`);

export const invalid = (path: string, code = "invalid_value") =>
	new AppError("VALIDATION_ERROR", "The request is invalid.", [{ path, code }]);

/**
 * The statuses each target can be reached from by the user. Nothing returns a
 * series to `suggested`: only detection writes it.
 */
const ALLOWED_FROM: Record<RecurringStatus, readonly RecurringStatus[]> = {
	suggested: [],
	active: ["suggested", "inactive", "ended"],
	inactive: ["active"],
	ended: ["suggested"],
};

/** Runs `step` on each item strictly in sequence, inside the caller's transaction. */
async function oneByOne<Item>(
	items: readonly Item[],
	step: (item: Item) => Promise<unknown>,
): Promise<void> {
	await items.reduce<Promise<unknown>>(
		(pending, item) => pending.then(() => step(item)),
		Promise.resolve(),
	);
}

function chunks<Item>(items: readonly Item[], size: number): Item[][] {
	return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
		items.slice(index * size, (index + 1) * size),
	);
}

export const nullableMinor = (amount: number | null) =>
	amount === null ? null : toMinorUnits(amount);

/** Every stored series, as the passes around detection read them. */
async function loadSeries(
	tx: Pick<Transaction, "select">,
	scope?: SQL,
): Promise<(StoredSeries & { billType: BillType })[]> {
	const rows = await tx
		.select({
			id: recurringTransactions.id,
			accountId: recurringTransactions.accountId,
			destinationAccountId: recurringTransactions.destinationAccountId,
			merchantId: recurringTransactions.merchantId,
			labelKey: recurringTransactions.labelKey,
			label: recurringTransactions.label,
			amount: recurringTransactions.amount,
			expectedAmountMin: recurringTransactions.expectedAmountMin,
			expectedAmountMax: recurringTransactions.expectedAmountMax,
			expectedAmountAvg: recurringTransactions.expectedAmountAvg,
			currency: recurringTransactions.currency,
			status: recurringTransactions.status,
			manual: recurringTransactions.manual,
			dedupScope: recurringTransactions.dedupScope,
			expectedDayOfMonth: recurringTransactions.expectedDayOfMonth,
			lastOccurrenceDate: recurringTransactions.lastOccurrenceDate,
			nextExpectedDate: recurringTransactions.nextExpectedDate,
			occurrenceCount: recurringTransactions.occurrenceCount,
			anchorDate: recurringTransactions.anchorDate,
			endAfterCount: recurringTransactions.endAfterCount,
			billType: recurringTransactions.billType,
			schedulePinnedAt: recurringTransactions.schedulePinnedAt,
		})
		.from(recurringTransactions)
		.where(scope)
		.orderBy(asc(recurringTransactions.createdAt), asc(recurringTransactions.id));
	const rules = await rulesBySeries(tx);

	return rows.map((row) => ({
		...row,
		rules: rules.get(row.id) ?? [monthlyOn(row.expectedDayOfMonth)],
		amount: toMinorUnits(row.amount),
		expectedAmountMin: nullableMinor(row.expectedAmountMin),
		expectedAmountMax: nullableMinor(row.expectedAmountMax),
		expectedAmountAvg: nullableMinor(row.expectedAmountAvg),
	}));
}

/** A transaction as detection reads it, with its id and category. */
type Candidate = Omit<Awaited<ReturnType<typeof ruleCandidates>>[number], "transfer"> & {
	transfer: TransferSide | null;
};

/**
 * Six months of transactions, split parents left out for their children, every
 * account read as Sure's identifier does. `detectable` also leaves out the
 * investment and crypto accounts, whose dividends and contributions recur
 * without being bills, as Sure's `NON_BILLABLE_ACCOUNTABLE_TYPES`. `creditCards` are the
 * accounts the classifier reads a flat charge on. A transfer's outflow carries
 * the account it pays into, which a recurring transfer reads.
 */
export async function loadCandidates(
	tx: Pick<Transaction, "select">,
	day: IsoDate,
	accountIds?: readonly string[],
): Promise<{ candidates: Candidate[]; detectable: Candidate[]; creditCards: Set<string> }> {
	const from = addMonths(day, -MANUAL_LOOKBACK_MONTHS);
	const rows = await ruleCandidates(tx, from, {
		activeAccountsOnly: false,
		accountFilter: accountIdFilter(accounts.id, accountIds),
	});
	const destinations = await transferDestinations(tx, from, accountIds);
	const candidates = rows.map((row): Candidate => ({
		...row,
		transfer:
			row.transfer === null
				? null
				: { ...row.transfer, intoAccountId: destinations.get(row.id) ?? null },
	}));
	const types = await tx.select({ id: accounts.id, type: accounts.type }).from(accounts);
	const of = (keep: (type: AccountType) => boolean) =>
		new Set(types.filter((account) => keep(account.type)).map((account) => account.id));
	const holdingSecurities = of(holdsSecurities);

	return {
		candidates,
		detectable: candidates.filter((candidate) => !holdingSecurities.has(candidate.accountId)),
		creditCards: of((type) => type === "credit_card"),
	};
}

/** Every merchant's name by id, for what the classifier and the candidates read. */
export async function merchantNames(db: Pick<Transaction, "select">): Promise<Map<string, string>> {
	const rows = await db.select({ id: merchants.id, name: merchants.name }).from(merchants);

	return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * Applies Sure's `Cleaner` to `stored`: stale active series become inactive
 * and lose their future occurrences, as any status change. Returns how many
 * became inactive.
 */
async function clean(
	tx: Transaction,
	stored: readonly StoredSeries[],
	candidates: readonly Candidate[],
	day: IsoDate,
	now: number,
): Promise<number> {
	const claims = await tx
		.select({
			entryId: sql<string>`${recurringAllocations.entryId}`,
			seriesId: recurringOccurrences.recurringTransactionId,
		})
		.from(recurringAllocations)
		.innerJoin(
			recurringOccurrences,
			eq(recurringOccurrences.id, recurringAllocations.recurringOccurrenceId),
		)
		.where(
			and(eq(recurringAllocations.state, "confirmed"), isNotNull(recurringAllocations.entryId)),
		);
	const steps = cleanerSteps(
		stored,
		candidates,
		day,
		claims.reduce((owners, claim) => {
			owners.set(claim.entryId, (owners.get(claim.entryId) ?? new Set()).add(claim.seriesId));

			return owners;
		}, new Map<string, Set<string>>()),
	);

	await oneByOne(chunks(steps.inactive, IDS_PER_UPDATE), (ids) =>
		tx
			.update(recurringTransactions)
			.set({ status: "inactive", updatedAt: now })
			.where(inArray(recurringTransactions.id, ids)),
	);
	await regenerateFuture(tx, steps.inactive, day);

	return steps.inactive.length;
}

/**
 * Sure's `RecurringTransaction::Identifier` at `14638a701` run over the last
 * three months. A series never changes key: rows renamed
 * or given a merchant form a pattern of their new key, which claims a series of
 * that key or lands as a suggestion, and the old series stays where it is until
 * « Nettoyer les obsolètes » retires it: Sure's identifier still has no re-key
 * at `00dd977fb`. Each pattern claims the stored series of its account, key and
 * currency nearest its mean within 7.5 %, whatever its status: an ended or
 * manual one is left untouched, so detection never recreates a bill the owner
 * declared or dismissed; any other takes the pattern's dates, count and band,
 * never its amount or status, and the pattern's day unless the owner set its
 * cadence, as Sure's `schedule_pinned?`, its plain monthly rule following the
 * day as Sure's `sync_monthly_rule_day`. An unclaimed pattern lands as
 * `suggested`, monthly on its day, typed by Sure's `Classifier` or as an income
 * when money comes in, with the cluster's mean as `dedup_scope` when its key
 * already has a series. Then every other series but the ended ones is
 * recomputed from its current transactions (`refreshSeries`), Sure's manual
 * pass among them, so a revert or a delete never leaves counts and dates built
 * on rows that are gone. A series whose plain monthly rule follows a new day
 * has its future occurrences rebuilt on it. No status changes and no series
 * goes: as Sure's `Pipeline#run!`, detection never runs the `Cleaner`, which
 * « Nettoyer les obsolètes » alone runs (`cleanupRecurring`). The first step of
 * `runRecurring`, inside its immediate transaction, so two detections racing
 * each other cannot insert the same pattern twice.
 */
export async function detectWithin(
	tx: Transaction,
	day: IsoDate,
	accountIds?: readonly string[],
): Promise<DetectionResult> {
	const { candidates, detectable, creditCards } = await loadCandidates(tx, day, accountIds);
	const names = await merchantNames(tx);
	const now = Date.now();
	const patterns = detectPatterns(detectable, day);
	// What the series stand as after each write, read by the passes that follow.
	const loaded = await loadSeries(tx, recurringProcessingScope(accountIds));
	const current = new Map<string, StoredSeries>(loaded.map((series) => [series.id, series]));
	const onceDates = new Map(loaded.map((series) => [series.id, onceDateOf(series.rules, series)]));
	const claimed = new Set<string>();
	const rulesMoved = new Set<string>();
	let tombstoned = 0;
	const created = new Map<string, Classification | null>();

	for (const pattern of patterns) {
		const series = claimOf(pattern, [...current.values()]);
		const band = {
			expectedAmountMin: pattern.expectedAmountMin,
			expectedAmountMax: pattern.expectedAmountMax,
			expectedAmountAvg: pattern.expectedAmountAvg,
		};

		if (series !== undefined) {
			// The owner settled these: an ended one is a tombstone, a manual one
			// follows its own pass.
			if (series.status === "ended") {
				tombstoned += 1;
				continue;
			}

			if (series.manual) {
				continue;
			}

			const pinned = series.schedulePinnedAt !== null;
			const moved = pinned ? null : syncMonthlyRuleDay(series.rules, pattern.expectedDayOfMonth);
			const updated: StoredSeries = {
				...series,
				...band,
				label: pattern.label,
				expectedDayOfMonth: pinned ? series.expectedDayOfMonth : pattern.expectedDayOfMonth,
				rules: moved ?? series.rules,
				lastOccurrenceDate: pattern.lastOccurrenceDate,
				occurrenceCount: pattern.occurrenceCount,
			};
			const next = nextExpectedDate(updated, pattern.lastOccurrenceDate);

			if (moved !== null) {
				rulesMoved.add(series.id);
			}

			claimed.add(series.id);
			current.set(series.id, {
				...updated,
				nextExpectedDate: isKept(series) ? currentNextDate(updated, next, day) : next,
			});
			continue;
		}

		const sharesKey = [...current.values()].some(
			(other) =>
				other.accountId === pattern.accountId &&
				other.currency === pattern.currency &&
				other.merchantId === pattern.merchantId &&
				other.labelKey === pattern.labelKey,
		);
		const fresh: StoredSeries = {
			...band,
			id: crypto.randomUUID(),
			accountId: pattern.accountId,
			destinationAccountId: null,
			merchantId: pattern.merchantId,
			labelKey: pattern.labelKey,
			label: pattern.label,
			amount: pattern.amount,
			currency: pattern.currency,
			status: "suggested",
			manual: false,
			// A second tier of one key, as Sure's `identity_conditions`.
			dedupScope: sharesKey ? String(pattern.expectedAmountAvg) : "",
			expectedDayOfMonth: pattern.expectedDayOfMonth,
			rules: [monthlyOn(pattern.expectedDayOfMonth)],
			anchorDate: null,
			endAfterCount: null,
			schedulePinnedAt: null,
			lastOccurrenceDate: pattern.lastOccurrenceDate,
			nextExpectedDate: pattern.lastOccurrenceDate,
			occurrenceCount: pattern.occurrenceCount,
		};

		current.set(fresh.id, {
			...fresh,
			nextExpectedDate: nextExpectedDate(fresh, pattern.lastOccurrenceDate),
		});
		claimed.add(fresh.id);
		// An inflow is an income, with no category and no autopay, as Sure's
		// `create_suggested_series`.
		created.set(
			fresh.id,
			pattern.amount > 0
				? null
				: classify({
						name:
							(pattern.merchantId === null ? undefined : names.get(pattern.merchantId)) ??
							pattern.label,
						rows: pattern.rows,
						currency: pattern.currency,
						creditCard: creditCards.has(pattern.accountId),
					}),
		);
	}

	// From where the run left them: a later pattern may claim a series an
	// earlier one created, as Sure's `update_claimed_series` after `create!`.
	const inserts = [...created].map(([id, classification]) => {
		const {
			rules: _rules,
			anchorDate: _anchor,
			endAfterCount: _count,
			schedulePinnedAt: _pinned,
			...series
		} = current.get(id)!;

		return {
			...series,
			billType: classification?.billType ?? ("income" as const),
			categoryId: classification?.categoryId ?? null,
			autopay: classification?.autopay ?? false,
			createdAt: now,
			updatedAt: now,
		};
	});

	await oneByOne(
		[...claimed].filter((id) => !created.has(id)),
		async (id) => {
			const series = current.get(id)!;

			await tx
				.update(recurringTransactions)
				.set({
					label: series.label,
					expectedAmountMin: series.expectedAmountMin,
					expectedAmountMax: series.expectedAmountMax,
					expectedAmountAvg: series.expectedAmountAvg,
					expectedDayOfMonth: series.expectedDayOfMonth,
					lastOccurrenceDate: series.lastOccurrenceDate,
					nextExpectedDate: onceDates.get(id) ?? series.nextExpectedDate,
					occurrenceCount: series.occurrenceCount,
					updatedAt: now,
				})
				.where(eq(recurringTransactions.id, id));

			if (rulesMoved.has(id)) {
				await replaceRules(tx, id, series.rules);
			}
		},
	);
	await oneByOne(chunks(inserts, ROWS_PER_INSERT), (chunk) =>
		tx.insert(recurringTransactions).values(chunk),
	);
	await insertRules(
		tx,
		[...created.keys()].map((id) => ({ id, rules: current.get(id)!.rules })),
	);

	// A recurring transfer is left as marked, as Sure's `update_manual_recurring_transactions`.
	const refreshes = [...current.values()]
		.filter(
			(series) =>
				series.status !== "ended" &&
				series.destinationAccountId === null &&
				!claimed.has(series.id),
		)
		.map((series) => ({ series, refresh: refreshSeries(series, candidates, day) }));

	await oneByOne(refreshes, ({ series, refresh }) => {
		const { band, ...dates } = refresh;

		return tx
			.update(recurringTransactions)
			.set({
				...dates,
				...band,
				nextExpectedDate: onceDates.get(series.id) ?? dates.nextExpectedDate,
				updatedAt: now,
			})
			.where(eq(recurringTransactions.id, series.id));
	});

	await regenerateFuture(tx, [...rulesMoved], day);

	// A pattern an ended series claims is not offered again, so it is not counted.
	return { detected: patterns.length - tombstoned };
}

/**
 * « Nettoyer les obsolètes »: Sure's `Cleaner` alone, outside a detection.
 * Returns how many active series became inactive.
 */
export async function cleanupRecurring(deps: ServiceDeps): Promise<CleanupResult> {
	const day = today(deps.timeZone);

	return deps.db.transaction(
		async (tx) => {
			const ids = await limitedEditableAccounts({ ...deps, db: tx });
			const { candidates } = await loadCandidates(tx, day, ids);
			const stored = await loadSeries(tx, recurringProcessingScope(ids));

			return { inactive: await clean(tx, stored, candidates, day, Date.now()) };
		},
		{ behavior: "immediate" },
	);
}

const destinationAccount = alias(accounts, "destination_account");

const recordColumns = {
	id: recurringTransactions.id,
	accountId: recurringTransactions.accountId,
	accountName: accounts.name,
	accountType: accounts.type,
	destinationAccountId: recurringTransactions.destinationAccountId,
	destinationAccountName: destinationAccount.name,
	destinationAccountType: destinationAccount.type,
	merchantId: recurringTransactions.merchantId,
	merchantName: merchants.name,
	label: recurringTransactions.label,
	amount: recurringTransactions.amount,
	expectedAmountMin: recurringTransactions.expectedAmountMin,
	expectedAmountMax: recurringTransactions.expectedAmountMax,
	currency: recurringTransactions.currency,
	expectedDayOfMonth: recurringTransactions.expectedDayOfMonth,
	lastOccurrenceDate: recurringTransactions.lastOccurrenceDate,
	nextExpectedDate: recurringTransactions.nextExpectedDate,
	occurrenceCount: recurringTransactions.occurrenceCount,
	status: recurringTransactions.status,
	manual: recurringTransactions.manual,
	name: recurringTransactions.name,
	billType: recurringTransactions.billType,
	categoryId: recurringTransactions.categoryId,
	autopay: recurringTransactions.autopay,
	notes: recurringTransactions.notes,
	paymentUrl: recurringTransactions.paymentUrl,
	anchorDate: recurringTransactions.anchorDate,
	endAfterCount: recurringTransactions.endAfterCount,
};

export function selectRecords(db: Pick<ServiceDeps["db"], "select">) {
	return db
		.select(recordColumns)
		.from(recurringTransactions)
		.leftJoin(accounts, eq(accounts.id, recurringTransactions.accountId))
		.leftJoin(
			destinationAccount,
			eq(destinationAccount.id, recurringTransactions.destinationAccountId),
		)
		.leftJoin(merchants, eq(merchants.id, recurringTransactions.merchantId));
}

type RecordRow = Omit<
	RecurringRecord,
	"amount" | "expectedAmountMin" | "expectedAmountMax" | "rules" | "frequency" | "currentOccurrence"
> & {
	amount: number;
	expectedAmountMin: number | null;
	expectedAmountMax: number | null;
};

/**
 * Rows as SQLite returns them, their amounts plain integers until
 * `toMinorUnits`, with their rules, the frequency the picker reads them as,
 * and their current occurrence on `day`.
 */
export async function toRecords(
	db: Pick<ServiceDeps["db"], "select">,
	rows: readonly RecordRow[],
	day: IsoDate,
): Promise<RecurringRecord[]> {
	const ids = rows.map((row) => row.id);
	const rules = await rulesBySeries(db, ids);
	const occurrences = await currentOccurrences(db, rows, day);

	return rows.map((row) => {
		// Sure's implicit rule, for a series that would have none.
		const own = rules.get(row.id) ?? [monthlyOn(row.expectedDayOfMonth)];

		return {
			...row,
			amount: toMinorUnits(row.amount),
			expectedAmountMin: nullableMinor(row.expectedAmountMin),
			expectedAmountMax: nullableMinor(row.expectedAmountMax),
			rules: own,
			frequency: detectFrequency(own, row),
			currentOccurrence: occurrences.get(row.id) ?? null,
		};
	});
}

export async function getRecord(db: Pick<ServiceDeps["db"], "select">, id: string, day: IsoDate) {
	const row = await selectRecords(db).where(eq(recurringTransactions.id, id)).get();

	if (row === undefined) {
		throw notFound("recurring transaction");
	}

	const [record] = await toRecords(db, [row], day);

	return record!;
}

type RecurringFilter = {
	status: RecurringView;
	/** Keeps the series expected from today to today plus this many days, overdue ones out. */
	withinDays?: number | undefined;
};

/**
 * The page's list: every pattern but the ended ones, current before
 * inactive, each by next expected date as Sure orders them. The whole set,
 * not a page: a household has a few dozen at most. With a `filter`, Sure's
 * `get_recurring_transactions`: `active` or `inactive` alone, or `all`, the
 * ended ones and the suggestions included, ordered by stored status, then
 * next date, and as Sure's `upcoming_within_days`, by next date.
 */
export async function listRecurring(
	deps: ServiceDeps,
	filter?: RecurringFilter,
): Promise<RecurringRecord[]> {
	const day = today(deps.timeZone);
	const window =
		filter?.withinDays === undefined
			? undefined
			: between(recurringTransactions.nextExpectedDate, day, addDays(day, filter.withinDays));
	const rows = await selectRecords(deps.db)
		.where(
			and(
				recurringScope(deps),
				filter === undefined
					? ne(recurringTransactions.status, "ended")
					: filter.status === "all"
						? undefined
						: eq(recurringTransactions.status, filter.status),
				window,
			),
		)
		.orderBy(
			filter === undefined
				? sql`case when ${recurringTransactions.status} = 'inactive' then 1 else 0 end`
				: asc(recurringTransactions.status),
			asc(recurringTransactions.nextExpectedDate),
			asc(recurringTransactions.id),
		);

	return toRecords(deps.db, rows, day);
}

/**
 * Sure's moves: a suggestion is added or dismissed, an active series paused,
 * an inactive or ended one resumed; any other move is refused. An activated
 * series' past next date moves to its schedule's first date from today on.
 * Its future occurrences follow the status, and a suggestion the owner adds
 * gets six months of history, as Sure's `confirm`.
 */
export async function setRecurringStatus(
	deps: ServiceDeps,
	id: string,
	status: RecurringStatus,
): Promise<RecurringRecord> {
	const day = today(deps.timeZone);

	return deps.db.transaction(
		async (tx) => {
			await requireSeries({ ...deps, db: tx }, id, "edit");
			await setStatusWithin(tx, id, status, day, deps.actor);

			return getRecord(tx, id, day);
		},
		{ behavior: "immediate" },
	);
}

/** `setRecurringStatus` inside the caller's transaction. */
export async function setStatusWithin(
	tx: Transaction,
	id: string,
	status: RecurringStatus,
	day: IsoDate,
	actor?: ServiceDeps["actor"],
): Promise<void> {
	const current = await getRecord(tx, id, day);

	if (!ALLOWED_FROM[status].includes(current.status)) {
		throw invalid("status");
	}

	const nextDate =
		status === "active"
			? currentNextDate(current, current.nextExpectedDate, day)
			: current.nextExpectedDate;

	await tx
		.update(recurringTransactions)
		.set({ status, nextExpectedDate: nextDate, updatedAt: Date.now() })
		.where(eq(recurringTransactions.id, id));
	await regenerateFuture(tx, [id], day);

	if (current.status === "suggested" && status === "active") {
		const allowed = await limitedEditableAccounts({ db: tx, actor });
		await backfillOccurrences(tx, day, [id], allowed);
	}
}

/**
 * « Supprimer »: a manual series is deleted, a detected one ended, so the
 * next detection claims it rather than suggest it again; its future
 * occurrences go with the status.
 */
export async function deleteRecurring(deps: ServiceDeps, id: string): Promise<{ id: string }> {
	const day = today(deps.timeZone);

	return deps.db.transaction(
		async (tx) => {
			await requireSeries({ ...deps, db: tx }, id, "edit");
			const current = await getRecord(tx, id, day);

			if (current.manual) {
				await tx.delete(recurringTransactions).where(eq(recurringTransactions.id, id));
			} else {
				await tx
					.update(recurringTransactions)
					.set({ status: "ended", updatedAt: Date.now() })
					.where(eq(recurringTransactions.id, id));
				await regenerateFuture(tx, [id], day);
			}

			return { id };
		},
		{ behavior: "immediate" },
	);
}

/**
 * The stored rows of a transaction's key, of its account or of none in its
 * currency, whatever their amount: the account's first, then the one of the
 * transaction's amount, then the latest last date. Read
 * by `addRecurringFromEntry` and `recurringOfEntry`, so the sheet names the
 * series the button would confirm.
 */
async function seriesOfTransaction(
	db: Pick<ServiceDeps["db"], "select">,
	transaction: {
		accountId: string;
		currency: string;
		merchantId: string | null;
		label: string;
		amount: MinorUnits;
	},
) {
	const key = seriesKeyOf(transaction);

	return db
		.select({ id: recurringTransactions.id, status: recurringTransactions.status })
		.from(recurringTransactions)
		.where(
			and(
				or(
					eq(recurringTransactions.accountId, transaction.accountId),
					and(
						isNull(recurringTransactions.accountId),
						eq(recurringTransactions.currency, transaction.currency),
					),
				),
				key.merchantId === null
					? isNull(recurringTransactions.merchantId)
					: eq(recurringTransactions.merchantId, key.merchantId),
				key.labelKey === null
					? isNull(recurringTransactions.labelKey)
					: eq(recurringTransactions.labelKey, key.labelKey),
			),
		)
		.orderBy(
			// The account's own series before one paid from any account.
			sql`case when ${recurringTransactions.accountId} is null then 1 else 0 end`,
			sql`case when ${recurringTransactions.amount} = ${transaction.amount} then 0 else 1 end`,
			desc(recurringTransactions.lastOccurrenceDate),
			asc(recurringTransactions.id),
		);
}

/**
 * The ids of `rows` a series not ended holds, by `recurringOfEntry`'s
 * rule: the series of the row's key, of its account or of none in its
 * currency, whatever its amount. One query for a whole page, never one per
 * row.
 */
export async function recurringEntryIds(
	db: Pick<ServiceDeps["db"], "select">,
	rows: readonly {
		id: string;
		accountId: string;
		currency: string;
		merchantId: string | null;
		label: string;
	}[],
): Promise<Set<string>> {
	if (rows.length === 0) {
		return new Set();
	}

	// A page holds at most a few hundred rows, so its accounts stay well below
	// SQLite's bound-parameter cap.
	const series = await db
		.select({
			accountId: recurringTransactions.accountId,
			currency: recurringTransactions.currency,
			merchantId: recurringTransactions.merchantId,
			labelKey: recurringTransactions.labelKey,
		})
		.from(recurringTransactions)
		.where(
			and(
				or(
					inArray(recurringTransactions.accountId, [...new Set(rows.map((row) => row.accountId))]),
					isNull(recurringTransactions.accountId),
				),
				ne(recurringTransactions.status, "ended"),
			),
		);
	// A series paid from any account holds its currency's rows only.
	const held = new Set(
		series.map((row) =>
			JSON.stringify([
				row.accountId,
				row.accountId === null ? row.currency : null,
				row.merchantId,
				row.labelKey,
			]),
		),
	);

	return new Set(
		rows
			.filter((row) => {
				const key = seriesKeyOf(row);

				return (
					held.has(JSON.stringify([row.accountId, null, key.merchantId, key.labelKey])) ||
					held.has(JSON.stringify([null, row.currency, key.merchantId, key.labelKey]))
				);
			})
			.map((row) => row.id),
	);
}

async function transactionOf(deps: ServiceDeps, entryId: string) {
	const transaction = await findTransaction(deps, entryId);

	if (transaction === null) {
		throw notFound("transaction");
	}

	return transaction;
}

/** The occurrence a transaction's confirmed payment settles, as the sheet names it. */
type PaidOccurrence = { id: string; dueOn: IsoDate };

/** A transaction's series, with the occurrence the transaction pays. */
export type EntryRecurring = RecurringRecord & { pays: PaidOccurrence | null };

/**
 * The series a transaction belongs to, for the sheet. A transaction in a
 * confirmed payment belongs to that payment's series, and names the
 * occurrence it pays, the earliest when it pays several; any other belongs
 * to the row not ended of its key, of its account or of none, the one of
 * its amount first, else the latest. `null` when there is none.
 */
export async function recurringOfEntry(
	deps: ServiceDeps,
	entryId: string,
): Promise<EntryRecurring | null> {
	await requireEntry(deps, entryId);
	const transaction = await transactionOf(deps, entryId);
	const day = today(deps.timeZone);
	const paid = await deps.db
		.select({
			id: recurringOccurrences.id,
			dueOn: recurringOccurrences.dueOn,
			seriesId: recurringOccurrences.recurringTransactionId,
		})
		.from(recurringAllocations)
		.innerJoin(
			recurringOccurrences,
			eq(recurringOccurrences.id, recurringAllocations.recurringOccurrenceId),
		)
		.where(
			and(eq(recurringAllocations.entryId, entryId), eq(recurringAllocations.state, "confirmed")),
		)
		.orderBy(asc(recurringOccurrences.dueOn), asc(recurringOccurrences.id))
		.get();

	if (
		paid !== undefined &&
		(await deps.db
			.select({ id: recurringTransactions.id })
			.from(recurringTransactions)
			.where(and(eq(recurringTransactions.id, paid.seriesId), recurringScope(deps)))
			.get()) !== undefined
	) {
		return {
			...(await getRecord(deps.db, paid.seriesId, day)),
			pays: { id: paid.id, dueOn: paid.dueOn },
		};
	}

	const found = (await seriesOfTransaction(deps.db, transaction)).find(
		(row) => row.status !== "ended",
	);

	return found === undefined ? null : { ...(await getRecord(deps.db, found.id, day)), pays: null };
}

/**
 * Sure's « add as recurring » from one transaction: an active, manual
 * pattern monthly on the transaction's day, next due on that day from today on, its
 * band the transaction's amount until the manual pass reads more. A pattern
 * already stored under the account and key is activated instead, whatever
 * its amount or status, an ended one included since the user now asks for
 * it: the one of the same amount, else the latest. It never inserts a second
 * row for the account and key.
 */
export async function addRecurringFromEntry(
	deps: ServiceDeps,
	entryId: string,
): Promise<RecurringRecord> {
	await requireEntry(deps, entryId, "edit");
	const transaction = await transactionOf(deps, entryId);

	// Sure's `create_from_transaction` is for a charge or a deposit: a transfer
	// side becomes a recurring transfer through its transfer, never here.
	if (direction(transaction) === "transfer") {
		throw invalid("entryId");
	}

	const day = Number(transaction.date.slice(8, 10));
	const date = today(deps.timeZone);

	return deps.db.transaction(
		async (tx) => {
			const now = Date.now();
			const [existing] = await seriesOfTransaction(tx, transaction);

			if (existing !== undefined) {
				const current = await getRecord(tx, existing.id, date);

				await tx
					.update(recurringTransactions)
					.set({
						status: "active",
						nextExpectedDate: currentNextDate(current, current.nextExpectedDate, date),
						updatedAt: now,
					})
					.where(eq(recurringTransactions.id, existing.id));
				await regenerateFuture(tx, [existing.id], date);

				return getRecord(tx, existing.id, date);
			}

			const id = crypto.randomUUID();
			const rules = [monthlyOn(day)];

			await tx.insert(recurringTransactions).values({
				...seriesKeyOf(transaction),
				id,
				accountId: transaction.accountId,
				amount: transaction.amount,
				expectedAmountMin: transaction.amount,
				expectedAmountMax: transaction.amount,
				expectedAmountAvg: transaction.amount,
				label: transaction.label,
				currency: transaction.currency,
				expectedDayOfMonth: day,
				lastOccurrenceDate: transaction.date,
				// A plain monthly series always has a next date.
				nextExpectedDate:
					nextDateFrom(
						{
							rules,
							anchorDate: null,
							lastOccurrenceDate: transaction.date,
							endAfterCount: null,
							expectedDayOfMonth: day,
						},
						date,
					) ?? date,
				occurrenceCount: 1,
				status: "active",
				manual: true,
				// As Sure's `create_from_transaction`: money in is an income.
				billType: transaction.amount > 0 ? "income" : "bill",
				createdAt: now,
				updatedAt: now,
			});
			await insertRules(tx, [{ id, rules }]);
			await regenerateFuture(tx, [id], date);

			return getRecord(tx, id, date);
		},
		{ behavior: "immediate" },
	);
}
