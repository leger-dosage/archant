import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
	recurringAllocations,
	recurringOccurrences,
} from "@archant/data/schema/recurring-occurrences";
import { recurringTransactions } from "@archant/data/schema/recurring-transactions";

import {
	errorBody,
	openOwn,
	own,
	ownCategory,
	ownDatabase,
	ownRequest,
	postOwn,
	sendOwn,
	useSignedInApp,
} from "../testing/app.ts";
import { insertSecurity } from "../testing/prices.ts";

useSignedInApp();

// The clock is 2026-09-21 in Europe/Paris: the current month is 2026-09, and
// budgets reach from 2024-09, or the oldest entry's month, to 2028-09.

const envelope = z.object({
	budgetedSpending: z.number(),
	budgeted: z.boolean(),
	spent: z.number(),
	available: z.number(),
	percentSpent: z.number(),
	status: z.enum(["over", "near", "onTrack"]),
	section: z.enum(["over", "onTrack"]).nullable(),
	median: z.number().nullable(),
	average: z.number().nullable(),
});

const budgetBody = z.object({
	data: z.object({
		month: z.string(),
		from: z.string(),
		to: z.string(),
		currency: z.string(),
		setUp: z.boolean(),
		copySource: z.string().nullable(),
		budgetedSpending: z.number().nullable(),
		expectedIncome: z.number().nullable(),
		actual: z.object({ spending: z.number(), income: z.number() }),
		segments: z.array(
			z.object({
				categoryId: z.string().nullable(),
				name: z.string().nullable(),
				color: z.string().nullable(),
				icon: z.string().nullable(),
				spent: z.number(),
			}),
		),
		categories: z.array(
			envelope.extend({
				categoryId: z.string(),
				parentId: z.string().nullable(),
				name: z.string(),
				color: z.string(),
				icon: z.string(),
				shared: z.boolean(),
				movable: z.number(),
				rolloverEnabled: z.boolean(),
				rolledOver: z.number(),
			}),
		),
		billReservations: z.record(
			z.string(),
			z.object({ amount: z.number(), unconvertibleCount: z.number() }),
		),
		uncategorised: envelope,
		allocated: z.number(),
		suggested: z.object({ spending: z.number().nullable(), income: z.number().nullable() }),
		previousMonth: z.string().nullable(),
		nextMonth: z.string().nullable(),
		bounds: z.object({ from: z.string(), to: z.string() }),
		leftOut: z.array(z.object({ id: z.string(), name: z.string(), currency: z.string() })),
	}),
});

async function budgetOf(month: string) {
	const { status, body } = await ownRequest("GET", `/api/budgets/${month}`);

	expect(status, JSON.stringify(body)).toBe(200);

	return budgetBody.parse(body).data;
}

async function save(month: string, budgetedSpending: string, expectedIncome: string) {
	return ownRequest("PUT", `/api/budgets/${month}`, { budgetedSpending, expectedIncome });
}

async function cashGoal(name: string, accountId: string, allocatedAmount = "") {
	const { status, body } = await ownRequest("POST", "/api/goals", {
		name,
		targetAmount: "1 000",
		targetDate: null,
		color: "#27a644",
		icon: null,
		notes: null,
		accounts: [{ accountId, allocatedAmount }],
	});

	expect(status, JSON.stringify(body)).toBe(201);

	return z.object({ data: z.object({ id: z.string() }) }).parse(body).data.id;
}

describe("available budget cash", () => {
	it("counts only current reporting cash and deducts the goals still holding it", async () => {
		const checking = await openOwn({ openingBalance: "1 000" });
		const savings = await openOwn({ subtype: "savings", openingBalance: "500" });
		const dollars = await openOwn({ currency: "USD", openingBalance: "2 000" });
		const investment = await openOwn({
			type: "investment",
			subtype: "pea",
			openingBalance: "3 000",
		});
		const excluded = await openOwn({ excludedFromReports: true, openingBalance: "4 000" });
		const inactive = await openOwn({ openingBalance: "5 000" });
		await cashGoal("Course", checking.id, "200");
		await cashGoal("Voyage", checking.id);
		const paused = await cashGoal("Travaux", savings.id, "100");
		const finished = await cashGoal("Meubles", savings.id, "125");
		await cashGoal("Dollars", dollars.id);
		await cashGoal("Titres", investment.id);
		await cashGoal("Réserve hors rapports", excluded.id);
		await cashGoal("Réserve désactivée", inactive.id);
		await sendOwn("POST", `/api/goals/${paused}/pause`);
		await sendOwn("POST", `/api/goals/${finished}/complete`);
		await sendOwn("PATCH", `/api/accounts/${inactive.id}`, { active: false });

		await expect(ownRequest("GET", "/api/budgets/available-cash")).resolves.toEqual({
			status: 200,
			body: { data: { currency: "EUR", available: 150_000, earmarked: 110_000, free: 40_000 } },
		});
	});

	it("floors free cash at zero when a negative balance reduces what the household holds", async () => {
		await openOwn({ openingBalance: "-200" });
		const savings = await openOwn({ subtype: "savings", openingBalance: "500" });
		await cashGoal("Réserve", savings.id);

		await expect(ownRequest("GET", "/api/budgets/available-cash")).resolves.toEqual({
			status: 200,
			body: { data: { currency: "EUR", available: 30_000, earmarked: 50_000, free: 0 } },
		});
	});
});

async function budgetRows() {
	return own?.db.all(
		sql`select month, currency, budgeted_spending as budgetedSpending, expected_income as expectedIncome from budgets`,
	);
}

async function amountRows() {
	return own?.db.all(
		sql`select category_id as categoryId, budgeted_spending as budgetedSpending from budget_categories order by budgeted_spending`,
	);
}

async function line(accountId: string, date: string, amount: string, categoryId?: string) {
	const id = await postOwn(accountId, { date, label: "Opération", amount });

	if (categoryId !== undefined) {
		await sendOwn("PATCH", `/api/transactions/${id}`, { categoryId });
	}

	return id;
}

/**
 * Four earlier months spending 100, 300, 200 and 400, two earning 2 000 and
 * 3 000, then September, the current month: groceries, an uncategorised outflow, a refund
 * beyond what « Vêtements » spent, and a salary, in a category of its own so
 * it never nets the uncategorised outflow away.
 */
async function household() {
	const account = await openOwn({ openingDate: "2026-04-01", openingBalance: "10 000,00" });
	const courses = await ownCategory("Courses");
	const clothes = await ownCategory("Vêtements", { color: "#4ea7fc" });
	const salary = await ownCategory("Salaire");
	await line(account.id, "2026-05-10", "-100,00", courses);
	await line(account.id, "2026-06-10", "-300,00", courses);
	await line(account.id, "2026-06-25", "2 000,00", salary);
	await line(account.id, "2026-07-10", "-200,00", courses);
	await line(account.id, "2026-08-10", "-400,00", courses);
	await line(account.id, "2026-08-25", "3 000,00", salary);
	await line(account.id, "2026-09-05", "-60,00", courses);
	await line(account.id, "2026-09-06", "-15,00");
	await line(account.id, "2026-09-07", "30,00", clothes);
	await line(account.id, "2026-09-08", "1 000,00", salary);

	return { account, courses, clothes, salary };
}

