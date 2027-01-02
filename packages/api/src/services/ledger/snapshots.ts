import type { SnapshotRejectionCode } from "../../domain/balances/snapshot.ts";
import type { IsoDate } from "../../domain/dates.ts";
import type { ServiceDeps } from "../deps.ts";
import type { Origin, Transaction } from "./shared.ts";

import { and, count, desc, eq, gte, inArray, lte, ne, sql, sum } from "drizzle-orm";

import {
	balanceTypeOf,
	classificationOf,
	transactionsMoveBalance,
} from "@archant/data/account-types";
import type { AccountType } from "@archant/data/account-types";
import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { balances } from "@archant/data/schema/balances";
import type { ValuationKind } from "@archant/data/schema/entries";
import { entries } from "@archant/data/schema/entries";
import { holdings } from "@archant/data/schema/holdings";

import { mergedNotes } from "../../domain/balances/citation.ts";
import {
	snapshotGap,
	snapshotGapBackward,
	snapshotRejectionFor,
} from "../../domain/balances/snapshot.ts";
import { addDays, minDate, today } from "../../domain/dates.ts";
import { isTooFarAhead } from "../../domain/statement.ts";
import { AppError } from "../../lib/errors.ts";
import { entryScope, requireAccount, requireEntry } from "../account-access.ts";
import {
	accountWithOpeningDate,
	backwardAnchor,
	balanceWithCashOn,
	bookedMovements,
	historyStartOf,
	recomputeBalances,
} from "./balances.ts";
import { queueGoalSnapshot, reconcileGoalDeposits } from "./goal-deposits.ts";

export type SnapshotInput = {
	date: IsoDate;
	/** A stored balance (AD-5): an asset's value, a liability's amount owed. */
	balance: MinorUnits;
	/** Replaces the notes; absent, a replaced snapshot keeps its own. */
	notes?: string | null | undefined;
	/**
	 * The source an assistant cites, appended to the notes as Sure's
	 * `record_valuation` does.
	 */
	source?: string | undefined;
};

/** An absent or `undefined` field is left as it is; `notes: null` clears them. */
export type SnapshotPatch = {
	date?: IsoDate | undefined;
	balance?: MinorUnits | undefined;
	notes?: string | null | undefined;
};

export type RecordSnapshotResult =
	/** `replaced`: a snapshot already held the date, and now holds this balance. */
	| { status: "recorded"; id: string; replaced: boolean }
	/** `DATE_TOO_LATE`: more than a year ahead, where `afterToday` lets a date pass today. */
	| { status: "rejected"; reason: SnapshotRejectionCode | "DATE_TOO_LATE" };

export type SnapshotUpdateResult =
	| { status: "updated" }
	| { status: "rejected"; reason: SnapshotRejectionCode | "DATE_TOO_LATE" };

function snapshotRejection(account: { openingDate: IsoDate }, date: IsoDate, timeZone: string) {
	return snapshotRejectionFor(date, { openingDate: account.openingDate, today: today(timeZone) });
}

/** The account's snapshot on `date`, other than `except`, if any. */
export async function snapshotOn(
	tx: Transaction,
	accountId: string,
	date: IsoDate,
	except?: string,
) {
	return tx
		.select({
			id: entries.id,
			balance: entries.amount,
			importId: entries.importId,
			notes: entries.notes,
		})
		.from(entries)
		.where(
			and(
				eq(entries.accountId, accountId),
				eq(entries.valuationKind, "reconciliation"),
				eq(entries.date, date),
				except === undefined ? undefined : ne(entries.id, except),
			),
		)
		.get();
}

/** The opening anchor, read as `snapshotOn` reads a snapshot. */
async function openingAnchorRow(tx: Transaction, id: string) {
	return tx
		.select({ id: entries.id, balance: entries.amount, notes: entries.notes })
		.from(entries)
		.where(eq(entries.id, id))
		.get();
}

async function snapshotRow(tx: Transaction, id: string) {
	const row = await tx
		.select({ accountId: entries.accountId, date: entries.date, balance: entries.amount })
		.from(entries)
		.where(and(eq(entries.id, id), eq(entries.valuationKind, "reconciliation")))
		.get();

	if (row === undefined) {
		throw new AppError("NOT_FOUND", "No snapshot has this id.");
	}

	return row;
}

