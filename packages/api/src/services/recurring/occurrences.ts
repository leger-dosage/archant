import type { IsoDate } from "../../domain/dates.ts";
import type { OccurrenceState } from "../../domain/recurring/occurrences.ts";
import type { ServiceDeps } from "../deps.ts";
import type { Transaction } from "../ledger/shared.ts";
import type { LoadedSeries } from "./rules.ts";

import {
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	gte,
	ne,
	not,
	notExists,
	or,
	sql,
} from "drizzle-orm";

import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import type { OccurrenceStatus } from "@archant/data/recurring";
import {
	recurringAllocations,
	recurringMatchRejections,
	recurringOccurrences,
} from "@archant/data/schema/recurring-occurrences";
import type { RecurringStatus } from "@archant/data/schema/recurring-transactions";
import { recurringTransactions } from "@archant/data/schema/recurring-transactions";
import { settings } from "@archant/data/schema/settings";

import { addDays, addMonths, daysBetween, maxDate, today } from "../../domain/dates.ts";
import { onceDateOf } from "../../domain/recurring/frequency.ts";
import { entryWindow, matchPayments, rejectionKey } from "../../domain/recurring/matcher.ts";
import {
	BACKFILL_MONTHS,
	effectiveDueOn,
	horizonOf,
	occurrenceState,
} from "../../domain/recurring/occurrences.ts";
import {
	cycleFor,
	halfCycleDays,
	occurrencesBetween,
	stoodInFor,
} from "../../domain/recurring/schedule.ts";
import { AppError } from "../../lib/errors.ts";
import { accountIdFilter } from "../account-access.ts";
import { matchableTransactions } from "../ledger/recurring.ts";
import { KEYS_PER_LOOKUP, inSequence, oneByOne } from "../ledger/shared.ts";
import { allocateMatched } from "./payments.ts";
import { seriesWithSchedules } from "./rules.ts";
import { recurringEnabled } from "./switch.ts";

type Writer = Pick<Transaction, "select" | "selectDistinct" | "insert" | "update" | "delete">;

// Seven columns an occurrence row: 500 rows bind 3 500 parameters.
const ROWS_PER_INSERT = 500;

/** Inserts the occurrences of `series` on `dates`, leaving any already there untouched. */
async function insertOccurrences(
	tx: Writer,
	series: LoadedSeries,
	dates: readonly IsoDate[],
	now: number,
): Promise<void> {
	const rows = dates.map((date) => ({
		id: crypto.randomUUID(),
		recurringTransactionId: series.id,
		originalDueOn: date,
		dueOn: date,
		currency: series.currency,
		createdAt: now,
		updatedAt: now,
	}));

	await inSequence(rows, ROWS_PER_INSERT, (chunk) =>
		tx.insert(recurringOccurrences).values(chunk).onConflictDoNothing(),
	);
}

/**
 * Sure's `upsert_window` dates: those of `series` from `from` through
 * `through`, but for each one an occurrence already there `stoodInFor`.
 */
async function datesToGenerate(
	tx: Writer,
	series: LoadedSeries,
	from: IsoDate,
	through: IsoDate,
): Promise<IsoDate[]> {
	const reach = halfCycleDays(series.schedule);
	// Wider than the window, so a kept row near its edge takes its nearest date, not one inside.
	const start = addDays(from, -reach);
	const end = addDays(through, reach);
	const rows = await tx
		.select({
			originalDueOn: recurringOccurrences.originalDueOn,
			dueOn: recurringOccurrences.dueOn,
		})
		.from(recurringOccurrences)
		.where(
			and(
				eq(recurringOccurrences.recurringTransactionId, series.id),
				gte(recurringOccurrences.dueOn, start),
				lte(recurringOccurrences.dueOn, end),
			),
		);
	const stoodIn = stoodInFor(series.schedule, rows, start, end);

	return occurrencesBetween(series.schedule, from, through).filter((date) => !stoodIn.has(date));
}

/**
 * Sure's `OccurrenceGenerator#generate!` for every active series, or those of
 * `ids`: one occurrence per due date from the start of the current cycle, so
 * a recent unpaid one exists, never before a manual series' anchor, through
 * `horizonOf`, but for a date an occurrence kept from an earlier schedule
 * already stands for, so a moved due day adds no second occurrence to a paid
 * or overdue cycle. Idempotent: an occurrence already there is left as it
 * is. A series that is not active gets none.
 */