describe("household budget periods", () => {
	it("reads the current payday period and groups its suggestions without writing", async () => {
		const account = await openOwn({ openingDate: "2023-03-03" });
		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 25 });
		await line(account.id, "2026-08-24", "-40");
		await line(account.id, "2026-08-25", "-10");
		await line(account.id, "2026-09-24", "-20");
		await line(account.id, "2026-09-25", "-90");

		await expect(ownRequest("GET", "/api/budgets/current")).resolves.toEqual({
			status: 200,
			body: { data: { month: "2026-08", today: "2026-09-21" } },
		});
		await expect(budgetOf("2026-08")).resolves.toMatchObject({
			from: "2026-08-25",
			to: "2026-09-24",
			actual: { spending: 3_000 },
			suggested: { spending: 4_000 },
			previousMonth: "2026-07",
			nextMonth: "2026-09",
			bounds: { from: "2023-02", to: "2028-08" },
		});
		await expect(budgetRows()).resolves.toEqual([]);
		await expect(amountRows()).resolves.toEqual([]);

		await save("2026-08", "100", "0");
		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 1 });
		await expect(budgetOf("2026-08")).resolves.toMatchObject({
			suggested: { spending: 4_000 },
		});
	});

	it("averages a category's periods without spending as zero, up to the latest past period", async () => {
		const account = await openOwn({ openingDate: "2026-04-01" });
		const leisure = await ownCategory("Loisirs");
		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 25 });
		await line(account.id, "2026-06-26", "-60", leisure);
		await line(account.id, "2026-08-20", "-1");
		// The current period's: it ends nothing until « Loisirs » spends in it.
		await line(account.id, "2026-09-01", "-1");

		const budget = await budgetOf("2026-08");

		// The June and July periods: 60 and nothing, as Sure's #5018.
		expect(
			budget.categories.find((item: { categoryId: string }) => item.categoryId === leisure),
		).toMatchObject({ median: 6_000, average: 3_000 });
	});

	it("keeps a saved slug available when the new current period moves the upper bound", async () => {
		expect((await save("2028-09", "100", "0")).status).toBe(200);
		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 25 });
		expect((await save("2028-09", "200", "0")).status).toBe(200);

		await expect(budgetOf("2028-09")).resolves.toMatchObject({
			from: "2028-09-01",
			to: "2028-09-30",
			budgetedSpending: 20_000,
			bounds: { to: "2028-08" },
			previousMonth: "2028-08",
			nextMonth: null,
		});
		expect((await save("2028-10", "100", "0")).status).toBe(404);
	});

	it("keeps saved dates and uses them for carry after the preference changes", async () => {
		const account = await openOwn({ openingDate: "2026-06-01" });
		const gift = await ownCategory("Cadeaux");
		await save("2026-06", "100", "0");
		await saved("2026-06", gift, "100");
		await toggled("2026-06", gift, true);
		await line(account.id, "2026-06-10", "-30", gift);
		await line(account.id, "2026-07-10", "-20", gift);

		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 25 });
		await save("2026-06", "200", "0");
		await save("2026-07", "100", "0");
		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 1 });

		await expect(budgetOf("2026-06")).resolves.toMatchObject({
			from: "2026-06-01",
			to: "2026-06-30",
			budgetedSpending: 20_000,
			actual: { spending: 3_000 },
		});
		const july = await budgetOf("2026-07");
		expect(july).toMatchObject({
			from: "2026-07-25",
			to: "2026-08-24",
			actual: { spending: 0 },
		});
		expect(lineOf(july, gift)).toMatchObject({ rolledOver: 7_000 });
		await expect(budgetOf("2026-08")).resolves.toMatchObject({
			from: "2026-08-01",
			to: "2026-08-31",
		});
	});
});

