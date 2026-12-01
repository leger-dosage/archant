import type { CashFlowRow } from "./cash-flow.ts";
import type { IsoMonth } from "./dates.ts";

import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import { shiftMonth } from "@archant/data/months";

import { sideOf } from "./cash-flow.ts";

/** A counted row as `cashFlowByMonth` groups it: a category's side of a calendar month. */
export type MonthlyCashFlowRow = CashFlowRow & { month: IsoMonth };

/** A side's monthly figures, positive; `null` when no month holds a line of that side. */
type SideStats = { median: MinorUnits | null; average: MinorUnits | null };

/** Sure's `StatRow`s of one key: its income and its expense side. */
export type Stats = { income: SideStats; expense: SideStats };

/** The median of minor-unit amounts, rounded to the minor unit; `null` for none. */
export function medianOf(values: readonly MinorUnits[]): MinorUnits | null {
	if (values.length === 0) {
		return null;
	}

	const sorted = values.toSorted((a, b) => a - b);
	// The middle value of an odd count, the two middle values of an even one.
	const middle = sorted.slice((sorted.length - 1) >> 1, (sorted.length >> 1) + 1);

	return toMinorUnits(Math.round(middle.reduce((sum, value) => sum + value, 0) / middle.length));
}

/** The mean of minor-unit amounts, rounded to the minor unit; `null` for none. */
export function averageOf(values: readonly MinorUnits[]): MinorUnits | null {
	if (values.length === 0) {
		return null;
	}

	return toMinorUnits(Math.round(values.reduce((sum, value) => sum + value, 0) / values.length));
}

/** Each side's monthly sums of `rows`, signed. */
function sumsOf(rows: readonly MonthlyCashFlowRow[]) {
	const sums: Record<keyof Stats, Map<IsoMonth, number>> = {
		income: new Map(),
		expense: new Map(),
	};

	for (const row of rows) {
		const side = sums[sideOf(row.amount)];
		side.set(row.month, (side.get(row.month) ?? 0) + row.amount);
	}

	return sums;
}

const absolute = (total: number): MinorUnits => toMinorUnits(Math.abs(total));

/**
 * Sure's `IncomeStatement::FamilyStats` by month: every counted row of the
 * history, the current and future months included, each on the side of its
 * sign, summed per calendar month. A refund is income in its month, so a
 * month whose refunds cancel its spending keeps both figures. Each side
 * takes Sure's `PERCENTILE_CONT(0.5)` and `AVG` over `period_totals`, then
 * `ABS`: over the months holding a line of it.
 */
export function familyStats(rows: readonly MonthlyCashFlowRow[]): Stats {
	const sums = sumsOf(rows);

	const sideStats = (side: keyof Stats): SideStats => {
		const totals = [...sums[side].values()].map(absolute);

		return { median: medianOf(totals), average: averageOf(totals) };
	};

	return { income: sideStats("income"), expense: sideStats("expense") };
}

/** How many months `to` lies after `from`. */
const monthsBetween = (from: IsoMonth, to: IsoMonth): number =>
	(Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
	Number(to.slice(5, 7)) -
	Number(from.slice(5, 7));

/** Sure's averaging window since #5018: twelve months at most. */
const AVERAGE_WINDOW = 12;

/**
 * Sure's `avg` since #5018: a side's sums over every month from its first
 * one to `end`, the last twelve at most, a month without a line counting as
 * zero. `end` is the side's latest month, or the household's latest past
 * month when later, so the unfinished current month counts only once it
 * holds a line, and a category used once years ago is not spread over them.
 */
function windowedAverage(sums: ReadonlyMap<IsoMonth, number>, lastPast: IsoMonth) {
	const months = [...sums.keys()].toSorted();
	const first = months[0];
	const latest = months.at(-1);

	if (first === undefined || latest === undefined) {
		return null;
	}

	const end = latest > lastPast ? latest : lastPast;
	const start = shiftMonth(end, 1 - AVERAGE_WINDOW);
	const from = first > start ? first : start;
	const total = [...sums]
		.filter(([month]) => month >= from)
		.reduce((sum, [, amount]) => sum + amount, 0);

	return toMinorUnits(Math.round(Math.abs(total) / (monthsBetween(from, end) + 1)));
}

/**
 * Sure's `IncomeStatement::CategoryStats`: `familyStats` per category, a
 * row's own category only, so a parent never takes its children's rows.
 * The median keeps `familyStats`' rule; the average is `windowedAverage`'s,
 * its end reading `currentMonth`, the month `rows` are grouped in today, as
 * Sure's `bounds`: the latest month before it holding any counted row, the
 * month before it without one. Uncategorised rows have the `null` key; a
 * category without a counted row has none.
 */
export function categoryStats(
	rows: readonly MonthlyCashFlowRow[],
	currentMonth: IsoMonth,
): Map<string | null, Stats> {
	const byCategory = new Map<string | null, MonthlyCashFlowRow[]>();
	let lastPast = shiftMonth(currentMonth, -1);
	let anyPast = false;

	for (const row of rows) {
		const own = byCategory.get(row.categoryId);

		if (own === undefined) {
			byCategory.set(row.categoryId, [row]);
		} else {
			own.push(row);
		}

		if (row.month < currentMonth && (!anyPast || row.month > lastPast)) {
			lastPast = row.month;
			anyPast = true;
		}
	}

	return new Map(
		[...byCategory].map(([id, categoryRows]) => {
			const sums = sumsOf(categoryRows);
			const sideStats = (side: keyof Stats): SideStats => ({
				median: medianOf([...sums[side].values()].map(absolute)),
				average: windowedAverage(sums[side], lastPast),
			});

			return [id, { income: sideStats("income"), expense: sideStats("expense") }];
		}),
	);
}