export async function generateOccurrences(
	tx: Writer,
	day: IsoDate,
	ids?: readonly string[],
): Promise<void> {
	const now = Date.now();
	const active = [...(await seriesWithSchedules(tx, ids)).values()].filter(
		(series) => series.status === "active",
	);

	await oneByOne(active, async (series) => {
		const onceOn = onceDateOf(series.schedule.rules, series);

		if (onceOn !== null) {
			// A one-off is payable even when its only date precedes the window.
			await insertOccurrences(tx, series, [onceOn], now);

			return;
		}

		const cycle = cycleFor(series.schedule, day);
		const start = cycle?.start ?? day;
		// A declared bill's anchor is its first due date: no debt before it.
		const from =
			series.manual && series.anchorDate !== null ? maxDate(start, series.anchorDate) : start;

		await insertOccurrences(
			tx,
			series,
			await datesToGenerate(tx, series, from, horizonOf(series.schedule, series, day)),
			now,
		);
	});
}

/** No payment of any state points at the occurrence. */
const unallocated = notExists(
	sql`(select 1 from ${recurringAllocations} where ${recurringAllocations.recurringOccurrenceId} = ${recurringOccurrences.id})`,
);

/** A moved one-off must leave its old occurrence and allocations intact on refusal. */
export async function assertOneOffCanMove(
	tx: Pick<Transaction, "select">,
	id: string,
	from: IsoDate,
): Promise<void> {
	const locked = await tx
		.select({ id: recurringOccurrences.id })
		.from(recurringOccurrences)
		.where(
			and(
				eq(recurringOccurrences.recurringTransactionId, id),
				eq(recurringOccurrences.originalDueOn, from),
				or(ne(recurringOccurrences.status, "scheduled"), not(unallocated)),
			),
		)
		.get();

	if (locked !== undefined) {
		throw new AppError("VALIDATION_ERROR", "This occurrence is closed or has a payment.", [
			{ path: "frequency.onceOn", code: "once_date_locked" },
		]);
	}
}

/**
 * Sure's `regenerate_future!`: the open occurrences of `ids` due today or
 * later that carry no payment go, and the schedule rebuilds them. A paid,
 * skipped or allocated occurrence is history and stays.
 */
export async function regenerateFuture(
	tx: Writer,
	ids: readonly string[],
	day: IsoDate,
	movedFrom?: IsoDate,
): Promise<void> {
	if (ids.length === 0) {
		return;
	}

	await inSequence(ids, KEYS_PER_LOOKUP, (chunk) =>
		tx
			.delete(recurringOccurrences)
			.where(
				and(
					inArray(recurringOccurrences.recurringTransactionId, chunk),
					eq(recurringOccurrences.status, "scheduled"),
					or(
						gte(recurringOccurrences.dueOn, day),
						movedFrom === undefined ? undefined : eq(recurringOccurrences.originalDueOn, movedFrom),
					),
					unallocated,
				),
			),
	);
	await generateOccurrences(tx, day, ids);
}

/**
 * Sure's `pin_amount_on_dates_already_due`: a new price applies from now
 * on, so the open occurrences already due that read the series' amount keep
 * the one they claimed.
 */
export async function pinAmountsAlreadyDue(
	tx: Pick<Transaction, "update">,
	seriesId: string,
	previous: MinorUnits,
	day: IsoDate,
): Promise<void> {
	await tx
		.update(recurringOccurrences)
		.set({ expectedAmount: Math.abs(previous), updatedAt: Date.now() })
		.where(
			and(
				eq(recurringOccurrences.recurringTransactionId, seriesId),
				eq(recurringOccurrences.status, "scheduled"),
				isNull(recurringOccurrences.expectedAmount),
				lte(recurringOccurrences.dueOn, day),
			),
		);
}

/**
 * Sure's `Matcher#run!`, or `run_backfill!` with `backfill`: every open
 * occurrence against the transactions of its window, written through the
 * allocator. A live run reads transactions up to today only.
 */