describe("GET /api/budgets/:month", () => {
	it("reserves only the unpaid part of open expenses in their own category and month", async () => {
		const { db } = await ownDatabase();
		const parent = await ownCategory("Logement");
		const category = await ownCategory("Énergie", { parentId: parent });
		const foreignOnly = await ownCategory("Assurance");
		const destination = await openOwn({ name: "Épargne", openingBalance: "0" });
		const source = await openOwn({ name: "Compte courant", openingBalance: "0" });
		await save("2026-09", "500,00", "0");
		await sendOwn("PUT", `/api/budgets/2026-09/categories/${category}`, {
			budgetedSpending: "300,00",
		});

		const before = await ownRequest("GET", "/api/budgets/2026-09");
		const timestamps = { createdAt: 0, updatedAt: 0 };
		const series = (id: string) =>
			({
				id,
				labelKey: id,
				label: "Facture fictive",
				status: "active",
				amount: -10_000,
				currency: "EUR",
				categoryId: category,
				expectedDayOfMonth: 1,
				lastOccurrenceDate: "2026-09-01",
				nextExpectedDate: "2026-09-01",
				occurrenceCount: 0,
				...timestamps,
			}) as const;
		await db.insert(recurringTransactions).values([
			series("expense"),
			{ ...series("paused"), status: "inactive" },
			{
				...series("transfer"),
				accountId: source.id,
				destinationAccountId: destination.id,
				billType: "transfer",
				labelKey: null,
			},
			{ ...series("income"), amount: 10_000, billType: "income" },
			{ ...series("uncategorised"), categoryId: null },
			{ ...series("foreign"), currency: "USD" },
			{ ...series("foreign-only"), currency: "USD", categoryId: foreignOnly },
			series("planned-only"),
		]);
		const occurrence = (id: string, recurringTransactionId: string, dueOn = "2026-09-15") => ({
			id,
			recurringTransactionId,
			dueOn,
			originalDueOn: dueOn,
			currency: "EUR",
			...timestamps,
		});
		await db.insert(recurringOccurrences).values([
			{ ...occurrence("partial", "expense", "2026-09-01"), expectedAmount: 12_000 },
			{ ...occurrence("second", "expense", "2026-09-30"), expectedAmount: 11_000 },
			occurrence("before", "expense", "2026-08-31"),
			occurrence("after", "expense", "2026-10-01"),
			{ ...occurrence("paid", "expense"), status: "paid", closedAt: 1 },
			{ ...occurrence("skipped", "expense", "2026-09-16"), status: "skipped", closedAt: 1 },
			{ ...occurrence("zero", "expense", "2026-09-17"), expectedAmount: 0 },
			occurrence("paused", "paused"),
			occurrence("transfer", "transfer"),
			occurrence("income", "income"),
			occurrence("uncategorised", "uncategorised"),
			{ ...occurrence("foreign", "foreign"), currency: "USD" },
			{ ...occurrence("foreign-only", "foreign-only"), currency: "USD" },
			{
				...occurrence("foreign-zero", "foreign", "2026-09-16"),
				currency: "USD",
				expectedAmount: 0,
			},
		]);
		const payment = (id: string, allocatedAmount: number) =>
			({
				id,
				allocatedAmount,
				recurringOccurrenceId: "partial",
				state: "confirmed",
				source: "user_created",
				...timestamps,
			}) as const;
		await db
			.insert(recurringAllocations)
			.values([
				payment("payment-1", 3_000),
				payment("payment-2", 2_000),
				{ ...payment("suggestion", 4_000), state: "suggested", source: "auto_matched" },
			]);

		const { billReservations, ...budget } = await budgetOf("2026-09");
		const { billReservations: beforeReservations, ...originalBudget } = budgetBody.parse(
			before.body,
		).data;
		expect(beforeReservations).toEqual({});
		expect(budget).toEqual(originalBudget);
		expect(billReservations).toEqual({
			[category]: { amount: 18_000, unconvertibleCount: 1 },
			[foreignOnly]: { amount: 0, unconvertibleCount: 1 },
		});

		await sendOwn("PATCH", "/api/preferences/household", { monthStartDay: 25 });

		await expect(budgetOf("2026-09")).resolves.toMatchObject({
			from: "2026-09-01",
			to: "2026-09-30",
			billReservations,
		});
		const shifted = await budgetOf("2026-08");
		expect(shifted).toMatchObject({ from: "2026-08-25", to: "2026-09-24" });
		expect(shifted.billReservations).toEqual({
			[category]: { amount: 17_000, unconvertibleCount: 1 },
			[foreignOnly]: { amount: 0, unconvertibleCount: 1 },
		});
	});

	it("answers a month not set up with its actuals and suggestions, and writes nothing", async () => {
		const { courses, clothes, salary } = await household();

		await expect(budgetOf("2026-09")).resolves.toEqual({
			month: "2026-09",
			from: "2026-09-01",
			to: "2026-09-30",
			currency: "EUR",
			setUp: false,
			copySource: null,
			billReservations: {},
			budgetedSpending: null,
			expectedIncome: null,
			// « Vêtements » nets +30,00: it spends nothing and draws no segment.
			actual: { spending: 7_500, income: 103_000 },
			segments: [
				{ categoryId: courses, name: "Courses", color: "#e99537", icon: "tag", spent: 6_000 },
				{ categoryId: null, name: null, color: null, icon: null, spent: 1_500 },
			],
			// Nothing is budgeted yet: « Courses » spent with no amount, so it is over.
			categories: [
				{
					categoryId: courses,
					parentId: null,
					name: "Courses",
					color: "#e99537",
					icon: "tag",
					budgetedSpending: 0,
					shared: false,
					movable: 0,
					rolloverEnabled: false,
					rolledOver: 0,
					budgeted: false,
					spent: 6_000,
					available: -6_000,
					percentSpent: 100,
					status: "over",
					section: "over",
					// May to September, the current month included: 100, 300, 200, 400 and 60.
					median: 20_000,
					average: 21_200,
				},
				// Every category takes an envelope, as Sure's since #1160: hidden while it spends nothing.
				{
					categoryId: salary,
					parentId: null,
					name: "Salaire",
					color: "#e99537",
					icon: "tag",
					budgetedSpending: 0,
					shared: false,
					movable: 0,
					rolloverEnabled: false,
					rolledOver: 0,
					budgeted: false,
					spent: 0,
					available: 0,
					percentSpent: 0,
					status: "onTrack",
					section: null,
					median: null,
					average: null,
				},
				{
					categoryId: clothes,
					parentId: null,
					name: "Vêtements",
					color: "#4ea7fc",
					icon: "tag",
					budgetedSpending: 0,
					shared: false,
					movable: 0,
					rolloverEnabled: false,
					rolledOver: 0,
					budgeted: false,
					spent: 0,
					available: 0,
					percentSpent: 0,
					status: "onTrack",
					section: null,
					median: null,
					average: null,
				},
			],
			uncategorised: {
				budgetedSpending: 0,
				budgeted: false,
				spent: 1_500,
				available: -1_500,
				percentSpent: 100,
				status: "over",
				section: "over",
				// September's 15,00, where only earlier months counted.
				median: 1_500,
				average: 1_500,
			},
			allocated: 0,
			// Sure's `FamilyStats`, September included: spending 100, 300, 200,
			// 400 and 75; income 2 000, 3 000 and 1 030, where it was 25 000 and 250 000.
			suggested: { spending: 20_000, income: 200_000 },
			previousMonth: "2026-08",
			nextMonth: "2026-10",
			bounds: { from: "2024-09", to: "2028-09" },
			leftOut: [],
		});
		await expect(budgetRows()).resolves.toEqual([]);
		await expect(amountRows()).resolves.toEqual([]);
	});

	it("suggests the same medians whatever month is shown, as Sure's", async () => {
		await household();

		await expect(budgetOf("2026-07")).resolves.toMatchObject({
			suggested: { spending: 20_000, income: 200_000 },
		});
		await expect(budgetOf("2027-02")).resolves.toMatchObject({
			suggested: { spending: 20_000, income: 200_000 },
			actual: { spending: 0, income: 0 },
			segments: [],
		});
	});

	it("suggests from the current month's lines, where it suggested nothing without an earlier one", async () => {
		const account = await openOwn({ openingDate: "2026-09-01" });
		await line(account.id, "2026-09-05", "-60,00");

		await expect(budgetOf("2026-09")).resolves.toMatchObject({
			suggested: { spending: 6_000, income: null },
			actual: { spending: 6_000, income: 0 },
		});
	});

	it("counts a split's lines in their categories, and never its parent", async () => {
		const account = await openOwn({ openingDate: "2026-09-01" });
		const food = await ownCategory("Alimentation");
		const home = await ownCategory("Maison");
		const parent = await line(account.id, "2026-09-05", "-100,00");
		await sendOwn("POST", `/api/transactions/${parent}/split`, {
			lines: [
				{ label: "Alimentation", amount: "-60,00", categoryId: food },
				{ label: "Maison", amount: "-40,00", categoryId: home },
			],
		});

		const budget = await budgetOf("2026-09");
		expect(budget.actual).toEqual({ spending: 10_000, income: 0 });
		expect(budget.uncategorised.spent).toBe(0);
		expect(
			budget.categories
				.filter((row) => row.categoryId === food || row.categoryId === home)
				.map((row) => [row.categoryId, row.spent]),
		).toEqual(
			expect.arrayContaining([
				[food, 6_000],
				[home, 4_000],
			]),
		);
	});

	it("leaves an account in another currency out of actuals and medians, and names it", async () => {
		const account = await openOwn({ openingDate: "2026-07-01" });
		const dollars = await openOwn({
			name: "Épargne US",
			currency: "USD",
			openingDate: "2026-07-01",
			openingBalance: "0",
		});
		await line(account.id, "2026-08-10", "-100,00");
		await line(dollars.id, "2026-08-10", "-900.00");
		await line(dollars.id, "2026-09-10", "-50.00");

		await expect(budgetOf("2026-09")).resolves.toMatchObject({
			actual: { spending: 0, income: 0 },
			suggested: { spending: 10_000, income: null },
			leftOut: [{ id: dollars.id, name: "Épargne US", currency: "USD" }],
		});
	});

	it("refuses a month past either bound, and reaches back to the oldest entry", async () => {
		await openOwn({ openingDate: "2019-03-10" });

		await expect(budgetOf("2028-09")).resolves.toMatchObject({
			bounds: { from: "2019-03", to: "2028-09" },
			nextMonth: null,
		});
		await expect(budgetOf("2019-03")).resolves.toMatchObject({ previousMonth: null });

		const refused = await Promise.all(
			["2028-10", "2019-02"].map((month) => ownRequest("GET", `/api/budgets/${month}`)),
		);

		expect(refused.map(({ status, body }) => [status, errorBody.parse(body).error.code])).toEqual([
			[404, "NOT_FOUND"],
			[404, "NOT_FOUND"],
		]);
	});

	it("starts two years back when the ledger is empty", async () => {
		await ownDatabase();

		await expect(budgetOf("2024-09")).resolves.toMatchObject({
			bounds: { from: "2024-09", to: "2028-09" },
		});
		await expect(ownRequest("GET", "/api/budgets/2024-08")).resolves.toMatchObject({
			status: 404,
		});
	});

	it.each(["2026-13", "2026-9", "septembre"])("refuses a malformed month, %s", async (month) => {
		await openOwn();

		const { status, body } = await ownRequest("GET", `/api/budgets/${month}`);

		expect(status).toBe(400);
		expect(errorBody.parse(body).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "month", code: "invalid_format" }],
		});
	});
});

describe("a budget's income from an investment account", () => {
	it("counts neither a dividend nor interest as actual income, where they added 15,34 €, nor a buy", async () => {
		await household();
		const pea = await openOwn({
			type: "investment",
			subtype: "pea",
			openingDate: "2026-04-01",
			openingBalance: "10 000,00",
		});
		if (own === undefined) {
			throw new Error("household() opens the test's own database.");
		}

		const securityId = await insertSecurity(own.db, {}, { held: false });
		const security = { source: "known", id: securityId };
		const trade = async (body: Record<string, unknown>) =>
			expect((await ownRequest("POST", `/api/accounts/${pea.id}/trades`, body)).status).toBe(201);
		await trade({
			side: "buy",
			security,
			date: "2026-09-02",
			quantity: "10",
			price: "100",
			fee: "0",
		});
		await trade({ side: "dividend", security, date: "2026-09-10", amount: "12,34" });
		await trade({ side: "interest", security: null, date: "2026-09-11", amount: "3" });

		const budget = await budgetOf("2026-09");

		// The salary of 1 000,00 and the refund of 30,00, gross; no trade counts.
		expect(budget.actual).toEqual({ spending: 7_500, income: 103_000 });
	});
});