/**
 * Records the balance the bank shows at the end of `date`, a `reconciliation`
 * valuation (AD-8), and recomputes the balances from that day. A valuation
 * already on that date is updated in place and keeps its id and kind, as in
 * Sure's `Account::ReconciliationManager`: on the opening date, the opening
 * anchor takes the amount and keeps its date. A date after today is refused
 * unless `afterToday`: Sure's forms cap the date at today, its manager does
 * not, and `record_valuation` goes through the manager alone.
 */
export async function recordSnapshot(
	deps: ServiceDeps,
	accountId: string,
	input: SnapshotInput,
	options: { origin: Origin; afterToday?: boolean },
): Promise<RecordSnapshotResult> {
	const result = await deps.db.transaction(
		async (tx): Promise<RecordSnapshotResult> => {
			await requireAccount({ ...deps, db: tx }, accountId, "edit");
			const account = await accountWithOpeningDate(tx, accountId);
			const reason = snapshotRejection(account, input.date, deps.timeZone);

			if (reason === "DATE_IN_FUTURE" && options.afterToday !== true) {
				return { status: "rejected", reason };
			}

			// Every day up to the latest entry gets a balance row: a far date
			// would write them by the million under the write lock.
			if (isTooFarAhead(input.date, today(deps.timeZone))) {
				return { status: "rejected", reason: "DATE_TOO_LATE" };
			}

			const now = Date.now();
			// Read from the date rather than `reason`, which names a future day first.
			const held =
				input.date === account.openingDate
					? await openingAnchorRow(tx, account.openingId)
					: await snapshotOn(tx, accountId, input.date);
			const priorCash =
				account.bankAccountId === null && balanceTypeOf(account.type) === "cash"
					? (held?.balance ?? (await balanceWithCashOn(tx, accountId, input.date))?.cash ?? 0)
					: undefined;
			const existing = held?.id;
			const id = existing ?? crypto.randomUUID();
			const written = input.notes === undefined ? (held?.notes ?? null) : input.notes;
			const notes =
				input.source !== undefined
					? { notes: mergedNotes(written, input.source) }
					: input.notes === undefined
						? {}
						: { notes: input.notes };

			if (existing === undefined) {
				await tx.insert(entries).values({
					id,
					accountId,
					kind: "valuation",
					valuationKind: "reconciliation",
					date: input.date,
					amount: input.balance,
					currency: account.currency,
					...notes,
					createdAt: now,
					updatedAt: now,
				});
			} else {
				// The user's value now: later imports keep it, and reverting the
				// import that wrote it leaves it. The opening anchor has no import.
				await tx
					.update(entries)
					.set({ amount: input.balance, importId: null, ...notes, updatedAt: now })
					.where(eq(entries.id, existing));
			}

			await recomputeBalances(tx, account, input.date, deps.timeZone);

			if (priorCash !== undefined && input.balance > priorCash) {
				await queueGoalSnapshot(tx, deps.timeZone, id, toMinorUnits(input.balance - priorCash));
			}

			return { status: "recorded", id, replaced: existing !== undefined };
		},
		{ behavior: "immediate" },
	);

	if (result.status === "recorded") {
		await reconcileGoalDeposits(deps);
	}
	return result;
}

/**
 * Moves or changes a snapshot and recomputes from the earlier of its old and
 * new dates. Moving it onto a date another snapshot holds is refused: an edit
 * never deletes a second snapshot behind the user's back.
 */
export async function updateSnapshot(
	deps: ServiceDeps,
	id: string,
	patch: SnapshotPatch,
	options: { origin: Origin; afterToday?: boolean | undefined },
): Promise<SnapshotUpdateResult> {
	const result = await deps.db.transaction(
		async (tx): Promise<SnapshotUpdateResult> => {
			await requireEntry({ ...deps, db: tx }, id, "edit");
			const current = await snapshotRow(tx, id);
			const account = await accountWithOpeningDate(tx, current.accountId);
			const date = patch.date ?? current.date;
			const balance = patch.balance ?? current.balance;
			const reason = snapshotRejection(account, date, deps.timeZone);

			// The opening anchor holds its date, as a snapshot would: Sure's
			// valuations are unique by account and date.
			if (reason === "OPENING_DATE") {
				return { status: "rejected", reason: "SNAPSHOT_EXISTS" };
			}

			// A date that does not move is not checked again: `record_valuation`
			// may have dated the snapshot after today, and its amount and notes
			// stay editable.
			if (
				reason !== null &&
				!(reason === "DATE_IN_FUTURE" && (date === current.date || options.afterToday === true))
			) {
				return { status: "rejected", reason };
			}

			if (date !== current.date && isTooFarAhead(date, today(deps.timeZone))) {
				return { status: "rejected", reason: "DATE_TOO_LATE" };
			}

			if ((await snapshotOn(tx, account.id, date, id)) !== undefined) {
				return { status: "rejected", reason: "SNAPSHOT_EXISTS" };
			}

			// As in `recordSnapshot`, an edited snapshot is the user's.
			await tx
				.update(entries)
				.set({
					date,
					amount: balance,
					importId: null,
					...(patch.notes === undefined ? {} : { notes: patch.notes }),
					updatedAt: Date.now(),
				})
				.where(eq(entries.id, id));
			await recomputeBalances(tx, account, minDate(current.date, date), deps.timeZone);

			if (
				account.bankAccountId === null &&
				balanceTypeOf(account.type) === "cash" &&
				balance > current.balance
			) {
				await queueGoalSnapshot(tx, deps.timeZone, id, toMinorUnits(balance - current.balance));
			}

			return { status: "updated" };
		},
		{ behavior: "immediate" },
	);

	if (result.status === "updated") {
		await reconcileGoalDeposits(deps);
	}

	return result;
}

