import type { MonthlyCashFlowRow } from "./statistics.ts";

import { describe, expect, it } from "vitest";

import { toMinorUnits } from "@archant/data/money";
import { shiftMonth } from "@archant/data/months";

import { averageOf, categoryStats, familyStats, medianOf } from "./statistics.ts";

const row = (month: string, categoryId: string | null, amount: number): MonthlyCashFlowRow => ({
	month,
	categoryId,
	amount: toMinorUnits(amount),
});

/** A line of `amount` in every month from `from` to `to`. */
const everyMonth = (from: string, to: string, categoryId: string | null, amount: number) => {
	const rows: MonthlyCashFlowRow[] = [];

	for (let month = from; month <= to; month = shiftMonth(month, 1)) {
		rows.push(row(month, categoryId, amount));
	}

	return rows;
};

describe("familyStats", () => {
	it("takes each side over the months holding a line of it, gaps left out", () => {
		const stats = familyStats([
			row("2026-01", "courses", -10_000),
			row("2026-02", "salaire", 200_000),
			row("2026-03", "courses", -30_000),
		]);

		expect(stats).toEqual({
			income: { median: 200_000, average: 200_000 },
			expense: { median: 20_000, average: 20_000 },
		});
	});

	it("keeps a refund month on both sides rather than at zero", () => {
		const stats = familyStats([
			row("2026-04", "courses", -10_000),
			row("2026-04", "courses", 10_000),
		]);

		expect(stats).toEqual({
			income: { median: 10_000, average: 10_000 },
			expense: { median: 10_000, average: 10_000 },
		});
	});

	it("sums a month's categories on one side before taking the median", () => {
		const stats = familyStats([
			row("2026-01", "courses", -10_000),
			row("2026-01", "loyer", -50_000),
			row("2026-02", "courses", -20_000),
			row("2026-03", null, -1),
		]);

		// Months 60 000, 20 000 and 1: the median is the middle one, the mean rounds.
		expect(stats.expense).toEqual({ median: 20_000, average: 26_667 });
	});

	it("counts the current and future months it is given", () => {
		const stats = familyStats([
			row("2026-10", "courses", -10_000),
			row("2026-11", "courses", -30_000),
		]);

		expect(stats.expense.median).toBe(20_000);
	});

	it("has nothing to say of a side without a month", () => {
		expect(familyStats([])).toEqual({
			income: { median: null, average: null },
			expense: { median: null, average: null },
		});
	});
});