describe("a budget's history and a PEA", () => {
	it("suggests the same spending with a PEA line of −15,00 € in an earlier month, where July would have spent 215,00 €", async () => {
		await household();
		const pea = await openOwn({
			type: "investment",
			subtype: "pea",
			openingDate: "2026-04-01",
			openingBalance: "10 000,00",
		});
		await line(pea.id, "2026-07-12", "-15,00");

		const budget = await budgetOf("2026-09");

		expect(budget.suggested).toEqual({ spending: 20_000, income: 200_000 });
	});
});

describe("a budget and Sure's tax treatment", () => {
	it("leaves a retirement account's −15,00 € out of the actuals, and counts a gold account's", async () => {
		await household();
		const retirement = await openOwn({
			type: "investment",
			subtype: "retirement",
			openingDate: "2026-04-01",
			openingBalance: "10 000,00",
		});
		const gold = await openOwn({
			type: "investment",
			subtype: "gold",
			openingDate: "2026-04-01",
			openingBalance: "10 000,00",
		});
		await line(retirement.id, "2026-09-12", "-15,00");
		await line(gold.id, "2026-09-12", "-15,00");

		const budget = await budgetOf("2026-09");

		expect(budget.actual).toEqual({ spending: 9_000, income: 103_000 });
	});
});

describe("a budget and a one-time transaction", () => {
	it("leaves a one-time 900,00 € out of the actuals and the medians, where it made September 975,00 €", async () => {
		const { account, courses } = await household();
		const oneTime = await line(account.id, "2026-09-12", "-900,00", courses);
		await sendOwn("PATCH", `/api/transactions/${oneTime}`, { oneTime: true });

		const budget = await budgetOf("2026-09");

		expect(budget.actual).toEqual({ spending: 7_500, income: 103_000 });
		expect(budget.suggested).toEqual({ spending: 20_000, income: 200_000 });
		expect(lineOf(budget, courses)).toMatchObject({ spent: 6_000, median: 20_000 });
	});
});

describe("a budget and an investment account's internal movement", () => {
	it("leaves a brokerage account's sweep out of the actuals, and counts its fee", async () => {
		await household();
		const brokerage = await openOwn({
			type: "investment",
			subtype: "brokerage",
			openingDate: "2026-04-01",
			openingBalance: "10 000,00",
		});
		const sweep = await line(brokerage.id, "2026-09-12", "-500,00");
		await sendOwn("PATCH", `/api/transactions/${sweep}`, { investmentActivityLabel: "Sweep Out" });
		const fee = await line(brokerage.id, "2026-09-12", "-15,00");
		await sendOwn("PATCH", `/api/transactions/${fee}`, { investmentActivityLabel: "Fee" });

		const budget = await budgetOf("2026-09");

		expect(budget.actual).toEqual({ spending: 9_000, income: 103_000 });
	});
});

describe("PUT /api/budgets/:month", () => {
	it("sets up a month, then updates the same row", async () => {
		await household();

		const { status, body } = await save("2026-09", "2 000,00", "2 500");

		expect(status).toBe(200);
		expect(budgetBody.parse(body).data).toMatchObject({
			month: "2026-09",
			setUp: true,
			budgetedSpending: 200_000,
			expectedIncome: 250_000,
			actual: { spending: 7_500, income: 103_000 },
		});
		await expect(budgetOf("2026-09")).resolves.toMatchObject({ setUp: true });

		await save("2026-09", "1 800", "0");

		await expect(budgetRows()).resolves.toEqual([
			{ month: "2026-09", currency: "EUR", budgetedSpending: 180_000, expectedIncome: 0 },
		]);
	});

	it.each([
		["a blank amount", "  ", "2 500", "budgetedSpending", "too_small"],
		["a negative amount", "-5", "2 500", "budgetedSpending", "negative_amount"],
		["text", "deux mille", "2 500", "budgetedSpending", "invalid_amount"],
		["a blank income", "2 000", "", "expectedIncome", "too_small"],
		["a negative income", "2 000", "-1", "expectedIncome", "negative_amount"],
		["a text income", "2 000", "beaucoup", "expectedIncome", "invalid_amount"],
	])(
		"refuses %s, and writes nothing",
		async (_label, budgetedSpending, expectedIncome, path, code) => {
			await openOwn();

			const { status, body } = await save("2026-09", budgetedSpending, expectedIncome);

			expect(status).toBe(400);
			expect(errorBody.parse(body).error).toMatchObject({
				code: "VALIDATION_ERROR",
				fields: [{ path, code }],
			});
			await expect(budgetRows()).resolves.toEqual([]);
		},
	);

	it("requires both amounts", async () => {
		await openOwn();

		const { status, body } = await ownRequest("PUT", "/api/budgets/2026-09", {
			budgetedSpending: "100",
		});

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.fields).toEqual([
			{ path: "expectedIncome", code: "invalid_type" },
		]);
	});

	it("refuses a month out of bounds, and writes nothing", async () => {
		await openOwn({ openingDate: "2026-09-01" });

		const refused = await Promise.all(
			["2028-10", "2024-08"].map((month) => save(month, "100", "100")),
		);

		expect(refused.map(({ status, body }) => [status, errorBody.parse(body).error.code])).toEqual([
			[404, "NOT_FOUND"],
			[404, "NOT_FOUND"],
		]);
		await expect(budgetRows()).resolves.toEqual([]);
	});
});

const put = (month: string, categoryId: string, budgetedSpending: string) =>
	ownRequest("PUT", `/api/budgets/${month}/categories/${categoryId}`, { budgetedSpending });

async function saved(month: string, categoryId: string, budgetedSpending: string) {
	const { status, body } = await put(month, categoryId, budgetedSpending);

	expect(status, JSON.stringify(body)).toBe(200);

	return budgetBody.parse(body).data;
}

const lineOf = (budget: z.infer<typeof budgetBody>["data"], categoryId: string) =>
	budget.categories.find((item) => item.categoryId === categoryId);

/** « Maison » with two children, in a September set up at 2 000,00. */
async function house() {
	const account = await openOwn({ openingDate: "2026-04-01", openingBalance: "10 000,00" });
	const parent = await ownCategory("Maison");
	const works = await ownCategory("Travaux", { parentId: parent });
	const garden = await ownCategory("Jardin", { parentId: parent });
	await save("2026-09", "2 000", "0");

	return { account, parent, works, garden };
}

