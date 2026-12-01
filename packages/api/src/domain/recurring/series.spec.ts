import type { RecurringCandidate } from "./identifier.ts";
import type { StoredSeries } from "./series.ts";

import { describe, expect, it } from "vitest";

import { toMinorUnits } from "@archant/data/money";

import {
	cleanerSteps,
	currentNextDate,
	nextDateFrom,
	nextExpectedDate,
	occurrencesOf,
	refreshSeries,
	scheduleOf,
	staleBefore,
	syncMonthlyRuleDay,
} from "./series.ts";

const TODAY = "2026-09-21";

function row(
	date: string,
	overrides: Partial<RecurringCandidate & { id: string }> = {},
): RecurringCandidate & { id: string } {
	return {
		id: `e-${date}`,
		accountId: "a1",
		date,
		amount: toMinorUnits(-1399),
		currency: "EUR",
		label: "NETFLIX.COM",
		merchantId: "netflix",
		transfer: null,
		...overrides,
	};
}

const monthly = (day: number, interval = 1) =>
	({ frequency: "monthly", interval, dayOfMonth: day }) as const;

/** A plain monthly series on its expected day, unless `overrides` gives its rules. */
function series(overrides: Partial<StoredSeries> = {}): StoredSeries {
	return {
		rules: [monthly(overrides.expectedDayOfMonth ?? 5)],
		anchorDate: null,
		endAfterCount: null,
		schedulePinnedAt: null,
		id: "s1",
		accountId: "a1",
		merchantId: null,
		destinationAccountId: null,
		labelKey: "prlv netflix",
		label: "PRLV NETFLIX",
		amount: toMinorUnits(-1399),
		currency: "EUR",
		status: "suggested",
		manual: false,
		dedupScope: "",
		expectedAmountMin: null,
		expectedAmountMax: null,
		expectedAmountAvg: null,
		expectedDayOfMonth: 5,
		lastOccurrenceDate: "2026-09-05",
		nextExpectedDate: "2026-10-05",
		occurrenceCount: 3,
		...overrides,
	};
}