export async function matchOccurrences(
	tx: Writer,
	day: IsoDate,
	{
		backfill,
		ids,
		accountIds,
	}: {
		backfill: boolean;
		ids?: readonly string[] | undefined;
		accountIds?: readonly string[] | undefined;
	},
): Promise<void> {
	const open = await tx
		.select({
			id: recurringOccurrences.id,
			seriesId: recurringOccurrences.recurringTransactionId,
			dueOn: recurringOccurrences.dueOn,
			snoozedUntil: recurringOccurrences.snoozedUntil,
			expectedAmount: recurringOccurrences.expectedAmount,
		})
		.from(recurringOccurrences)
		.where(
			and(
				eq(recurringOccurrences.status, "scheduled"),
				accountIdFilter(recurringOccurrences.recurringTransactionId, ids),
			),
		)
		.orderBy(recurringOccurrences.dueOn, recurringOccurrences.id);
	const occurrences = open.map((row) => ({
		...row,
		expectedAmount: row.expectedAmount === null ? null : toMinorUnits(row.expectedAmount),
	}));
	const series = await seriesWithSchedules(tx, ids);
	const window = entryWindow(series, occurrences, day, backfill);

	if (window === null) {
		return;
	}

	const found = await matchableTransactions(tx, window, accountIds);
	const rejected = await tx
		.select({
			seriesId: recurringMatchRejections.recurringTransactionId,
			entryId: recurringMatchRejections.entryId,
		})
		.from(recurringMatchRejections);
	const allocated = await tx
		.selectDistinct({
			entryId: sql<string>`${recurringAllocations.entryId}`,
			state: recurringAllocations.state,
			seriesStatus: recurringTransactions.status,
		})
		.from(recurringAllocations)
		.innerJoin(
			recurringOccurrences,
			eq(recurringOccurrences.id, recurringAllocations.recurringOccurrenceId),
		)
		.innerJoin(
			recurringTransactions,
			eq(recurringTransactions.id, recurringOccurrences.recurringTransactionId),
		)
		.where(isNotNull(recurringAllocations.entryId));
	const decisions = matchPayments(
		series,
		occurrences,
		found,
		{
			today: day,
			rejected: new Set(rejected.map((row) => rejectionKey(row.seriesId, row.entryId))),
			confirmedEntryIds: new Set(
				allocated.filter((row) => row.state === "confirmed").map((row) => row.entryId),
			),
			// Sure's `active_allocations`: an ended series' payments hold no split's other side.
			allocatedEntryIds: new Set(
				allocated.filter((row) => row.seriesStatus !== "ended").map((row) => row.entryId),
			),
		},
		{ backfill },
	);
	const byId = new Map(found.map((entry) => [entry.id, entry]));
	const now = Date.now();

	await oneByOne(decisions, (decision) =>
		allocateMatched(tx, decision, byId.get(decision.entryId)!, now),
	);
}

/**
 * Sure's `HistoryBackfiller`: six months of past occurrences for every active
 * series, or those of `ids`, the anchor left aside since history predates
 * it; then a backfill match over every open occurrence, confirmed payments
 * only; then the open occurrences before the current cycle that nothing
 * pays go, since a rebuild reconstructs what happened and invents no debt.
 * Running it twice changes nothing.
 */
export async function backfillOccurrences(
	tx: Writer,
	day: IsoDate,
	ids?: readonly string[],
	accountIds?: readonly string[],
): Promise<void> {
	const now = Date.now();
	const active = [...(await seriesWithSchedules(tx, ids)).values()].filter(
		(series) => series.status === "active",
	);

	await oneByOne(active, async (series) =>
		insertOccurrences(
			tx,
			series,
			await datesToGenerate(tx, series, addMonths(day, -BACKFILL_MONTHS), day),
			now,
		),
	);
	await matchOccurrences(tx, day, { backfill: true, ids, accountIds });
	await oneByOne(active, async (series) => {
		const cycle = cycleFor(series.schedule, day);

		if (cycle === null) {
			return;
		}

		await tx
			.delete(recurringOccurrences)
			.where(
				and(
					eq(recurringOccurrences.recurringTransactionId, series.id),
					eq(recurringOccurrences.status, "scheduled"),
					lt(recurringOccurrences.dueOn, cycle.start),
					unallocated,
				),
			);
	});
}