describe("PUT /api/budgets/:month/categories/:categoryId", () => {
	it("sets a parent's amount, which the allocation counts, and answers the month", async () => {
		const { parent } = await house();

		const budget = await saved("2026-09", parent, "500");

		expect(lineOf(budget, parent)).toMatchObject({
			budgetedSpending: 50_000,
			budgeted: true,
			section: "onTrack",
		});
		expect(budget).toMatchObject({
			allocated: 50_000,
			uncategorised: { budgetedSpending: 150_000 },
		});
		await expect(amountRows()).resolves.toEqual([{ categoryId: parent, budgetedSpending: 50_000 }]);

		await saved("2026-09", parent, "450,50");

		await expect(amountRows()).resolves.toEqual([{ categoryId: parent, budgetedSpending: 45_050 }]);
	});

	it("ring-fences a child, then shares it again, keeping the parent's reserve", async () => {
		const { parent, works, garden } = await house();
		await saved("2026-09", parent, "1 000");

		// Sure's `sync_parent_budgeted_spending!`: the parent keeps its whole
		// reserve beside the new child amount.
		const fenced = await saved("2026-09", works, "300");

		expect(lineOf(fenced, works)).toMatchObject({ budgetedSpending: 30_000, shared: false });
		expect(lineOf(fenced, parent)?.budgetedSpending).toBe(130_000);
		expect(lineOf(fenced, garden)).toMatchObject({ budgetedSpending: 0, shared: true });

		const sharedAgain = await saved("2026-09", works, "");

		expect(lineOf(sharedAgain, works)).toMatchObject({ budgetedSpending: 0, shared: true });
		expect(lineOf(sharedAgain, parent)?.budgetedSpending).toBe(100_000);
	});

	it("lowers the parent by what a ring-fenced child gives back", async () => {
		const { parent, works } = await house();
		// The parent at 1 000 holds « Travaux », ring-fenced at 300.
		await saved("2026-09", works, "300");
		await saved("2026-09", parent, "1 000");

		const budget = await saved("2026-09", works, "  ");

		expect(lineOf(budget, parent)?.budgetedSpending).toBe(70_000);
	});

	it("stores a parent below its ring-fenced children until the next child save", async () => {
		const { parent, works } = await house();
		await saved("2026-09", works, "300");

		const budget = await saved("2026-09", parent, "100");

		expect(lineOf(budget, parent)).toMatchObject({ budgetedSpending: 10_000, movable: 0 });
		expect(budget.allocated).toBe(10_000);
		expect(lineOf(await budgetOf("2026-09"), parent)?.budgetedSpending).toBe(10_000);

		const rebuilt = await saved("2026-09", works, "250");

		expect(lineOf(rebuilt, parent)?.budgetedSpending).toBe(25_000);
	});

	it("keeps each month's amounts to that month", async () => {
		const { parent, works, garden } = await house();
		await save("2026-08", "2 000", "0");
		await saved("2026-08", parent, "800");
		await saved("2026-08", garden, "500");

		const september = await saved("2026-09", works, "200");

		// August's « Jardin » is no sibling of September's « Travaux ».
		expect(lineOf(september, parent)?.budgetedSpending).toBe(20_000);
		expect(lineOf(september, garden)?.budgetedSpending).toBe(0);
		expect(september.allocated).toBe(20_000);
		expect((await budgetOf("2026-08")).allocated).toBe(130_000);
	});

	it("creates the parent's row from a child's first amount", async () => {
		const { parent, works, garden } = await house();
		await saved("2026-09", garden, "50");

		const budget = await saved("2026-09", works, "200");

		expect(lineOf(budget, parent)?.budgetedSpending).toBe(25_000);
		expect(budget.allocated).toBe(25_000);
		await expect(amountRows()).resolves.toEqual([
			{ categoryId: garden, budgetedSpending: 5_000 },
			{ categoryId: works, budgetedSpending: 20_000 },
			{ categoryId: parent, budgetedSpending: 25_000 },
		]);
	});

	it("splits a parent's spending between ring-fenced and shared children", async () => {
		const { account, parent, works, garden } = await house();
		await saved("2026-09", parent, "700");
		await saved("2026-09", works, "300");
		await line(account.id, "2026-09-03", "-100,00", works);
		await line(account.id, "2026-09-04", "-650,00", garden);

		const budget = await budgetOf("2026-09");

		expect(lineOf(budget, parent)).toMatchObject({
			budgetedSpending: 100_000,
			spent: 75_000,
			available: 25_000,
		});
		expect(lineOf(budget, works)).toMatchObject({ spent: 10_000, available: 20_000 });
		expect(lineOf(budget, garden)).toMatchObject({
			shared: true,
			spent: 65_000,
			available: 5_000,
			status: "near",
			section: "onTrack",
		});
	});

	it("names each category's status and section", async () => {
		const account = await openOwn({ openingDate: "2026-04-01" });
		const groceries = await ownCategory("Courses");
		const leisure = await ownCategory("Loisirs");
		const gifts = await ownCategory("Cadeaux");
		const travel = await ownCategory("Voyages");
		await save("2026-09", "1 000", "0");
		await saved("2026-09", groceries, "100");
		await saved("2026-09", leisure, "100");
		await saved("2026-09", travel, "100");
		await line(account.id, "2026-09-05", "-90,00", groceries);
		await line(account.id, "2026-09-06", "-20,00", gifts);
		await line(account.id, "2026-09-07", "-120,00", travel);

		const budget = await budgetOf("2026-09");

		expect(
			budget.categories.map((item) => [item.name, item.status, item.section, item.available]),
		).toEqual([
			["Cadeaux", "over", "over", -2_000],
			["Courses", "near", "onTrack", 1_000],
			["Loisirs", "onTrack", "onTrack", 10_000],
			["Voyages", "over", "over", -2_000],
		]);
		expect(budget.uncategorised).toMatchObject({
			budgetedSpending: 70_000,
			section: "onTrack",
		});
	});

	it("budgets « Sans catégorie » nothing once the categories take more than the total", async () => {
		const account = await openOwn({ openingDate: "2026-04-01" });
		const groceries = await ownCategory("Courses");
		const rent = await ownCategory("Loyer");
		await save("2026-09", "1 000", "0");
		await saved("2026-09", groceries, "200");
		await line(account.id, "2026-09-05", "-15,00");

		const budget = await saved("2026-09", rent, "1 000");

		expect(budget.allocated).toBe(120_000);
		expect(budget.uncategorised).toMatchObject({
			budgetedSpending: 0,
			spent: 1_500,
			status: "over",
			section: "over",
		});
	});

	it("gives each category the median and average of its own lines' months, the current one included, never its children's", async () => {
		const { account, parent, works } = await house();
		await line(account.id, "2026-05-10", "-100,00", works);
		await line(account.id, "2026-06-10", "-300,00", parent);
		await line(account.id, "2026-07-10", "-50,00", parent);
		await line(account.id, "2026-09-10", "-900,00", parent);

		const budget = await budgetOf("2026-09");

		// June to September: 300, 50, nothing and 900, where its child's 100 in May counted.
		expect(lineOf(budget, parent)).toMatchObject({ median: 30_000, average: 31_250 });
		// May to July, the household's latest past month with a line: 100 and nothing twice.
		expect(lineOf(budget, works)).toMatchObject({ median: 10_000, average: 3_333 });
	});

	it("refuses a month not set up, and writes nothing", async () => {
		await openOwn();
		const groceries = await ownCategory("Courses");

		const { status, body } = await put("2026-09", groceries, "100");

		expect(status).toBe(409);
		expect(errorBody.parse(body).error.code).toBe("BUDGET_NOT_SET_UP");
		await expect(amountRows()).resolves.toEqual([]);
	});

	it("refuses an unknown category and writes nothing, where a category that earns takes an amount", async () => {
		await openOwn();
		const salary = await ownCategory("Salaire");
		await save("2026-09", "1 000", "0");

		const refused = await put("2026-09", "inconnue", "100");

		expect([refused.status, errorBody.parse(refused.body).error.code]).toEqual([404, "NOT_FOUND"]);
		await expect(amountRows()).resolves.toEqual([]);

		// Every category takes an envelope, as Sure's since #1160.
		expect((await put("2026-09", salary, "100")).status).toBe(200);
		await expect(amountRows()).resolves.toEqual([{ categoryId: salary, budgetedSpending: 10_000 }]);
	});

	it("refuses a month out of bounds", async () => {
		await openOwn({ openingDate: "2026-09-01" });
		const groceries = await ownCategory("Courses");

		const { status, body } = await put("2028-10", groceries, "100");

		expect(status).toBe(404);
		expect(errorBody.parse(body).error.code).toBe("NOT_FOUND");
	});

	it.each([
		["a negative amount", "-5", "negative_amount"],
		["text", "cent euros", "invalid_amount"],
	])("refuses %s, and writes nothing", async (_label, budgetedSpending, code) => {
		await openOwn();
		const groceries = await ownCategory("Courses");
		await save("2026-09", "1 000", "0");

		const { status, body } = await put("2026-09", groceries, budgetedSpending);

		expect(status).toBe(400);
		expect(errorBody.parse(body).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "budgetedSpending", code }],
		});
		await expect(amountRows()).resolves.toEqual([]);
	});

	it("requires the amount as text", async () => {
		await openOwn();
		const groceries = await ownCategory("Courses");

		const { status, body } = await ownRequest(
			"PUT",
			`/api/budgets/2026-09/categories/${groceries}`,
			{
				budgetedSpending: 100,
			},
		);

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.fields).toEqual([
			{ path: "budgetedSpending", code: "invalid_type" },
		]);
	});
});

const copy = (month: string) => ownRequest("POST", `/api/budgets/${month}/copy`);

const amountsOf = (budget: z.infer<typeof budgetBody>["data"]) =>
	Object.fromEntries(
		budget.categories
			.filter((item) => item.budgetedSpending > 0)
			.map((item) => [item.name, item.budgetedSpending]),
	);