describe("occurrencesOf", () => {
	const noMerchant = { merchantId: null, label: "PRLV NETFLIX" };

	it("reads three months back for a suggested series, six for an active or manual one", () => {
		const candidates = ["2026-03-04", "2026-04-05", "2026-06-04", "2026-06-05", "2026-09-05"].map(
			(date) => row(date, noMerchant),
		);
		const datesOf = (stored: StoredSeries) =>
			occurrencesOf(stored, candidates, "2026-09-05").map((found) => found.date);

		expect(datesOf(series())).toEqual(["2026-06-05", "2026-09-05"]);
		expect(datesOf(series({ status: "active" }))).toEqual([
			"2026-04-05",
			"2026-06-04",
			"2026-06-05",
			"2026-09-05",
		]);
		expect(datesOf(series({ manual: true }))).toHaveLength(4);
	});

	it("keeps transactions within 2 days of the expected day, across the month end", () => {
		const candidates = ["2026-08-07", "2026-08-08", "2026-08-30", "2026-08-29"].map((date) =>
			row(date, noMerchant),
		);

		expect(
			occurrencesOf(series({ expectedDayOfMonth: 5 }), candidates, TODAY).map(
				(found) => found.date,
			),
		).toEqual(["2026-08-07"]);
		expect(
			occurrencesOf(series({ expectedDayOfMonth: 1 }), candidates, TODAY).map(
				(found) => found.date,
			),
		).toEqual(["2026-08-30"]);
	});

	it("keeps half to twice the series' amount, both included", () => {
		const candidates = [-699, -700, -2798, -2799, 1399].map((amount) =>
			row("2026-09-05", { ...noMerchant, amount: toMinorUnits(amount) }),
		);

		expect(
			occurrencesOf(series({ amount: toMinorUnits(-1399) }), candidates, TODAY).map(
				(found) => found.amount,
			),
		).toEqual([-700, -2798]);
	});

	it("keeps only the series' account, key and currency, every transfer side left out", () => {
		const candidates = [
			row("2026-09-05"),
			row("2026-09-05", { ...noMerchant, accountId: "a2" }),
			row("2026-09-05", { ...noMerchant, currency: "USD" }),
			row("2026-09-05", {
				...noMerchant,
				transfer: { kind: "internal_move", status: "confirmed", intoAccountId: "s9" },
			}),
			row("2026-09-05", {
				...noMerchant,
				transfer: { kind: "loan_payment", status: "confirmed", intoAccountId: "l1" },
			}),
		];

		expect(occurrencesOf(series(), candidates, TODAY)).toEqual([]);
	});

	it("keeps a recurring transfer's outflows from its account into its destination, whatever their label", () => {
		const transfer = series({ destinationAccountId: "l1", merchantId: null, labelKey: null });
		const paid = row("2026-09-05", {
			label: "VIR SEPA",
			transfer: { kind: "loan_payment", status: "confirmed", intoAccountId: "l1" },
		});
		const candidates = [
			paid,
			row("2026-08-05", {
				transfer: { kind: "internal_move", status: "confirmed", intoAccountId: "s9" },
			}),
			row("2026-07-05", {
				amount: toMinorUnits(1399),
				transfer: { kind: "loan_payment", status: "confirmed", intoAccountId: null },
			}),
			row("2026-07-05"),
			row("2026-06-05", {
				accountId: "a2",
				transfer: { kind: "loan_payment", status: "confirmed", intoAccountId: "l1" },
			}),
		];

		expect(occurrencesOf(transfer, candidates, TODAY)).toEqual([paid]);
	});

	it("keeps any account's transactions for a series without an account", () => {
		const candidates = [
			row("2026-08-05", { ...noMerchant, accountId: "a1" }),
			row("2026-09-05", { ...noMerchant, accountId: "a2" }),
		];

		expect(occurrencesOf(series({ accountId: null }), candidates, TODAY)).toEqual(candidates);
	});

	it("orders them by date, same days in the caller's order", () => {
		const candidates = [
			row("2026-09-05", { ...noMerchant, label: "prlv netflix" }),
			row("2026-08-05", noMerchant),
			row("2026-09-05", { ...noMerchant, label: "Prlv Netflix" }),
		];

		expect(occurrencesOf(series(), candidates, TODAY).map((found) => found.label)).toEqual([
			"PRLV NETFLIX",
			"prlv netflix",
			"Prlv Netflix",
		]);
	});
});

describe("scheduleOf", () => {
	it("anchors on the anchor date, else the last occurrence date", () => {
		expect(scheduleOf(series())).toEqual({
			rules: [monthly(5)],
			anchorDate: "2026-09-05",
			endAfterCount: null,
			expectedDayOfMonth: 5,
		});
		expect(scheduleOf(series({ anchorDate: "2026-02-05", endAfterCount: 3 }))).toMatchObject({
			anchorDate: "2026-02-05",
			endAfterCount: 3,
		});
	});
});

/** Three monthly payments on the 5th from 5 January 2026. */
const installment = { rules: [monthly(5)], anchorDate: "2026-01-05", endAfterCount: 3 };

describe("nextExpectedDate", () => {
	it("takes a plain monthly series' day in the month after the row's, the schedule's for any other", () => {
		expect(nextExpectedDate(series({ expectedDayOfMonth: 28 }), "2026-03-02")).toBe("2026-04-28");
		expect(nextExpectedDate(series({ expectedDayOfMonth: 31 }), "2026-01-15")).toBe("2026-02-28");
		expect(nextExpectedDate(series({ expectedDayOfMonth: 31 }), "2028-01-15")).toBe("2028-02-29");
		expect(nextExpectedDate(series({ expectedDayOfMonth: 1 }), "2026-08-31")).toBe("2026-09-01");
		expect(
			nextExpectedDate(series({ rules: [monthly(10, 3)], anchorDate: "2026-02-10" }), "2026-05-12"),
		).toBe("2026-08-10");
	});

	it("keeps the last date once an installment has ended", () => {
		expect(nextExpectedDate(series(installment), "2026-03-05")).toBe("2026-03-05");
	});
});

describe("nextDateFrom", () => {
	it("takes the series' first date from today on", () => {
		expect(nextDateFrom(series({ expectedDayOfMonth: 21 }), TODAY)).toBe("2026-09-21");
		expect(nextDateFrom(series(installment), TODAY)).toBeNull();
	});
});

