import type { IsoDate } from "../dates.ts";

import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import { daysInMonth } from "@archant/data/months";
import { LAST_DAY_OF_MONTH } from "@archant/data/recurring";

import { addDays, addMonths, daysBetween, weekdayOf, withDay } from "../dates.ts";

/**
 * Sure's `Schedule::DAY_MATCH_TOLERANCE`: how far a payment may land from its
 * occurrence and still be it, shared by detection and the matcher.
 */
export const DAY_MATCH_TOLERANCE = 2;

// Sure's `SEARCH_CAP_DAYS`: `firstOccurrenceAfter` gives up after ten years.
const SEARCH_CAP_DAYS = 366 * 10;

export const DAYS_PER_YEAR = 365.25;

/**
 * One of Sure's `RecurrenceRule` shapes, as the database checks them: a
 * weekly rule falls on a weekday, 0 being Sunday; a monthly one on a day of
 * the month, −1 for its last; a yearly one on a day of a month.
 */
export type RecurrenceRule =
	| { frequency: "weekly"; interval: number; weekday: number }
	| { frequency: "monthly"; interval: number; dayOfMonth: number }
	| { frequency: "yearly"; interval: number; dayOfMonth: number; monthOfYear: number };

/**
 * Sure's `Schedule` with the weekend adjustment `none`, no end date and no
 * nth weekday, which no Sure screen sets.
 */
export type Schedule = {
	/** Never empty: every series has at least one rule. */
	rules: readonly RecurrenceRule[];
	/** Which week, month or year an every-N rule falls in: `anchor_date ?? last_occurrence_date`. */
	anchorDate: IsoDate;
	/** Sure's `after_count`: the first this many occurrences from the anchor, then none. */
	endAfterCount: number | null;
	/** What Sure's legacy shims read for a plain monthly series. */
	expectedDayOfMonth: number;
};

/** Never negative, as Ruby's `%` for a positive divisor. */
const modulo = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;

const yearOf = (date: IsoDate) => Number(date.slice(0, 4));

const monthOf = (date: IsoDate) => Number(date.slice(5, 7));

const monthIndex = (date: IsoDate) => yearOf(date) * 12 + monthOf(date);

const firstOfMonth = (date: IsoDate) => `${date.slice(0, 8)}01`;

const sortedUnique = (dates: readonly IsoDate[]) => [...new Set(dates)].toSorted();

/** The rule's day in the month `date` falls in: the last for −1, else clamped to the month's end. */
function dateInMonth(dayOfMonth: number, date: IsoDate): IsoDate {
	return withDay(date, dayOfMonth === LAST_DAY_OF_MONTH ? 31 : dayOfMonth);
}

/** Every `7 × interval` days from the anchor's week, backward as well as forward. */
function weeklyOccurrences(
	rule: Extract<RecurrenceRule, { frequency: "weekly" }>,
	anchor: IsoDate,
	start: IsoDate,
	end: IsoDate,
): IsoDate[] {
	const step = 7 * rule.interval;
	const base = addDays(anchor, modulo(rule.weekday - weekdayOf(anchor), 7));
	const found: IsoDate[] = [];

	for (
		let cursor = addDays(base, Math.ceil(daysBetween(base, start) / step) * step);
		cursor <= end;
		cursor = addDays(cursor, step)
	) {
		found.push(cursor);
	}

	return found;
}

/** Every `interval` months from the anchor's month, clamped to each month's end. */
function monthlyOccurrences(
	rule: Extract<RecurrenceRule, { frequency: "monthly" }>,
	anchor: IsoDate,
	start: IsoDate,
	end: IsoDate,
): IsoDate[] {
	const found: IsoDate[] = [];

	for (let month = firstOfMonth(start); month <= end; month = addMonths(month, 1)) {
		const date = dateInMonth(rule.dayOfMonth, month);

		if (
			modulo(monthIndex(month) - monthIndex(anchor), rule.interval) === 0 &&
			date >= start &&
			date <= end
		) {
			found.push(date);
		}
	}

	return found;
}

/** Every `interval` years from the anchor's year. */
function yearlyOccurrences(
	rule: Extract<RecurrenceRule, { frequency: "yearly" }>,
	anchor: IsoDate,
	start: IsoDate,
	end: IsoDate,
): IsoDate[] {
	const found: IsoDate[] = [];

	for (let year = yearOf(start); year <= yearOf(end); year += 1) {
		const month = `${String(year).padStart(4, "0")}-${String(rule.monthOfYear).padStart(2, "0")}-01`;
		const date = dateInMonth(rule.dayOfMonth, month);

		if (modulo(year - yearOf(anchor), rule.interval) === 0 && date >= start && date <= end) {
			found.push(date);
		}
	}

	return found;
}