describe("POST /api/budgets/:month/copy", () => {
	it("shows, saves and copies an envelope for a category used only for income", async () => {
		const account = await openOwn({ openingDate: "2026-04-01" });
		const salary = await ownCategory("Salaire");
		await line(account.id, "2026-06-05", "2 000", salary);

		expect(lineOf(await budgetOf("2026-06"), salary)?.budgetedSpending).toBe(0);
		await save("2026-06", "1 000", "2 000");
		expect(lineOf(await saved("2026-06", salary, "50"), salary)?.budgetedSpending).toBe(5_000);

		const { status, body } = await copy("2026-08");

		expect(status).toBe(200);
		expect(lineOf(budgetBody.parse(body).data, salary)?.budgetedSpending).toBe(5_000);
	});

	it("copies the latest earlier month set up, gaps skipped, and answers the month", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const groceries = await ownCategory("Courses");
		await ownCategory("Loisirs");
		await save("2026-05", "500", "500");
		await save("2026-06", "1 000", "2 000");
		await saved("2026-06", groceries, "300");

		await expect(budgetOf("2026-07")).resolves.toMatchObject({ copySource: "2026-06" });
		await expect(budgetOf("2026-08")).resolves.toMatchObject({ copySource: "2026-06" });
		// A later month set up is no source.
		await expect(budgetOf("2026-05")).resolves.toMatchObject({ copySource: null });

		const { status, body } = await copy("2026-08");

		expect(status, JSON.stringify(body)).toBe(200);
		// The month read under the write lock, which the toast names.
		expect(body).toMatchObject({ data: { copiedFrom: "2026-06" } });
		const budget = budgetBody.parse(body).data;
		expect(budget).toMatchObject({
			month: "2026-08",
			setUp: true,
			copySource: null,
			budgetedSpending: 100_000,
			expectedIncome: 200_000,
			allocated: 30_000,
		});
		expect(amountsOf(budget)).toEqual({ Courses: 30_000 });
		await expect(budgetOf("2026-07")).resolves.toMatchObject({ setUp: false });
		// The source keeps its own: the copy is a new month, not a link.
		await saved("2026-08", groceries, "350");
		expect(amountsOf(await budgetOf("2026-06"))).toEqual({ Courses: 30_000 });
	});

	it("names no source when only a later month is set up", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		await save("2026-10", "1 000", "0");

		await expect(budgetOf("2026-08")).resolves.toMatchObject({ copySource: null });
	});

	it("skips a category deleted since", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const groceries = await ownCategory("Courses");
		const gifts = await ownCategory("Cadeaux");
		await save("2026-06", "1 000", "0");
		await saved("2026-06", groceries, "300");
		await saved("2026-06", gifts, "100");
		await sendOwn("DELETE", `/api/categories/${gifts}`);

		const { status, body } = await copy("2026-08");

		expect(status).toBe(200);
		expect(amountsOf(budgetBody.parse(body).data)).toEqual({ Courses: 30_000 });
		await expect(amountRows()).resolves.toEqual([
			{ categoryId: groceries, budgetedSpending: 30_000 },
			{ categoryId: groceries, budgetedSpending: 30_000 },
		]);
	});

	it("copies stored amounts and rollover choices after a child is re-parented", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const parent = await ownCategory("Maison");
		const child = await ownCategory("Travaux");
		await save("2026-06", "1 000", "0");
		await saved("2026-06", parent, "200");
		await saved("2026-06", child, "300");
		await toggled("2026-06", parent, true);
		await sendOwn("PATCH", `/api/categories/${child}`, { parentId: parent });

		const { body } = await copy("2026-08");
		const budget = budgetBody.parse(body).data;

		expect(lineOf(budget, parent)).toMatchObject({
			budgetedSpending: 20_000,
			rolloverEnabled: true,
		});
		expect(lineOf(budget, child)).toMatchObject({
			budgetedSpending: 30_000,
			shared: false,
			rolloverEnabled: false,
		});
		expect(budget.allocated).toBe(20_000);
	});

	it("refuses a month set up, and writes nothing", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const groceries = await ownCategory("Courses");
		await save("2026-06", "1 000", "2 000");
		await saved("2026-06", groceries, "300");
		await save("2026-08", "400", "0");

		const { status, body } = await copy("2026-08");

		expect(status).toBe(409);
		expect(errorBody.parse(body).error.code).toBe("BUDGET_ALREADY_SET_UP");
		await expect(budgetOf("2026-08")).resolves.toMatchObject({
			budgetedSpending: 40_000,
			expectedIncome: 0,
			allocated: 0,
		});
	});

	it("refuses a month with nothing earlier set up, or out of bounds, and writes nothing", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		await save("2026-10", "1 000", "0");

		const refused = await Promise.all(["2026-08", "2028-10"].map(copy));

		expect(refused.map(({ status, body }) => [status, errorBody.parse(body).error.code])).toEqual([
			[404, "NOT_FOUND"],
			[404, "NOT_FOUND"],
		]);
		await expect(budgetRows()).resolves.toEqual([
			{ month: "2026-10", currency: "EUR", budgetedSpending: 100_000, expectedIncome: 0 },
		]);
	});
});

const move = (month: string, fromCategoryId: string, toCategoryId: string, amount: string) =>
	ownRequest("POST", `/api/budgets/${month}/move`, { fromCategoryId, toCategoryId, amount });

async function moved(fromCategoryId: string, toCategoryId: string, amount: string) {
	const { status, body } = await move("2026-09", fromCategoryId, toCategoryId, amount);

	expect(status, JSON.stringify(body)).toBe(200);

	return budgetBody.parse(body).data;
}

/**
 * Sure's fixture in September, set up at 2 000: « Maison » at 1 000 holds
 * « Travaux », ring-fenced at 300, and « Jardin », shared; « Loisirs » at 200.
 */
async function envelopes() {
	const { parent, works, garden } = await house();
	const leisure = await ownCategory("Loisirs");
	await saved("2026-09", parent, "700");
	await saved("2026-09", works, "300");
	await saved("2026-09", leisure, "200");

	return { parent, works, garden, leisure };
}

const amountsByName = async () => amountsOf(await budgetOf("2026-09"));