describe("currentNextDate", () => {
	it("keeps a next date from today on, and moves a past one", () => {
		expect(currentNextDate(series({ expectedDayOfMonth: 21 }), "2026-09-21", TODAY)).toBe(
			"2026-09-21",
		);
		expect(currentNextDate(series(), "2026-10-05", TODAY)).toBe("2026-10-05");
		expect(currentNextDate(series({ expectedDayOfMonth: 15 }), "2026-08-15", TODAY)).toBe(
			"2026-10-15",
		);
	});

	it("keeps a past date once an installment has ended", () => {
		expect(currentNextDate(series(installment), "2026-03-05", TODAY)).toBe("2026-03-05");
	});
});

describe("syncMonthlyRuleDay", () => {
	it("moves a plain monthly rule to the detected day", () => {
		expect(syncMonthlyRuleDay([monthly(5)], 8)).toEqual([monthly(8)]);
	});

	it("moves nothing else", () => {
		expect(syncMonthlyRuleDay([monthly(5)], 5)).toBeNull();
		expect(syncMonthlyRuleDay([monthly(-1)], 8)).toBeNull();
		expect(syncMonthlyRuleDay([monthly(5, 3)], 8)).toBeNull();
		expect(syncMonthlyRuleDay([{ frequency: "weekly", interval: 1, weekday: 1 }], 8)).toBeNull();
		expect(syncMonthlyRuleDay([monthly(1), monthly(15)], 8)).toBeNull();
	});
});