describe("categoryStats", () => {
	const current = "2026-11";

	it("reads a parent's own rows alone, never its children's", () => {
		// `parent` is `child`'s parent; the statistics never read the tree.
		const stats = categoryStats(
			[row("2026-05", "parent", -1_000), row("2026-05", "child", -5_000)],
			current,
		);

		expect(stats.get("parent")?.expense.median).toBe(1_000);
		expect(stats.get("child")?.expense.median).toBe(5_000);
	});

	it("keys uncategorised rows by null, and has no key for a category without a row", () => {
		const stats = categoryStats([row("2026-09", null, -2_000), row("2026-10", null, 500)], current);

		// Expenses from September to October, income from October alone.
		expect(stats.get(null)).toEqual({
			income: { median: 500, average: 500 },
			expense: { median: 2_000, average: 1_000 },
		});
		expect(stats.has("courses")).toBe(false);
	});

	describe("average, as Sure's #5018", () => {
		it("counts a month without spending as zero, the median over the months with some", () => {
			const stats = categoryStats(
				[
					row("2026-07", "courses", -30_000),
					...everyMonth("2026-07", "2026-10", "restaurants", -5_000),
				],
				current,
			);

			expect(stats.get("courses")?.expense).toEqual({ median: 30_000, average: 7_500 });
			expect(stats.get("restaurants")?.expense).toEqual({ median: 5_000, average: 5_000 });
		});

		it("starts at the category's own first month, not the household's", () => {
			const stats = categoryStats(
				[
					row("1997-01", "courses", -100),
					...everyMonth("2024-11", "2026-10", "salaire", 200_000),
					row("2026-09", "loyer", -100_000),
					row("2026-10", "loyer", -100_000),
				],
				current,
			);

			expect(stats.get("loyer")?.expense.average).toBe(100_000);
		});

		it("leaves the unfinished current month out until the category spends in it", () => {
			const past = everyMonth("2026-08", "2026-10", "courses", -10_000);

			expect(
				categoryStats([...past, row(current, "salaire", 200_000)], current).get("courses")?.expense
					.average,
			).toBe(10_000);
			// August to November: 100, 100, 100 and 220.
			expect(
				categoryStats([...past, row(current, "courses", -22_000)], current).get("courses")?.expense
					.average,
			).toBe(13_000);
		});

		it("covers the last twelve months at most", () => {
			const stats = categoryStats(
				[
					row("2021-11", "courses", -100_000),
					...everyMonth("2026-08", "2026-10", "courses", -100_000),
				],
				current,
			);

			expect(stats.get("courses")?.expense).toEqual({ median: 100_000, average: 25_000 });
		});

		it("counts the current month as one of the twelve once it spends", () => {
			const stats = categoryStats(
				[...everyMonth("2025-11", "2026-10", "courses", -10_000), row(current, "courses", -22_000)],
				current,
			);

			// December 2025 to November 2026: eleven months at 100, then 220.
			expect(stats.get("courses")?.expense.average).toBe(11_000);
		});

		it("ends at the current month after months without any counted row", () => {
			const stats = categoryStats(
				[...everyMonth("2025-05", "2026-04", "courses", -10_000), row(current, "courses", -10_000)],
				current,
			);

			// December 2025 to November 2026: five months at 100, six empty, then 100.
			expect(stats.get("courses")?.expense.average).toBe(5_000);
		});

		it("ends at the household's latest past month", () => {
			expect(
				categoryStats(
					[row("2026-06", "courses", -12_000), row("2026-09", "loyer", -1)],
					current,
				).get("courses")?.expense.average,
			).toBe(3_000);
			// Without a past row, a lone current-month line is its own window.
			expect(
				categoryStats([row(current, "courses", -12_000)], current).get("courses")?.expense.average,
			).toBe(12_000);
		});

		it("follows a future month the category already holds", () => {
			const stats = categoryStats(
				[row("2026-10", "courses", -10_000), row("2027-01", "courses", -30_000)],
				current,
			);

			// October to January: 100, nothing, nothing, 300.
			expect(stats.get("courses")?.expense.average).toBe(10_000);
		});

		it("windows the income side alike, a refund's month on it alone", () => {
			const stats = categoryStats(
				[
					row("2026-08", "courses", -10_000),
					row("2026-09", "courses", 3_000),
					row("2026-10", "courses", -10_000),
				],
				current,
			);

			expect(stats.get("courses")).toEqual({
				income: { median: 3_000, average: 1_500 },
				expense: { median: 10_000, average: 6_667 },
			});
		});
	});
});

describe("averageOf", () => {
	it("rounds to the minor unit, and has nothing to say of nothing", () => {
		expect(averageOf([toMinorUnits(1), toMinorUnits(2)])).toBe(2);
		expect(averageOf([])).toBeNull();
	});
});

describe("medianOf", () => {
	it("takes the middle value of an odd count", () => {
		expect(medianOf([300, 100, 200].map(toMinorUnits))).toBe(200);
	});

	it("averages the two middle values of an even count", () => {
		expect(medianOf([100, 300, 200, 400].map(toMinorUnits))).toBe(250);
	});

	it("rounds an average that falls between two minor units", () => {
		expect(medianOf([100, 101].map(toMinorUnits))).toBe(101);
		expect(medianOf([100, 103].map(toMinorUnits))).toBe(102);
	});

	it("has no median without a value", () => {
		expect(medianOf([])).toBeNull();
	});
});