/** What a reconciliation would set, as Sure's `ReconciliationResult` on a dry run. */
export type ReconciliationDryRun = {
	date: IsoDate;
	/** Sure's `new_balance`: the stored balance the user typed (AD-5). */
	balance: MinorUnits;
	/**
	 * Sure's `new_cash_balance`: the balance less what the stored row of that
	 * day holds beyond its cash, `null` when no row holds the day.
	 */
	cash: MinorUnits | null;
};

/**
 * Sure's `Account::ReconciliationManager#reconcile_balance` with `dry_run:
 * true`: reads the day's stored row and writes nothing. As Sure's
 * `derived_cash_balance`, the total the user sets keeps the day's holdings
 * value, and the cash takes the rest.
 */
export async function reconciliationDryRun(
	deps: Pick<ServiceDeps, "db">,
	accountId: string,
	input: { date: IsoDate; balance: MinorUnits },
): Promise<ReconciliationDryRun> {
	const row = await deps.db
		.select({ balance: balances.balance, cash: balances.cash })
		.from(balances)
		.where(and(eq(balances.accountId, accountId), eq(balances.date, input.date)))
		.get();

	return {
		date: input.date,
		balance: input.balance,
		cash: row === undefined ? null : toMinorUnits(input.balance - (row.balance - row.cash)),
	};
}

/** Deletes a snapshot; the balances from its date follow the transactions again. */
export async function deleteSnapshot(
	deps: ServiceDeps,
	id: string,
	_options: { origin: Origin },
): Promise<void> {
	await deps.db.transaction(
		async (tx) => {
			await requireEntry({ ...deps, db: tx }, id, "edit");
			const current = await snapshotRow(tx, id);
			const account = await accountWithOpeningDate(tx, current.accountId);

			await tx.delete(entries).where(eq(entries.id, id));
			await recomputeBalances(tx, account, current.date, deps.timeZone);
		},
		{ behavior: "immediate" },
	);
}

export type SnapshotRecord = {
	id: string;
	accountId: string;
	date: IsoDate;
	/** The recorded stored balance (AD-5). */
	balance: MinorUnits;
	/** The balance the transactions alone give for that day. */
	computed: MinorUnits;
	/** `balance - computed`, derived here and never stored. */
	gap: MinorUnits;
	currency: string;
	/** What the owner wrote, and the sources an assistant cited; never logged. */
	notes: string | null;
};

const snapshotColumns = {
	id: entries.id,
	accountId: entries.accountId,
	date: entries.date,
	balance: entries.amount,
	currency: entries.currency,
	notes: entries.notes,
	type: accounts.type,
};

type SnapshotRow = {
	id: string;
	accountId: string;
	date: string;
	balance: number;
	currency: string;
	notes: string | null;
	type: AccountType;
};

/**
 * Reads what `computed` and `gap` need for snapshots of one account on
 * `dates`: one query for the balances of the days before, one for those days'
 * movements, one for their holdings, whatever the number of rows. Returns the
 * function adding them to a row.
 */