describe("refreshSeries", () => {
	const noMerchant = { merchantId: null, label: "PRLV NETFLIX" };

	it("rewrites count, latest date and label from the current transactions", () => {
		expect(
			refreshSeries(
				series({ occurrenceCount: 5 }),
				[
					row("2026-08-05", noMerchant),
					row("2026-09-04", { ...noMerchant, label: "prlv netflix" }),
				],
				TODAY,
			),
		).toEqual({
			label: "prlv netflix",
			lastOccurrenceDate: "2026-09-04",
			nextExpectedDate: "2026-10-05",
			occurrenceCount: 2,
			band: null,
		});
	});

	it("takes the band of an active manual series from six months of its transactions", () => {
		const candidates = [
			row("2026-04-05", { ...noMerchant, amount: toMinorUnits(-1300) }),
			row("2026-03-05", { ...noMerchant, amount: toMinorUnits(-1000) }),
			row("2026-08-06", { ...noMerchant, amount: toMinorUnits(-1500) }),
			row("2026-09-05", { ...noMerchant, amount: toMinorUnits(-2798) }),
			row("2026-09-05", { ...noMerchant, amount: toMinorUnits(-2799) }),
			row("2026-07-08", { ...noMerchant, amount: toMinorUnits(-1399) }),
		];

		expect(
			refreshSeries(series({ status: "active", manual: true }), candidates, TODAY),
		).toMatchObject({
			lastOccurrenceDate: "2026-09-05",
			occurrenceCount: 3,
			band: { expectedAmountMin: -2798, expectedAmountMax: -1300, expectedAmountAvg: -1866 },
		});
		expect(refreshSeries(series({ status: "active" }), candidates, TODAY)).toMatchObject({
			band: null,
		});
		expect(
			refreshSeries(series({ status: "inactive", manual: true }), candidates, TODAY),
		).toMatchObject({ band: null });
	});

	it("moves the next date of an active or manual series from today on, not a suggested one's", () => {
		const candidates = [row("2026-07-15", noMerchant)];
		const late = { expectedDayOfMonth: 15, lastOccurrenceDate: "2026-07-15" };

		expect(refreshSeries(series({ ...late, status: "active" }), candidates, TODAY)).toMatchObject({
			nextExpectedDate: "2026-10-15",
			occurrenceCount: 1,
		});
		expect(refreshSeries(series({ ...late, manual: true }), candidates, TODAY)).toMatchObject({
			nextExpectedDate: "2026-10-15",
		});
		expect(refreshSeries(series(late), candidates, TODAY)).toMatchObject({
			nextExpectedDate: "2026-08-15",
		});
	});

	it("keeps a manual series' last date and count with no row left, a declared bill's dates included", () => {
		expect(
			refreshSeries(
				series({
					status: "active",
					manual: true,
					lastOccurrenceDate: "2026-11-05",
					nextExpectedDate: "2026-11-05",
					occurrenceCount: 0,
				}),
				[],
				TODAY,
			),
		).toEqual({
			label: "PRLV NETFLIX",
			lastOccurrenceDate: "2026-11-05",
			nextExpectedDate: "2026-11-05",
			occurrenceCount: 0,
			band: null,
		});
	});

	it("moves a manual series' passed next date from today on, with no row left", () => {
		expect(
			refreshSeries(
				series({
					status: "active",
					manual: true,
					lastOccurrenceDate: "2026-02-05",
					nextExpectedDate: "2026-03-05",
					occurrenceCount: 4,
				}),
				[],
				TODAY,
			),
		).toEqual({
			label: "PRLV NETFLIX",
			lastOccurrenceDate: "2026-02-05",
			nextExpectedDate: "2026-10-05",
			occurrenceCount: 4,
			band: null,
		});
	});

	it("reads the rows its schedule matches, and dates the next one from it", () => {
		const quarterly = series({
			status: "active",
			rules: [monthly(10, 3)],
			anchorDate: "2026-03-10",
			expectedDayOfMonth: 10,
		});

		expect(
			refreshSeries(
				quarterly,
				[row("2026-06-11", noMerchant), row("2026-07-10", noMerchant)],
				TODAY,
			),
		).toEqual({
			label: "PRLV NETFLIX",
			lastOccurrenceDate: "2026-06-11",
			nextExpectedDate: "2026-12-10",
			occurrenceCount: 1,
			band: null,
		});
	});

	it("leaves a suggested series with no row left in its window as it is, as Sure's identifier", () => {
		const kept = {
			label: "PRLV NETFLIX",
			lastOccurrenceDate: "2026-09-05",
			nextExpectedDate: "2026-10-05",
			occurrenceCount: 3,
			band: null,
		};

		expect(refreshSeries(series(), [], TODAY)).toEqual(kept);
		expect(
			refreshSeries(
				series({ lastOccurrenceDate: "2026-06-20", nextExpectedDate: "2026-07-20" }),
				[row("2026-06-05", noMerchant)],
				TODAY,
			),
		).toEqual({ ...kept, lastOccurrenceDate: "2026-06-20", nextExpectedDate: "2026-07-20" });
	});

	it("keeps any other series with no row left, count 0, an active one due from today on", () => {
		expect(refreshSeries(series({ status: "inactive" }), [], TODAY)).toEqual({
			label: "PRLV NETFLIX",
			lastOccurrenceDate: "2026-09-05",
			nextExpectedDate: "2026-10-05",
			occurrenceCount: 0,
			band: null,
		});
		expect(
			refreshSeries(
				series({
					status: "active",
					lastOccurrenceDate: "2026-07-05",
					nextExpectedDate: "2026-08-05",
				}),
				[],
				TODAY,
			),
		).toMatchObject({
			lastOccurrenceDate: "2026-07-05",
			nextExpectedDate: "2026-10-05",
			occurrenceCount: 0,
		});
	});
});

describe("staleBefore", () => {
	it("takes the earlier of two months and two monthly cycles, six months for a manual series", () => {
		// Two months back is 2026-07-21, 61 days back 2026-07-22.
		expect(staleBefore(series(), TODAY)).toBe("2026-07-21");
		// 61 days before 2026-10-31 is 2026-08-31, two months 2026-08-31 too.
		expect(staleBefore(series(), "2026-10-31")).toBe("2026-08-31");
		// Two months before 2026-03-31 is 2026-01-31, 61 days back 2026-01-29.
		expect(staleBefore(series(), "2026-03-31")).toBe("2026-01-29");
		expect(staleBefore(series({ manual: true }), TODAY)).toBe("2026-03-21");
	});

	it("counts two of the series' own cycles", () => {
		const quarterly = { rules: [monthly(5, 3)], anchorDate: "2026-06-05" };

		// Two quarters are `ceil(2 × 365.25 / 4)`, 183 days.
		expect(staleBefore(series(quarterly), TODAY)).toBe("2026-03-22");
		expect(staleBefore(series({ ...quarterly, manual: true }), TODAY)).toBe("2026-03-21");
		// Two weeks are under the two-month floor.
		expect(
			staleBefore(series({ rules: [{ frequency: "weekly", interval: 1, weekday: 1 }] }), TODAY),
		).toBe("2026-07-21");
	});
});