/** One rule's dates from `start` to `end`, both included, before any end. */
function rawOccurrences(
	rule: RecurrenceRule,
	anchor: IsoDate,
	start: IsoDate,
	end: IsoDate,
): IsoDate[] {
	switch (rule.frequency) {
		case "weekly":
			return weeklyOccurrences(rule, anchor, start, end);
		case "monthly":
			return monthlyOccurrences(rule, anchor, start, end);
		default:
			return yearlyOccurrences(rule, anchor, start, end);
	}
}

/** Sure's `lifetime_occurrences`: the first `endAfterCount` occurrences from the anchor, up to `through`. */
function lifetime(schedule: Schedule, endAfterCount: number, through: IsoDate): IsoDate[] {
	const last = through > schedule.anchorDate ? through : schedule.anchorDate;

	return sortedUnique(
		schedule.rules.flatMap((rule) =>
			rawOccurrences(rule, schedule.anchorDate, schedule.anchorDate, last),
		),
	).slice(0, endAfterCount);
}

/** Sure's `ended_before?`: every payment of an installment falls by `date`. */
function endedBefore(schedule: Schedule, date: IsoDate): boolean {
	return (
		schedule.endAfterCount !== null &&
		lifetime(schedule, schedule.endAfterCount, date).length >= schedule.endAfterCount
	);
}

/** Sure's `longest_period_days`: the longest gap between two occurrences of a rule, padded. */
function longestPeriodDays(schedule: Schedule): number {
	const PERIOD_DAYS = { weekly: 7, monthly: 31, yearly: 366 } as const;

	return (
		Math.max(...schedule.rules.map((rule) => PERIOD_DAYS[rule.frequency] * rule.interval)) + 40
	);
}

/** Every occurrence from `start` to `end`, both included, sorted, an installment's past its count left out. */
export function occurrencesBetween(schedule: Schedule, start: IsoDate, end: IsoDate): IsoDate[] {
	if (start > end) {
		return [];
	}

	if (schedule.endAfterCount !== null) {
		return lifetime(schedule, schedule.endAfterCount, end).filter(
			(date) => date >= start && date <= end,
		);
	}

	return sortedUnique(
		schedule.rules.flatMap((rule) => rawOccurrences(rule, schedule.anchorDate, start, end)),
	);
}

/** The first occurrence strictly after `date`; `null` once an installment has ended, or ten years on. */
export function firstOccurrenceAfter(schedule: Schedule, date: IsoDate): IsoDate | null {
	const window = longestPeriodDays(schedule);
	const cap = addDays(date, SEARCH_CAP_DAYS);

	for (let cursor = addDays(date, 1); cursor <= cap; cursor = addDays(cursor, window + 1)) {
		const windowEnd = addDays(cursor, window);
		const [found] = occurrencesBetween(schedule, cursor, windowEnd);

		if (found !== undefined) {
			return found;
		}

		if (endedBefore(schedule, windowEnd)) {
			return null;
		}
	}

	return null;
}

/** A cycle: from an occurrence, included, to the next one, left out. */
export type Cycle = { start: IsoDate; end: IsoDate };

/**
 * Sure's `cycle_for`: from the last occurrence on or before `date` to the
 * next one; a monthly bill's cycle is its billing month. `null` when an
 * installment has no occurrence around `date`.
 */
export function cycleFor(schedule: Schedule, date: IsoDate): Cycle | null {
	const window = longestPeriodDays(schedule);
	const from = addDays(date, -window * 2);
	const start =
		occurrencesBetween(schedule, from, date).at(-1) ??
		firstOccurrenceAfter(schedule, addDays(from, -1));

	if (start === null) {
		return null;
	}

	const end = firstOccurrenceAfter(schedule, start);

	return end === null ? null : { start, end };
}

/** Sure's `occurrences_per_year`, summed over the rules: a float, never money. */
export function occurrencesPerYear(schedule: Schedule): number {
	return schedule.rules.reduce((sum, rule) => {
		switch (rule.frequency) {
			case "weekly":
				return sum + DAYS_PER_YEAR / (7 * rule.interval);
			case "monthly":
				return sum + 12 / rule.interval;
			default:
				return sum + 1 / rule.interval;
		}
	}, 0);
}