async function gapReader(db: ServiceDeps["db"], accountId: string, dates: readonly IsoDate[]) {
	// A linked account derives each day before its bank balance from the day
	// after: the gap is read against that day, since the day before is itself
	// derived from the snapshot and would always agree with it.
	const anchor = await backwardAnchor(db, accountId);
	// The backward pass undoes nothing of the opening day (AD-8).
	const opening = await db
		.select({ date: entries.date })
		.from(entries)
		.where(and(eq(entries.accountId, accountId), eq(entries.valuationKind, "opening_anchor")))
		.get();
	const start = await historyStartOf(db, accountId, null);
	const nextDays = dates.map((date) => addDays(date, 1));
	const balanceRows = await db
		.select({ date: balances.date, balance: balances.balance, cash: balances.cash })
		.from(balances)
		.where(
			and(
				eq(balances.accountId, accountId),
				inArray(balances.date, [...dates.map((date) => addDays(date, -1)), ...nextDays]),
			),
		);
	const movementRows = await bookedMovements(
		db,
		accountId,
		inArray(entries.date, [...dates, ...nextDays]),
	);
	const holdingRows = await db
		.select({ date: holdings.date, value: sum(holdings.amount).mapWith(Number) })
		.from(holdings)
		.where(and(eq(holdings.accountId, accountId), inArray(holdings.date, [...dates])))
		.groupBy(holdings.date);
	const stored = new Map(balanceRows.map((row) => [row.date, row]));
	const movements = new Map(movementRows.map((row) => [row.date, row.amount]));
	const values = new Map(holdingRows.map((row) => [row.date, row.value]));

	return ({ type, ...row }: SnapshotRow): SnapshotRecord => {
		const backward = anchor !== undefined && row.date < anchor.date;
		const neighbour = addDays(row.date, backward ? 1 : -1);
		// Balances are written from the oldest entry on, and a snapshot is not
		// dated after today, so the neighbouring day always has a row, but for
		// the day before the first: the balances start from zero there, as
		// Sure's `opening_starting_balances`. Any other missing row is a bug.
		const first = !backward && start !== null && neighbour < start;
		const known = stored.get(neighbour) ?? (first ? { balance: 0, cash: 0 } : undefined);

		if (known === undefined) {
			throw new AppError("INTERNAL_ERROR", "Something went wrong.");
		}

		const balance = toMinorUnits(row.balance);
		const classification = classificationOf(type);

		return {
			...row,
			balance,
			...(backward
				? snapshotGapBackward({
						next: toMinorUnits(known.balance),
						nextMovements: toMinorUnits(
							neighbour === opening?.date ? 0 : (movements.get(neighbour) ?? 0),
						),
						recorded: balance,
						classification,
					})
				: snapshotGap({
						previousCash: toMinorUnits(known.cash),
						movements: toMinorUnits(movements.get(row.date) ?? 0),
						transactionsMoveBalance: transactionsMoveBalance(type),
						holdingsValue: toMinorUnits(values.get(row.date) ?? 0),
						recorded: balance,
						classification,
					})),
		};
	};
}

/**
 * One snapshot with its gap, `null` when the id names none. The opening
 * anchor, which a snapshot on its date sets, reads as one with no gap: it
 * starts the balances, so nothing was computed before it.
 */
export async function findSnapshot(deps: ServiceDeps, id: string): Promise<SnapshotRecord | null> {
	const row = await deps.db
		.select({ ...snapshotColumns, kind: entries.valuationKind })
		.from(entries)
		.innerJoin(accounts, eq(accounts.id, entries.accountId))
		.where(
			and(eq(entries.id, id), inArray(entries.valuationKind, ["reconciliation", "opening_anchor"])),
		)
		.get();

	if (row === undefined) {
		return null;
	}

	const { kind, ...snapshot } = row;

	if (kind === "opening_anchor") {
		const { type: _type, ...rest } = snapshot;
		const balance = toMinorUnits(rest.balance);

		return { ...rest, balance, computed: balance, gap: toMinorUnits(0) };
	}

	const withGap = await gapReader(deps.db, snapshot.accountId, [snapshot.date]);

	return withGap(snapshot);
}

/** A page of an account's snapshots with their gaps, most recent first (AD-15). */
export async function listSnapshots(
	deps: ServiceDeps,
	accountId: string,
	page: { page: number; pageSize: number },
): Promise<{ items: SnapshotRecord[]; total: number }> {
	const where = and(eq(entries.accountId, accountId), eq(entries.valuationKind, "reconciliation"));
	const rows = await deps.db
		.select(snapshotColumns)
		.from(entries)
		.innerJoin(accounts, eq(accounts.id, entries.accountId))
		.where(where)
		.orderBy(desc(entries.date), desc(entries.createdAt), desc(entries.id))
		.limit(page.pageSize)
		.offset((page.page - 1) * page.pageSize);
	const totals = await deps.db.select({ total: count() }).from(entries).where(where);
	const withGap = await gapReader(
		deps.db,
		accountId,
		rows.map((row) => row.date),
	);

	return {
		items: rows.map(withGap),
		total: totals.reduce((sumOfRows, row) => sumOfRows + row.total, 0),
	};
}