describe("POST /api/budgets/:month/move", () => {
	it("gives each category what a move can take from it", async () => {
		const { parent, works, garden, leisure } = await envelopes();

		const budget = await budgetOf("2026-09");

		expect([parent, works, garden, leisure].map((id) => lineOf(budget, id)?.movable)).toEqual([
			70_000, 30_000, 0, 20_000,
		]);
	});

	it("moves between two parents, leaving the allocation as it was", async () => {
		const { parent, leisure } = await envelopes();

		const budget = await moved(parent, leisure, "50");

		expect(amountsOf(budget)).toEqual({ Maison: 95_000, Travaux: 30_000, Loisirs: 25_000 });
		expect(budget.allocated).toBe(120_000);
	});

	it("keeps a parent's ring-fenced children's money, then gives the rest", async () => {
		const { parent, leisure } = await envelopes();

		const { status, body } = await move("2026-09", parent, leisure, "701");

		expect(status).toBe(400);
		const { error } = errorBody.parse(body);
		expect(error.code).toBe("BUDGET_MOVE_INSUFFICIENT_FUNDS");
		expect(error.fields).toBeUndefined();
		await expect(amountsByName()).resolves.toEqual({
			Maison: 100_000,
			Travaux: 30_000,
			Loisirs: 20_000,
		});

		const budget = await moved(parent, leisure, "700");

		expect(amountsOf(budget)).toEqual({ Maison: 30_000, Travaux: 30_000, Loisirs: 90_000 });
		expect(lineOf(budget, parent)?.movable).toBe(0);
	});

	it("re-sums a subcategory's parent when it gives", async () => {
		const { works, leisure } = await envelopes();

		const budget = await moved(works, leisure, "100");

		expect(amountsOf(budget)).toEqual({ Maison: 90_000, Travaux: 20_000, Loisirs: 30_000 });
		expect(budget.allocated).toBe(120_000);
	});

	it("leaves the parent as it was between two siblings", async () => {
		const { works, garden } = await envelopes();
		await saved("2026-09", garden, "100");

		const budget = await moved(works, garden, "50");

		expect(amountsOf(budget)).toEqual({
			Maison: 110_000,
			Travaux: 25_000,
			Jardin: 15_000,
			Loisirs: 20_000,
		});
	});

	it("ring-fences a shared child that receives, and lifts its parent", async () => {
		const { garden, leisure } = await envelopes();

		const budget = await moved(leisure, garden, "50");

		expect(lineOf(budget, garden)).toMatchObject({ budgetedSpending: 5_000, shared: false });
		expect(amountsOf(budget)).toEqual({
			Maison: 105_000,
			Travaux: 30_000,
			Jardin: 5_000,
			Loisirs: 15_000,
		});
	});

	it.each([
		["a parent to its child", "parent", "works", "BUDGET_MOVE_PARENT_CHILD"],
		["a child to its parent", "works", "parent", "BUDGET_MOVE_PARENT_CHILD"],
		["a category to itself", "parent", "parent", "BUDGET_MOVE_SAME_CATEGORY"],
	] as const)("refuses %s, and writes nothing", async (_label, from, to, code) => {
		const ids = await envelopes();

		const { status, body } = await move("2026-09", ids[from], ids[to], "10");

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.code).toBe(code);
		await expect(amountsByName()).resolves.toEqual({
			Maison: 100_000,
			Travaux: 30_000,
			Loisirs: 20_000,
		});
	});

	it.each([
		["a blank amount", ""],
		["zero", "0"],
		["a negative amount", "-5"],
	])("refuses %s, and writes nothing", async (_label, amount) => {
		const { parent, leisure } = await envelopes();

		const { status, body } = await move("2026-09", parent, leisure, amount);

		expect(status).toBe(400);
		expect(errorBody.parse(body).error.code).toBe("BUDGET_MOVE_NON_POSITIVE_AMOUNT");
		await expect(amountsByName()).resolves.toMatchObject({ Maison: 100_000, Loisirs: 20_000 });
	});

	it.each(["abc", "1,234"])("rejects an invalid amount %s at the boundary", async (amount) => {
		const { parent, leisure } = await envelopes();

		const { status, body } = await move("2026-09", parent, leisure, amount);

		expect(status).toBe(400);
		expect(errorBody.parse(body).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "amount", code: "invalid_amount" }],
		});
		await expect(amountsByName()).resolves.toMatchObject({ Maison: 100_000, Loisirs: 20_000 });
	});

	it("refuses a move with no destination, and writes nothing", async () => {
		const { parent } = await envelopes();

		const { status, body } = await move("2026-09", parent, "", "10");

		expect(status).toBe(400);
		expect(errorBody.parse(body).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "toCategoryId", code: "too_small" }],
		});
		await expect(amountsByName()).resolves.toMatchObject({ Maison: 100_000 });
	});

	it("refuses « Sans catégorie » or an unknown category", async () => {
		const { parent } = await envelopes();

		const refused = await Promise.all([
			move("2026-09", "none", parent, "10"),
			move("2026-09", parent, "none", "10"),
			move("2026-09", "inconnue", parent, "10"),
		]);

		expect(refused.map(({ status, body }) => [status, errorBody.parse(body).error.code])).toEqual([
			[400, "BUDGET_MOVE_UNCATEGORISED"],
			[400, "BUDGET_MOVE_UNCATEGORISED"],
			[404, "NOT_FOUND"],
		]);
		await expect(amountsByName()).resolves.toMatchObject({ Maison: 100_000 });
	});

	it("refuses a month not set up, or out of bounds", async () => {
		const { parent, leisure } = await envelopes();

		const refused = await Promise.all(
			["2026-10", "2028-10"].map((month) => move(month, parent, leisure, "10")),
		);

		expect(refused.map(({ status, body }) => [status, errorBody.parse(body).error.code])).toEqual([
			[409, "BUDGET_NOT_SET_UP"],
			[404, "NOT_FOUND"],
		]);
	});
});

const toggle = (month: string, categoryId: string, rolloverEnabled: unknown) =>
	ownRequest("PUT", `/api/budgets/${month}/categories/${categoryId}/rollover`, { rolloverEnabled });

async function toggled(month: string, categoryId: string, rolloverEnabled: boolean) {
	const { status, body } = await toggle(month, categoryId, rolloverEnabled);

	expect(status, JSON.stringify(body)).toBe(200);

	return budgetBody.parse(body).data;
}

/** A category's stored rows, by month: its switch and what the last budget write carried in. */
async function storedOf(categoryId: string) {
	const rows = await own?.db.all<{ month: string; enabled: number; carried: number }>(
		sql`select budgets.month as month, budget_categories.rollover_enabled as enabled,
			budget_categories.rolled_over_amount as carried
			from budget_categories join budgets on budgets.id = budget_categories.budget_id
			where budget_categories.category_id = ${categoryId} order by budgets.month`,
	);

	return Object.fromEntries(
		(rows ?? []).map((row) => [row.month, [row.enabled === 1, row.carried]]),
	);
}

/** « Cadeaux » at 100 in June 2026, rollover on, having spent 30. */
async function giftsInJune(spent = "-30,00") {
	const account = await openOwn({ openingDate: "2026-04-01", openingBalance: "10 000,00" });
	const gift = await ownCategory("Cadeaux");
	await save("2026-06", "1 000", "0");
	await saved("2026-06", gift, "100");
	await toggled("2026-06", gift, true);
	await line(account.id, "2026-06-10", spent, gift);

	return { account, gift };
}