/**
 * Sure's `half_cycle`: just under half the cycle, at least a day. The matcher's
 * window and generation's stand-ins both reach this far, so they agree on
 * which cycle a date belongs to.
 */
export function halfCycleDays(schedule: Schedule): number {
	const cycleDays = Math.floor(DAYS_PER_YEAR / occurrencesPerYear(schedule));

	return Math.max(Math.floor((cycleDays - 1) / 2), 1);
}

/**
 * Sure's `OccurrenceGenerator#stood_in_for`: the dates of `schedule` that a
 * row of `rows`, all due between `start` and `end`, already stands for. A row
 * whose original date the schedule no longer produces, kept by an edit as
 * paid, skipped or past due, is its cycle: it stands for the one scheduled
 * date nearest its due date within `halfCycleDays`, the earlier on a tie, so
 * a close second day of the schedule is still generated. A row the schedule
 * produces stands for nothing.
 */
export function stoodInFor(
	schedule: Schedule,
	rows: readonly { originalDueOn: IsoDate; dueOn: IsoDate }[],
	start: IsoDate,
	end: IsoDate,
): Set<IsoDate> {
	const reach = halfCycleDays(schedule);
	const nearby = occurrencesBetween(schedule, start, end);
	const current = new Set(nearby);
	const stoodIn = new Set<IsoDate>();

	for (const row of rows) {
		if (current.has(row.originalDueOn)) {
			continue;
		}

		const distance = (date: IsoDate) => Math.abs(daysBetween(date, row.dueOn));
		// `nearby` is sorted, so the first of the nearest is the earlier.
		const nearest = nearby
			.filter((date) => distance(date) <= reach)
			.reduce<IsoDate | null>(
				(best, date) => (best === null || distance(date) < distance(best) ? date : best),
				null,
			);

		if (nearest !== null) {
			stoodIn.add(nearest);
		}
	}

	return stoodIn;
}

/** A non-negative exact fraction of minor units: numerator over denominator. */
type Fraction = readonly [bigint, bigint];

/**
 * Sure's `monthly_equivalent_amount` before any rounding: `|amount| ×
 * occurrencesPerYear / 12` as an exact fraction, a weekly rule counting
 * 1461 / (28 × interval) a year, so the float of `occurrencesPerYear` never
 * touches money.
 */
function monthlyFraction(rules: readonly RecurrenceRule[], amount: MinorUnits): Fraction {
	const [numerator, denominator] = rules.reduce<[bigint, bigint]>(
		([sumNumerator, sumDenominator], rule) => {
			const interval = BigInt(rule.interval);
			const [ruleNumerator, ruleDenominator] =
				rule.frequency === "weekly"
					? [1461n, 28n * interval]
					: rule.frequency === "monthly"
						? [12n, interval]
						: [1n, interval];

			return [
				sumNumerator * ruleDenominator + ruleNumerator * sumDenominator,
				sumDenominator * ruleDenominator,
			];
		},
		[0n, 1n],
	);

	return [BigInt(Math.abs(amount)) * numerator, 12n * denominator];
}

/** Half up to the minor unit, as Sure's `number_to_currency` shows it. */
function roundHalfUp([numerator, denominator]: Fraction): MinorUnits {
	return toMinorUnits(Number((2n * numerator + denominator) / (2n * denominator)));
}

/**
 * Sure's `monthly_equivalent_amount` for one series, rounded half up to the
 * minor unit.
 */
export function monthlyEquivalent(
	rules: readonly RecurrenceRule[],
	amount: MinorUnits,
): MinorUnits {
	return roundHalfUp(monthlyFraction(rules, amount));
}

/**
 * Sure's `load_subscription_rollup`: the unrounded monthly equivalents
 * summed, then `monthly` and `annual = 12 × sum` each rounded once, so a 10 €
 * weekly bill reads 521,79 € a year rather than 12 × 43,48 €.
 */
export function monthlyRollup(
	series: readonly { rules: readonly RecurrenceRule[]; amount: MinorUnits }[],
): { monthly: MinorUnits; annual: MinorUnits } {
	const sum = series.reduce<Fraction>(
		([sumNumerator, sumDenominator], { rules, amount }) => {
			const [numerator, denominator] = monthlyFraction(rules, amount);

			return [
				sumNumerator * denominator + numerator * sumDenominator,
				sumDenominator * denominator,
			];
		},
		[0n, 1n],
	);

	return { monthly: roundHalfUp(sum), annual: roundHalfUp([12n * sum[0], sum[1]]) };
}