const active = (overrides: Partial<StoredSeries> = {}) =>
	series({ status: "active", ...overrides });

/** A loan payment's outflow on 5 September, into `intoAccountId`. */
const outflow = (intoAccountId: string) =>
	row("2026-09-05", { transfer: { kind: "loan_payment", status: "confirmed", intoAccountId } });

/** Confirmed payments of `owners` on the transaction `e1`. */
const claimed = (...owners: string[]) => new Map([["e1", new Set(owners)]]);

describe("cleanerSteps", () => {
	const noMerchant = { merchantId: null, label: "PRLV NETFLIX" };

	it("marks an active series inactive once last seen before the threshold, not on it", () => {
		expect(
			cleanerSteps(
				[
					active({ id: "s1", lastOccurrenceDate: "2026-07-20" }),
					active({ id: "s2", lastOccurrenceDate: "2026-07-21" }),
				],
				[],
				TODAY,
			),
		).toEqual({ inactive: ["s1"] });
	});

	it("gives a manual series six months", () => {
		expect(
			cleanerSteps(
				[
					active({ id: "s1", manual: true, lastOccurrenceDate: "2026-03-20" }),
					active({ id: "s2", manual: true, lastOccurrenceDate: "2026-03-21" }),
				],
				[],
				TODAY,
			).inactive,
		).toEqual(["s1"]);
	});

	it("keeps one with a matching transaction since the threshold", () => {
		const stale = active({ lastOccurrenceDate: "2026-06-05" });

		expect(cleanerSteps([stale], [row("2026-09-06", noMerchant)], TODAY).inactive).toEqual([]);
		expect(cleanerSteps([stale], [row("2026-08-05", noMerchant)], TODAY).inactive).toEqual([]);
		expect(cleanerSteps([stale], [row("2026-07-05", noMerchant)], TODAY).inactive).toEqual(["s1"]);
		expect(cleanerSteps([stale], [row("2026-09-08", noMerchant)], TODAY).inactive).toEqual(["s1"]);
		expect(
			cleanerSteps(
				[stale],
				[row("2026-09-05", { ...noMerchant, amount: toMinorUnits(-2799) })],
				TODAY,
			).inactive,
		).toEqual(["s1"]);
	});

	it("keeps a recurring transfer its outflows still pay, as Sure's since #1590", () => {
		const transfer = active({
			destinationAccountId: "l1",
			merchantId: null,
			labelKey: null,
			lastOccurrenceDate: "2026-06-05",
		});

		expect(cleanerSteps([transfer], [outflow("l1")], TODAY).inactive).toEqual([]);
		expect(cleanerSteps([transfer], [outflow("l2")], TODAY).inactive).toEqual(["s1"]);
	});

	it("leaves a recurring transfer stale on an outflow another series' confirmed payment holds, as Sure's #4855", () => {
		const transfer = active({
			destinationAccountId: "l1",
			merchantId: null,
			labelKey: null,
			lastOccurrenceDate: "2026-06-05",
		});
		const paid = { ...outflow("l1"), id: "e1" };

		expect(cleanerSteps([transfer], [paid], TODAY, claimed("s2")).inactive).toEqual(["s1"]);
		expect(cleanerSteps([transfer], [paid], TODAY, claimed("s1", "s2")).inactive).toEqual(["s1"]);
		expect(cleanerSteps([transfer], [paid], TODAY, claimed("s1")).inactive).toEqual([]);
	});

	it("never marks a suggestion inactive nor deletes one, even with no row in its window", () => {
		const old = { lastOccurrenceDate: "2026-06-05" };

		expect(cleanerSteps([series(old)], [], TODAY)).toEqual({ inactive: [] });
	});

	it("leaves inactive and ended series alone", () => {
		const old = { lastOccurrenceDate: "2026-01-05" };

		expect(
			cleanerSteps(
				[series({ ...old, status: "inactive" }), series({ ...old, id: "s2", status: "ended" })],
				[],
				TODAY,
			),
		).toEqual({ inactive: [] });
	});
});