/** Which valuations `listValuations` reads; every bound optional. */
export type ValuationFilter = {
	accountId?: string | undefined;
	from?: IsoDate | undefined;
	to?: IsoDate | undefined;
	/** Deactivated accounts' too, as Sure's API. */
	includeInactiveAccounts?: boolean | undefined;
};

/** A valuation as Sure's `get_valuations` lists it: a snapshot or an anchor. */
export type ValuationRecord = {
	id: string;
	accountId: string;
	accountName: string;
	date: IsoDate;
	kind: ValuationKind;
	/** The stored balance (AD-5). */
	balance: MinorUnits;
	currency: string;
	/** Sure's `get_valuations` answers each entry's notes, the citation among them. */
	notes: string | null;
	accountType: AccountType;
	createdAt: number;
	updatedAt: number;
};

/** The valuations `filter` keeps, among those the caller can read. */
const valuationsWhere = (deps: ServiceDeps, filter: ValuationFilter) =>
	and(
		eq(entries.kind, "valuation"),
		filter.includeInactiveAccounts === true ? undefined : eq(accounts.active, true),
		entryScope(deps),
		filter.accountId === undefined ? undefined : eq(entries.accountId, filter.accountId),
		filter.from === undefined ? undefined : gte(entries.date, filter.from),
		filter.to === undefined ? undefined : lte(entries.date, filter.to),
	);

const valuationSelect = (deps: ServiceDeps) =>
	deps.db
		.select({
			id: entries.id,
			accountId: entries.accountId,
			accountName: accounts.name,
			accountType: accounts.type,
			date: entries.date,
			// Never null on a valuation: the entries check says so, the column's type cannot.
			kind: sql<ValuationKind>`${entries.valuationKind}`,
			balance: entries.amount,
			currency: entries.currency,
			notes: entries.notes,
			createdAt: entries.createdAt,
			updatedAt: entries.updatedAt,
		})
		.from(entries)
		.innerJoin(accounts, eq(accounts.id, entries.accountId))
		.$dynamic();

/** One valuation the caller can read, anchors included, `null` when the id names none. */
export async function findValuation(
	deps: ServiceDeps,
	id: string,
): Promise<ValuationRecord | null> {
	const row = await valuationSelect(deps)
		.where(and(eq(entries.id, id), valuationsWhere(deps, { includeInactiveAccounts: true })))
		.get();

	return row === undefined ? null : { ...row, balance: toMinorUnits(row.balance) };
}

/** Writes an anchor's notes, and leaves its amount to the sync or the user who set it. */
export async function annotateAnchor(
	deps: ServiceDeps,
	id: string,
	notes: string | null,
): Promise<void> {
	await deps.db.transaction(
		async (tx) => {
			await requireEntry({ ...deps, db: tx }, id, "edit");
			await tx
				.update(entries)
				.set({ notes, updatedAt: Date.now() })
				.where(
					and(
						eq(entries.id, id),
						inArray(entries.valuationKind, ["opening_anchor", "current_anchor"]),
					),
				);
		},
		{ behavior: "immediate" },
	);
}

/** How many valuations `filter` keeps. */
export async function countValuations(deps: ServiceDeps, filter: ValuationFilter): Promise<number> {
	const totals = await deps.db
		.select({ total: count() })
		.from(entries)
		.innerJoin(accounts, eq(accounts.id, entries.accountId))
		.where(valuationsWhere(deps, filter));

	return totals.reduce((sumOfRows, row) => sumOfRows + row.total, 0);
}

/**
 * A page of the valuations of active accounts, anchors included, most recent
 * first, as Sure's `get_valuations` reads `family.entries` of visible
 * accounts. A deactivated account's are left out even when named, unless the
 * filter includes them.
 */
export async function listValuations(
	deps: ServiceDeps,
	filter: ValuationFilter,
	page: { page: number; pageSize: number },
): Promise<{ items: ValuationRecord[]; total: number }> {
	const rows = await valuationSelect(deps)
		.where(valuationsWhere(deps, filter))
		.orderBy(desc(entries.date), desc(entries.createdAt), desc(entries.id))
		.limit(page.pageSize)
		.offset((page.page - 1) * page.pageSize);

	return {
		items: rows.map((row) => ({ ...row, balance: toMinorUnits(row.balance) })),
		total: await countValuations(deps, filter),
	};
}