/**
 * Sure's `annualized_cost`: the average of `count` payments summing to
 * `total`, unrounded, times `occurrencesPerYear`, rounded once half up, as
 * Sure multiplies its `BigDecimal` average before `Money` rounds it.
 */
export function annualizedAverage(
	rules: readonly RecurrenceRule[],
	total: MinorUnits,
	count: number,
): MinorUnits {
	const [numerator, denominator] = monthlyFraction(rules, total);

	return roundHalfUp([12n * numerator, denominator * BigInt(count)]);
}

/**
 * Sure's installment plan end in `default_horizon`: `count + 1` cycles of the
 * schedule, each rounded up to whole days, from `start`, so the horizon holds
 * an installment's last payment.
 */
export function planEnd(schedule: Schedule, start: IsoDate, count: number): IsoDate {
	return addDays(start, Math.ceil(DAYS_PER_YEAR / occurrencesPerYear(schedule)) * (count + 1));
}

/**
 * Sure's `matches_day?`: whether one of a rule's own occurrences lies within
 * 2 days of `date`, or on it exactly for a weekly rule, so an every-N cadence
 * refuses a date in the wrong cycle and an ended installment claims none.
 */
export function matchesDay(schedule: Schedule, date: IsoDate): boolean {
	return schedule.rules.some((rule) => {
		const tolerance = rule.frequency === "weekly" ? 0 : DAY_MATCH_TOLERANCE;

		return rawOccurrences(
			rule,
			schedule.anchorDate,
			addDays(date, -tolerance),
			addDays(date, tolerance),
		).some(
			(occurrence) =>
				schedule.endAfterCount === null ||
				lifetime(schedule, schedule.endAfterCount, occurrence).includes(occurrence),
		);
	});
}

/**
 * Sure's `legacy_monthly?`: one monthly rule every month on a day other than
 * the last, never ending. Only it keeps the pre-rules date math.
 */
function isPlainMonthly(schedule: Schedule): boolean {
	const rule = schedule.rules[0]!;

	return (
		schedule.rules.length === 1 &&
		rule.frequency === "monthly" &&
		rule.interval === 1 &&
		rule.dayOfMonth !== LAST_DAY_OF_MONTH &&
		schedule.endAfterCount === null
	);
}

/**
 * Sure's shim `next_occurrence_after`: a plain monthly series' day in the
 * month after `date`'s, clamped to its end, so a bill due on the 28th paid
 * late on 2 March is next due on 28 April; any other takes its schedule's
 * first occurrence after `date`.
 */
export function nextOccurrenceAfter(schedule: Schedule, date: IsoDate): IsoDate | null {
	return isPlainMonthly(schedule)
		? withDay(addMonths(firstOfMonth(date), 1), schedule.expectedDayOfMonth)
		: firstOccurrenceAfter(schedule, date);
}

/**
 * Sure's shim `next_occurrence_from_today`: a plain monthly series' day this
 * month when still ahead, else next month's. Its quirk is kept: a day the
 * month lacks skips to the next month, so the 31st on 21 September is 31 October.
 */
export function nextOccurrenceFromToday(schedule: Schedule, today: IsoDate): IsoDate | null {
	if (!isPlainMonthly(schedule)) {
		return firstOccurrenceAfter(schedule, today);
	}

	const day = schedule.expectedDayOfMonth;
	const thisMonth = withDay(today, day);

	return day <= daysInMonth(yearOf(today), monthOf(today)) && thisMonth > today
		? thisMonth
		: withDay(addMonths(firstOfMonth(today), 1), day);
}

/**
 * A series' first date that is `today` or later: for a plain monthly series
 * its day this month, else next month's, clamped, as Spec 9.2; for any other
 * its schedule's first occurrence from today.
 */
export function dueFrom(schedule: Schedule, today: IsoDate): IsoDate | null {
	if (!isPlainMonthly(schedule)) {
		return firstOccurrenceAfter(schedule, addDays(today, -1));
	}

	const thisMonth = withDay(today, schedule.expectedDayOfMonth);

	return thisMonth >= today
		? thisMonth
		: withDay(addMonths(firstOfMonth(today), 1), schedule.expectedDayOfMonth);
}

/** A series' one rule, monthly on `day`, as detection and « Ajouter aux récurrences » write it. */
export function monthlyOn(day: number): RecurrenceRule {
	return { frequency: "monthly", interval: 1, dayOfMonth: day };
}