describe("PUT /api/budgets/:month/categories/:categoryId/rollover", () => {
	it("carries a surplus into the next month set up, which inherits the switch", async () => {
		const { gift } = await giftsInJune();

		await save("2026-07", "1 000", "0");
		const july = await budgetOf("2026-07");

		expect(lineOf(july, gift)).toMatchObject({
			rolloverEnabled: true,
			rolledOver: 7_000,
			budgetedSpending: 0,
			budgeted: true,
			available: 7_000,
			section: "onTrack",
		});
		await expect(storedOf(gift)).resolves.toEqual({
			"2026-06": [true, 0],
			"2026-07": [true, 7_000],
		});

		// What came in counts in what remains, never in the allocation.
		const saved50 = await saved("2026-07", gift, "50");

		expect(lineOf(saved50, gift)).toMatchObject({
			rolledOver: 7_000,
			available: 12_000,
			movable: 5_000,
		});
		expect(saved50.allocated).toBe(5_000);
	});

	it("crosses a month never set up, and adds each month's surplus", async () => {
		const { gift } = await giftsInJune();

		await save("2026-08", "1 000", "0");
		expect(lineOf(await budgetOf("2026-08"), gift)?.rolledOver).toBe(7_000);

		// July, set up after, inherits from June and leaves its 50 untouched.
		await save("2026-07", "1 000", "0");
		await saved("2026-07", gift, "50");

		expect(lineOf(await budgetOf("2026-08"), gift)?.rolledOver).toBe(12_000);
		await expect(storedOf(gift)).resolves.toEqual({
			"2026-06": [true, 0],
			"2026-07": [true, 7_000],
			"2026-08": [true, 12_000],
		});
	});

	it("carries nothing from an overspent month", async () => {
		const { gift } = await giftsInJune("-130,00");

		await save("2026-07", "1 000", "0");

		expect(lineOf(await budgetOf("2026-07"), gift)).toMatchObject({
			rolloverEnabled: true,
			rolledOver: 0,
		});
	});

	it("applies a choice to the later months set up, never the earlier ones", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const gift = await ownCategory("Cadeaux");
		// One after the other: each is an `immediate` write.
		await ["2026-05", "2026-06", "2026-07", "2026-08"].reduce(async (previous, month) => {
			await previous;
			await save(month, "1 000", "0");
		}, Promise.resolve());

		const may = await toggled("2026-05", gift, true);

		expect(lineOf(may, gift)?.rolloverEnabled).toBe(true);
		await toggled("2026-06", gift, false);

		await expect(storedOf(gift)).resolves.toEqual({
			"2026-05": [true, 0],
			"2026-06": [false, 0],
			"2026-07": [false, 0],
			"2026-08": [false, 0],
		});
	});

	it("switches off only the rows there are, creating none", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const gift = await ownCategory("Cadeaux");
		await save("2026-05", "1 000", "0");
		await save("2026-06", "1 000", "0");
		await saved("2026-05", gift, "100");

		await toggled("2026-05", gift, false);

		await expect(storedOf(gift)).resolves.toEqual({ "2026-05": [false, 0] });
	});

	it("copies the switch, never what came in, and stores the chain in the same write", async () => {
		const { gift } = await giftsInJune();
		await save("2026-07", "1 000", "0");
		await saved("2026-07", gift, "50");

		const { status, body } = await ownRequest("POST", "/api/budgets/2026-08/copy");

		expect(status, JSON.stringify(body)).toBe(200);
		expect(lineOf(budgetBody.parse(body).data, gift)).toMatchObject({
			rolloverEnabled: true,
			budgetedSpending: 5_000,
			rolledOver: 12_000,
		});
		await expect(storedOf(gift)).resolves.toEqual({
			"2026-06": [true, 0],
			"2026-07": [true, 7_000],
			"2026-08": [true, 12_000],
		});
	});

	it("stops the carry in both directions in a month switched off", async () => {
		const { gift } = await giftsInJune();
		await save("2026-07", "1 000", "0");
		await save("2026-08", "1 000", "0");
		await saved("2026-07", gift, "50");

		await toggled("2026-07", gift, false);
		await toggled("2026-08", gift, true);

		expect(lineOf(await budgetOf("2026-07"), gift)).toMatchObject({
			rolloverEnabled: false,
			rolledOver: 0,
			available: 5_000,
		});
		expect(lineOf(await budgetOf("2026-08"), gift)).toMatchObject({
			rolloverEnabled: true,
			rolledOver: 0,
		});
		await expect(storedOf(gift)).resolves.toEqual({
			"2026-06": [true, 0],
			"2026-07": [false, 0],
			"2026-08": [true, 0],
		});
	});

	it("lets a ring-fenced child carry its own, which its parent shows beside its own", async () => {
		const { account, parent, works } = await house();
		await save("2026-06", "1 000", "0");
		// « Maison » at 300 holds « Travaux », ring-fenced at 100.
		await saved("2026-06", parent, "200");
		await saved("2026-06", works, "100");
		await toggled("2026-06", parent, true);
		await toggled("2026-06", works, true);
		await line(account.id, "2026-06-10", "-20,00", works);
		await line(account.id, "2026-06-11", "-50,00", parent);

		// A copy keeps each switch and computes what comes in.
		const { status, body } = await copy("2026-07");

		expect(status, JSON.stringify(body)).toBe(200);
		const july = budgetBody.parse(body).data;
		expect(lineOf(july, works)).toMatchObject({ rolloverEnabled: true, rolledOver: 8_000 });
		expect(lineOf(july, parent)).toMatchObject({
			rolloverEnabled: true,
			budgetedSpending: 30_000,
			rolledOver: 23_000,
			available: 53_000,
		});
		expect(july.allocated).toBe(30_000);
		await expect(storedOf(parent)).resolves.toMatchObject({ "2026-07": [true, 15_000] });
		await expect(storedOf(works)).resolves.toMatchObject({ "2026-07": [true, 8_000] });
	});

	it("gives a shared child nothing of its own, and shows it its parent's carry", async () => {
		const { account, parent, garden } = await house();
		await save("2026-06", "1 000", "0");
		await saved("2026-06", parent, "300");
		await toggled("2026-06", parent, true);
		await toggled("2026-06", garden, true);
		await line(account.id, "2026-06-10", "-40,00", garden);

		await copy("2026-07");
		const july = await budgetOf("2026-07");

		expect(lineOf(july, parent)?.rolledOver).toBe(26_000);
		expect(lineOf(july, garden)).toMatchObject({ shared: true, rolledOver: 26_000 });
		// September, set up already, takes the switch too.
		await expect(storedOf(garden)).resolves.toEqual({
			"2026-06": [true, 0],
			"2026-07": [true, 0],
			"2026-09": [true, 0],
		});
		await expect(storedOf(parent)).resolves.toMatchObject({ "2026-07": [true, 26_000] });
	});

	it("reads a recategorised line at once, and stores it at the next budget write", async () => {
		const { account, gift } = await giftsInJune();
		await save("2026-07", "1 000", "0");
		const withdrawal = await line(account.id, "2026-06-12", "-30,00");

		await sendOwn("PATCH", `/api/transactions/${withdrawal}`, { categoryId: gift });

		expect(lineOf(await budgetOf("2026-07"), gift)?.rolledOver).toBe(4_000);
		// Reading writes nothing.
		await expect(storedOf(gift)).resolves.toMatchObject({ "2026-07": [true, 7_000] });

		await save("2026-07", "900", "0");

		await expect(storedOf(gift)).resolves.toMatchObject({ "2026-07": [true, 4_000] });
	});

	it("stores the chain again after a move out of a category with rollover on", async () => {
		const { gift } = await giftsInJune();
		const leisure = await ownCategory("Loisirs");
		await save("2026-07", "1 000", "0");
		await expect(storedOf(gift)).resolves.toMatchObject({ "2026-07": [true, 7_000] });

		const { status, body } = await move("2026-06", gift, leisure, "20");

		expect(status, JSON.stringify(body)).toBe(200);
		await expect(storedOf(gift)).resolves.toMatchObject({ "2026-07": [true, 5_000] });
	});

	it("stores the chain again after a ring-fenced child's amount changes", async () => {
		const { parent, works } = await house();
		await save("2026-06", "1 000", "0");
		await saved("2026-06", parent, "200");
		await saved("2026-06", works, "100");
		await toggled("2026-06", works, true);
		await save("2026-07", "1 000", "0");
		// Ring-fenced in July too: a shared child receives nothing.
		await saved("2026-07", works, "50");
		await expect(storedOf(works)).resolves.toMatchObject({ "2026-07": [true, 10_000] });

		await saved("2026-06", works, "150");

		await expect(storedOf(works)).resolves.toMatchObject({ "2026-07": [true, 15_000] });
	});

	it("clears a stored carry once the last switch goes off", async () => {
		const { gift } = await giftsInJune();
		await save("2026-07", "1 000", "0");
		await expect(storedOf(gift)).resolves.toMatchObject({ "2026-07": [true, 7_000] });

		await toggled("2026-06", gift, false);

		await expect(storedOf(gift)).resolves.toEqual({
			"2026-06": [false, 0],
			"2026-07": [false, 0],
		});
	});

	it("refuses a month not set up, an unknown category, or out of bounds, and writes nothing", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const gift = await ownCategory("Cadeaux");
		await save("2026-06", "1 000", "0");

		const refused = await Promise.all([
			toggle("2026-07", gift, true),
			toggle("2026-06", "inconnue", true),
			toggle("2028-10", gift, true),
		]);

		expect(refused.map(({ status, body }) => [status, errorBody.parse(body).error.code])).toEqual([
			[409, "BUDGET_NOT_SET_UP"],
			[404, "NOT_FOUND"],
			[404, "NOT_FOUND"],
		]);
		await expect(amountRows()).resolves.toEqual([]);
	});

	it("requires the switch as a boolean", async () => {
		await openOwn({ openingDate: "2026-04-01" });
		const gift = await ownCategory("Cadeaux");
		await save("2026-06", "1 000", "0");

		const { status, body } = await toggle("2026-06", gift, "yes");

		expect(status).toBe(400);
		expect(errorBody.parse(body).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "rolloverEnabled", code: "invalid_type" }],
		});
		await expect(amountRows()).resolves.toEqual([]);
	});
});