/** A series' current occurrence, as `/recurring` shows it. */
export type CurrentOccurrence = {
	id: string;
	dueOn: IsoDate;
	/** The due date, or a later snooze. */
	effectiveDueOn: IsoDate;
	status: OccurrenceStatus;
	state: OccurrenceState;
	/** Days past the effective due date in `APP_TIMEZONE` once overdue, else `null`. */
	daysLate: number | null;
};

/**
 * Each series' earliest open occurrence, else its latest, for `series`. A
 * series with none is left out.
 */
export async function currentOccurrences(
	db: Pick<Transaction, "select">,
	series: readonly { id: string; status: RecurringStatus }[],
	day: IsoDate,
): Promise<Map<string, CurrentOccurrence>> {
	const statuses = new Map(series.map((one) => [one.id, one.status]));
	const rows: {
		id: string;
		seriesId: string;
		dueOn: string;
		snoozedUntil: string | null;
		status: OccurrenceStatus;
	}[] = [];

	await inSequence([...statuses.keys()], KEYS_PER_LOOKUP, async (chunk) => {
		rows.push(
			...(await db
				.select({
					id: recurringOccurrences.id,
					seriesId: recurringOccurrences.recurringTransactionId,
					dueOn: recurringOccurrences.dueOn,
					snoozedUntil: recurringOccurrences.snoozedUntil,
					status: recurringOccurrences.status,
				})
				.from(recurringOccurrences)
				.where(inArray(recurringOccurrences.recurringTransactionId, chunk))
				.orderBy(recurringOccurrences.dueOn, recurringOccurrences.id)),
		);
	});

	const found = new Map<string, CurrentOccurrence>();

	for (const row of rows) {
		const held = found.get(row.seriesId);
		const state = occurrenceState(row, statuses.get(row.seriesId)!, day);
		const current: CurrentOccurrence = {
			id: row.id,
			dueOn: row.dueOn,
			effectiveDueOn: effectiveDueOn(row),
			status: row.status,
			state,
			daysLate: state === "overdue" ? daysBetween(effectiveDueOn(row), day) : null,
		};

		// Rows run by date: the first open one stays, else the last closed one.
		if (held === undefined || held.status !== "scheduled") {
			found.set(row.seriesId, current);
		}
	}

	return found;
}

// The day the daily generation last ran, in `APP_TIMEZONE`.
const GENERATED_ON = "recurring_generated_on";

const generatedOn = async (db: Pick<Transaction, "select">) =>
	(
		await db
			.select({ value: settings.value })
			.from(settings)
			.where(eq(settings.key, GENERATED_ON))
			.get()
	)?.value;

/**
 * The first signed-in read of the day generates every active series'
 * occurrences, so a bill due today exists without a sync. The day is claimed
 * in one immediate transaction, as the price run's lease: of two requests
 * racing, one runs. `null` once today's run is claimed, or while
 * « Activer les transactions récurrentes » is off.
 */
export async function startDailyOccurrences(
	deps: ServiceDeps,
): Promise<{ run: () => Promise<void> } | null> {
	const day = today(deps.timeZone);

	// Every page load comes here: a plain read settles it once the day is
	// claimed, and only a due run opens the write transaction.
	if ((await generatedOn(deps.db)) === day) {
		return null;
	}

	const claimed = await deps.db.transaction(
		async (tx) => {
			if ((await generatedOn(tx)) === day) {
				return false;
			}

			const now = Date.now();

			await tx
				.insert(settings)
				.values({ key: GENERATED_ON, value: day, updatedAt: now })
				.onConflictDoUpdate({ target: settings.key, set: { value: day, updatedAt: now } });

			return true;
		},
		{ behavior: "immediate" },
	);

	// Claimed even while the switch is off, as Sure's nightly sweep passes a
	// disabled family by: turned on again, the next sync or day generates.
	return claimed && (await recurringEnabled(deps))
		? {
				run: () =>
					deps.db.transaction((tx) => generateOccurrences(tx, day), { behavior: "immediate" }),
			}
		: null;
}
