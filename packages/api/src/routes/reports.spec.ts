import type { Auth } from "../services/auth.ts";

import { sql } from "drizzle-orm";
import { testClient } from "hono/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createLogger } from "../lib/logger.ts";
import { saveHouseholdPreferences } from "../services/settings.ts";
import {
	buildApp,
	car,
	cashFlowOf,
	confirmProposals,
	errorBody,
	expense,
	home,
	listed,
	mortgage,
	netWorthOf,
	openOwn,
	own,
	ownRequest,
	ownDatabase,
	ownCard,
	ownCategory,
	pea,
	postOwn,
	sendOwn,
	temp,
	useSignedInApp,
} from "../testing/app.ts";
import { addTestUser, buildTestApp, createTestAuth, withSession } from "../testing/auth.ts";
import { insertSecurity } from "../testing/prices.ts";

useSignedInApp();

async function patchOwn(accountId: string, body: unknown) {
	const response = await buildApp(own?.db).request(`/api/accounts/${accountId}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

	expect(response.status).toBe(200);
}

describe("GET /api/reports/net-worth", () => {
	it("subtracts what a loan still owes", async () => {
		await openOwn({ openingBalance: "200 000,00" });
		await openOwn(mortgage);

		await expect(netWorthOf()).resolves.toMatchObject({
			netWorth: 2000000,
			assets: 20000000,
			liabilities: 18000000,
		});
	});

	it("adds what a PEA is worth to the assets", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		await openOwn(pea);

		await expect(netWorthOf()).resolves.toMatchObject({
			netWorth: 2600000,
			assets: 2600000,
			liabilities: 0,
		});
	});

	it("adds what a home and a car are worth to the assets", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		await openOwn(home);
		await openOwn(car);

		await expect(netWorthOf()).resolves.toMatchObject({
			netWorth: 33950000,
			assets: 33950000,
			liabilities: 0,
		});
	});

	it("subtracts what a card owes from what the checking account holds", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		await openOwn(ownCard);

		const data = await netWorthOf();

		expect(data).toMatchObject({
			period: "last_30_days",
			periodFrom: "2026-08-22",
			from: "2026-09-01",
			to: "2026-09-21",
			currency: "EUR",
			netWorth: 70000,
			assets: 100000,
			liabilities: 30000,
			change: { amount: 0, percent: 0 },
			leftOut: [],
		});
		expect(data.points).toHaveLength(21);
		expect(data.points.at(-1)).toEqual({ date: "2026-09-21", balance: 70000 });
	});

	it("starts at the earliest opening and adds a later account from its own opening", async () => {
		await openOwn({ openingDate: "2026-07-23", openingBalance: "1 000,00" });
		await openOwn({
			name: "Livret A",
			subtype: "savings",
			openingDate: "2026-09-11",
			openingBalance: "500,00",
		});

		const data = await netWorthOf("last_90_days");

		expect(data.from).toBe("2026-07-23");
		expect(data.points[0]).toEqual({ date: "2026-07-23", balance: 100000 });
		expect(data.points.find((point) => point.date === "2026-09-10")?.balance).toBe(100000);
		expect(data.points.find((point) => point.date === "2026-09-11")?.balance).toBe(150000);
		expect(data.change).toEqual({ amount: 50000, percent: 50 });
	});

	it("carries an untouched account's balance forward to today", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		vi.setSystemTime(new Date("2026-10-11T10:00:00Z"));

		const data = await netWorthOf();

		expect(data).toMatchObject({ from: "2026-09-11", to: "2026-10-11", netWorth: 100000 });
		expect(data.points).toHaveLength(31);
		expect(data.points.at(-1)).toEqual({ date: "2026-10-11", balance: 100000 });
	});

	it("ends today, leaving out a transaction dated tomorrow", async () => {
		const account = await openOwn({ openingBalance: "1 000,00" });
		await postOwn(account.id, { ...expense, date: "2026-09-22", amount: "-100,00" });

		const data = await netWorthOf();

		expect(data.netWorth).toBe(100000);
		expect(data.points.at(-1)).toEqual({ date: "2026-09-21", balance: 100000 });
	});

	it("leaves an excluded and an inactive account out of totals, points and notice", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		const excluded = await openOwn({ name: "Livret A", subtype: "savings" });
		const inactive = await openOwn(ownCard);
		await patchOwn(excluded.id, { excludedFromReports: true });
		await patchOwn(inactive.id, { active: false });

		const data = await netWorthOf();

		expect(data).toMatchObject({ netWorth: 100000, assets: 100000, liabilities: 0, leftOut: [] });
		expect(data.points.every((point) => point.balance === 100000)).toBe(true);
	});

	it("names active, reported accounts in another currency by name instead of counting them", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		const usd = await openOwn({ name: "Épargne US", currency: "USD", openingBalance: "10.00" });
		const chf = await openOwn({ name: "Compte suisse", currency: "CHF", openingBalance: "10.00" });
		const excluded = await openOwn({ name: "Exclu", currency: "USD", openingBalance: "10.00" });
		const inactive = await openOwn({ name: "Inactif", currency: "CHF", openingBalance: "10.00" });
		await patchOwn(excluded.id, { excludedFromReports: true });
		await patchOwn(inactive.id, { active: false });

		const data = await netWorthOf();

		expect(data).toMatchObject({ netWorth: 100000, assets: 100000 });
		expect(data.leftOut).toEqual([
			{ id: chf.id, name: "Compte suisse", currency: "CHF" },
			{ id: usd.id, name: "Épargne US", currency: "USD" },
		]);
		expect(data.points.at(-1)?.balance).toBe(100000);
	});

	it("counts accounts in the saved base currency and names the other accounts", async () => {
		const { db } = await ownDatabase();
		await saveHouseholdPreferences(db, { baseCurrency: "USD" });
		const euros = await openOwn({ name: "Compte en euros", openingBalance: "1 000,00" });
		await openOwn({ name: "Épargne US", currency: "USD", openingBalance: "10.00" });

		await expect(netWorthOf()).resolves.toMatchObject({
			currency: "USD",
			netWorth: 1000,
			leftOut: [{ id: euros.id, name: euros.name, currency: "EUR" }],
		});
	});

	it("adds nothing for a counted account opening after today", async () => {
		await openOwn({ openingBalance: "1 000,00" });
		await openOwn({ name: "Livret A", subtype: "savings", openingDate: "2026-09-30" });

		const data = await netWorthOf();

		expect(data).toMatchObject({ from: "2026-09-01", netWorth: 100000, assets: 100000 });
		expect(data.points).toHaveLength(21);
		expect(data.points.every((point) => point.balance === 100000)).toBe(true);
	});

	it("gives the amount alone when the period starts at zero", async () => {
		const account = await openOwn({ openingBalance: "0" });
		await postOwn(account.id, { ...expense, amount: "500,00" });

		const data = await netWorthOf();

		expect(data.points[0]?.balance).toBe(0);
		expect(data.change).toEqual({ amount: 50000, percent: null });
	});

	it("measures a rise from a negative start against its size", async () => {
		const card = await openOwn({ ...ownCard, openingBalance: "200,00" });
		await postOwn(card.id, { ...expense, label: "Remboursement", amount: "100,00" });

		const data = await netWorthOf();

		expect(data.points[0]?.balance).toBe(-20000);
		expect(data.netWorth).toBe(-10000);
		expect(data.change).toEqual({ amount: 10000, percent: 50 });
	});

	it("is empty without any account", async () => {
		await expect(netWorthOf("all_time")).resolves.toEqual({
			period: "all_time",
			periodFrom: "2021-09-21",
			from: null,
			to: "2026-09-21",
			currency: "EUR",
			netWorth: 0,
			assets: 0,
			liabilities: 0,
			points: [],
			change: null,
			leftOut: [],
		});
	});

	it("is empty when every account is excluded", async () => {
		const account = await openOwn();
		await patchOwn(account.id, { excludedFromReports: true });

		await expect(netWorthOf()).resolves.toMatchObject({
			from: null,
			netWorth: 0,
			assets: 0,
			liabilities: 0,
			points: [],
			change: null,
		});
	});

	it("reads an unknown period and an old link's « 1M » as the last 30 days, as Sure's", async () => {
		await openOwn({ openingDate: "2026-07-01", openingBalance: "1 000,00" });

		const answers = await Promise.all(
			["2W", "1M"].map(async (period) =>
				ownRequest("GET", `/api/reports/net-worth?period=${period}`),
			),
		);

		expect(answers).toMatchObject(
			Array.from({ length: 2 }, () => ({
				status: 200,
				body: { data: { period: "last_30_days", from: "2026-08-22", to: "2026-09-21" } },
			})),
		);
	});

	it("charts a custom range without a key, both days included", async () => {
		await openOwn({ openingDate: "2026-07-01", openingBalance: "1 000,00" });

		const { body } = await ownRequest(
			"GET",
			"/api/reports/net-worth?period=last_7_days&startDate=2026-08-05&endDate=2026-08-20",
		);
		const data = netWorthBody.parse(body).data;

		expect(data).toMatchObject({
			period: null,
			periodFrom: "2026-08-05",
			from: "2026-08-05",
			to: "2026-08-20",
		});
		expect(data.points).toHaveLength(16);
	});

	it.each([
		["reversed", "startDate=2026-08-20&endDate=2026-08-05"],
		["unparsable", "startDate=2026-02-30&endDate=2026-08-05"],
	])("falls back to the last 30 days for a %s range", async (_, query) => {
		await openOwn({ openingDate: "2026-07-01", openingBalance: "1 000,00" });

		const { body } = await ownRequest("GET", `/api/reports/net-worth?period=last_90_days&${query}`);

		expect(netWorthBody.parse(body).data).toMatchObject({
			period: "last_30_days",
			from: "2026-08-22",
		});
	});

	it("uses a newly saved zone at the month boundary on the same running app", async () => {
		await openOwn({ openingDate: "2026-07-01", openingBalance: "1 000,00" });
		const { api } = testClient(buildApp(own?.db));
		const netWorth = async () => {
			const response = await api.reports["net-worth"].$get({ query: { period: "current_month" } });

			expect(response.status).toBe(200);
			return (await response.json()).data;
		};

		// 00:30 on 1 October in Paris, still 30 September in UTC.
		vi.setSystemTime(new Date("2026-09-30T22:30:00Z"));
		await expect(netWorth()).resolves.toMatchObject({
			period: "current_month",
			from: "2026-10-01",
			to: "2026-10-01",
		});

		const updated = await api.preferences.household.$patch({ json: { timeZone: "UTC" } });
		expect(updated.status).toBe(200);
		await expect(netWorth()).resolves.toMatchObject({
			from: "2026-09-01",
			to: "2026-09-30",
		});
	});
});

const netWorthBody = z.object({
	data: z.object({
		period: z.string().nullable(),
		periodFrom: z.string(),
		from: z.string().nullable(),
		to: z.string(),
		points: z.array(z.unknown()),
	}),
});

/** A line of the cash-flow breakdown, in the colour and icon `category()` gives. */
const line = (
	categoryId: string | null,
	name: string | null,
	amount: number,
	share: number | null = 1,
) => ({
	categoryId,
	name,
	color: categoryId === null ? null : "#e99537",
	icon: categoryId === null ? null : "tag",
	amount,
	share,
});

async function spend(accountId: string, amount: string, categoryId?: string, date = "2026-09-10") {
	const id = await postOwn(accountId, { date, label: "Opération", amount });

	if (categoryId !== undefined) {
		await sendOwn("PATCH", `/api/transactions/${id}`, { categoryId });
	}

	return id;
}

describe("GET /api/reports/cash-flow", () => {
	// Opened before September, so a row can sit on the month's first day.
	const august = { openingDate: "2026-08-01" } as const;

	it("rolls a sub-category up into its parent", async () => {
		const account = await openOwn(august);
		const courses = await ownCategory("Courses");
		const bio = await ownCategory("Bio", { parentId: courses });
		await spend(account.id, "-30,00", courses);
		await spend(account.id, "-20,00", bio);

		const data = await cashFlowOf("2026-09");

		expect(data).toEqual({
			period: null,
			from: "2026-09-01",
			to: "2026-09-30",
			currency: "EUR",
			income: 0,
			expenses: -5000,
			lines: { income: [], expense: [line(courses, "Courses", -5000)] },
			leftOut: [],
			sankey: {
				nodes: [
					expect.objectContaining({ id: "cash_flow_node", amount: 0 }),
					expect.objectContaining({ id: `expense_${courses}`, amount: 5000, share: 1 }),
					expect.objectContaining({ id: `expense_sub_${bio}`, amount: 2000, share: 0.4 }),
				],
				links: [
					expect.objectContaining({ source: 0, target: 1, amount: 5000 }),
					expect.objectContaining({ source: 1, target: 2, amount: 2000 }),
				],
			},
		});
	});

	it("lowers a category and « Dépenses » by a refund, Sure's net view", async () => {
		const account = await openOwn(august);
		const courses = await ownCategory("Courses");
		await spend(account.id, "-80,00", courses);
		await spend(account.id, "20,00", courses);

		const data = await cashFlowOf("2026-09");

		expect(data.expenses).toBe(-6000);
		expect(data.lines.expense).toEqual([line(courses, "Courses", -6000)]);
	});

	it("nets « Sans catégorie » into an income line of +60 €, where it split into +100 € and −40 €", async () => {
		const account = await openOwn(august);
		await spend(account.id, "100,00");
		await spend(account.id, "-40,00");

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({
			income: 6000,
			expenses: 0,
			lines: { income: [line(null, null, 6000)], expense: [] },
		});
	});

	it("leaves out excluded rows, internal moves, card payments and uncounted accounts", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const livret = await openOwn({ ...august, name: "Livret A", subtype: "savings" });
		const card = await openOwn({ ...august, ...ownCard });
		const excludedAccount = await openOwn({ ...august, name: "Exclu" });
		const inactive = await openOwn({ ...august, name: "Inactif" });
		const dollars = await openOwn({ ...august, name: "US", currency: "USD", openingBalance: "0" });
		await patchOwn(excludedAccount.id, { excludedFromReports: true });
		await patchOwn(inactive.id, { active: false });
		await spend(checking.id, "-12,00");
		const excluded = await spend(checking.id, "-13,00");
		await sendOwn("PATCH", `/api/transactions/${excluded}`, { excluded: true });
		// Each pair links on creation: same amount, opposite signs, days apart.
		await spend(checking.id, "-500,00", undefined, "2026-09-11");
		await spend(livret.id, "500,00", undefined, "2026-09-12");
		await spend(checking.id, "-300,00", undefined, "2026-09-14");
		await spend(card.id, "300,00", undefined, "2026-09-14");
		await spend(excludedAccount.id, "-14,00");
		await spend(inactive.id, "-15,00");
		await spend(dollars.id, "-16.00");
		await confirmProposals();
		const transfers = await listed("?direction=transfer");
		expect(transfers.items).toHaveLength(4);

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({
			income: 0,
			expenses: -1200,
			lines: { income: [], expense: [line(null, null, -1200)] },
		});
	});

	it("leaves a one-time −900 € out of « Dépenses », where it counted, and the list's total keeps it", async () => {
		const account = await openOwn(august);
		const appliances = await ownCategory("Électroménager");
		const oneTime = await spend(account.id, "-900,00", appliances);
		await sendOwn("PATCH", `/api/transactions/${oneTime}`, { oneTime: true });
		await spend(account.id, "-12,00");

		const data = await cashFlowOf("2026-09");
		const list = await listed(`?account=${account.id}`);

		expect(data).toMatchObject({
			expenses: -1200,
			lines: { income: [], expense: [line(null, null, -1200)] },
		});
		expect(list).toMatchObject({ total: 2, sum: { amount: -91_200, expense: -91_200 } });
	});

	it("counts a loan payment's outflow in « Dépenses », its loan side in neither", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const loan = await openOwn({ ...august, ...mortgage });
		const outflow = await spend(checking.id, "-1 200,00", undefined, "2026-09-12");
		const inflow = await spend(loan.id, "1 200,00", undefined, "2026-09-12");
		await confirmProposals();
		const [matched] = (await listed("?direction=transfer")).items;
		expect(matched?.transfer?.kind).toBe("loan_payment");

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({
			income: 0,
			expenses: -120000,
			lines: { income: [], expense: [line(null, null, -120000)] },
		});
		// The « Sans catégorie » drill-down lists what the line counts.
		const drilled = await listed("?category=none&from=2026-09-01&to=2026-09-30");
		expect(drilled.items.map((item) => item.id)).toEqual([outflow]);
		expect(drilled.items.map((item) => item.id)).not.toContain(inflow);
	});

	it("counts a contribution's outflow in « Dépenses » under « Contributions aux investissements », its PEA side in neither", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const account = await openOwn({ ...august, ...pea });
		const outflow = await spend(checking.id, "-500,00", undefined, "2026-09-12");
		const inflow = await spend(account.id, "500,00", undefined, "2026-09-12");
		await confirmProposals();
		const [matched] = (await listed("?direction=transfer")).items;
		expect(matched?.transfer?.kind).toBe("investment_contribution");

		const data = await cashFlowOf("2026-09");
		const categoryId = data.lines.expense[0]?.categoryId ?? "";

		expect(categoryId).not.toBe("");
		expect(data).toMatchObject({
			income: 0,
			expenses: -50000,
			lines: {
				income: [],
				expense: [
					{
						...line(categoryId, "Contributions aux investissements", -50000),
						color: "#0d9488",
						icon: "trending-up",
					},
				],
			},
		});
		const drilled = await listed(`?category=${categoryId}&from=2026-09-01&to=2026-09-30`);
		expect(drilled.items.map((item) => item.id)).toEqual([outflow]);
		expect(drilled.items.map((item) => item.id)).not.toContain(inflow);
	});

	it("counts nothing of a PEA's own line, where it was a −15 € expense, as Sure leaves tax-advantaged accounts out", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const account = await openOwn({ ...august, ...pea });
		await spend(account.id, "-15,00");
		await spend(checking.id, "-12,00");

		await expect(cashFlowOf("2026-09")).resolves.toMatchObject({
			income: 0,
			expenses: -1200,
			lines: { income: [], expense: [line(null, null, -1200)] },
		});
	});

	it("counts a loan payment's outflow in the category picked on it", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const loan = await openOwn({ ...august, ...mortgage });
		const housing = await ownCategory("Logement");
		const outflow = await spend(checking.id, "-1 200,00", undefined, "2026-09-12");
		await spend(loan.id, "1 200,00", undefined, "2026-09-12");
		await confirmProposals();
		const [matched] = (await listed("?direction=transfer")).items;
		expect(matched?.transfer?.kind).toBe("loan_payment");

		await sendOwn("PATCH", `/api/transactions/${outflow}`, { categoryId: housing });
		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({
			expenses: -120000,
			lines: { income: [], expense: [line(housing, "Logement", -120000)] },
		});
		const drilled = await listed(`?category=${housing}&from=2026-09-01&to=2026-09-30`);
		expect(drilled.items.map((item) => item.id)).toEqual([outflow]);
	});

	it("keeps and counts the category a contribution had before its match", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const account = await openOwn({ ...august, ...pea });
		const savings = await ownCategory("Épargne");
		const outflow = await spend(checking.id, "-500,00", savings, "2026-09-12");
		await spend(account.id, "500,00", undefined, "2026-09-12");
		await confirmProposals();
		const [matched] = (await listed("?direction=transfer")).items;
		expect(matched?.transfer?.kind).toBe("investment_contribution");

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({
			expenses: -50000,
			lines: { income: [], expense: [line(savings, "Épargne", -50000)] },
		});
		const { items } = await listed(`?category=${savings}`);
		expect(items.map((item) => item.id)).toEqual([outflow]);
		expect(items[0]?.categoryId).toBe(savings);
	});

	it("counts neither side of a move between two investments", async () => {
		const account = await openOwn({ ...august, ...pea });
		const lifeInsurance = await openOwn({
			...august,
			...pea,
			name: "Assurance-vie",
			subtype: "assurance_vie",
		});
		await spend(account.id, "-700,00", undefined, "2026-09-12");
		await spend(lifeInsurance.id, "700,00", undefined, "2026-09-12");
		await confirmProposals();
		const [matched] = (await listed("?direction=transfer")).items;
		expect(matched?.transfer?.kind).toBe("internal_move");

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({ income: 0, expenses: 0, lines: { income: [], expense: [] } });
	});

	it("counts neither side of a move into a home", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const account = await openOwn({ ...august, ...home });
		await spend(checking.id, "-2 000,00", undefined, "2026-09-12");
		await spend(account.id, "2 000,00", undefined, "2026-09-12");
		await confirmProposals();
		const [matched] = (await listed("?direction=transfer")).items;
		expect(matched?.transfer?.kind).toBe("internal_move");

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({ income: 0, expenses: 0, lines: { income: [], expense: [] } });
	});

	it("leaves out a transfer side put in a category before its match", async () => {
		const checking = await openOwn({ ...august, name: "Compte courant" });
		const livret = await openOwn({ ...august, name: "Livret A", subtype: "savings" });
		const courses = await ownCategory("Courses");
		const outflow = await spend(checking.id, "-500,00", courses);
		await spend(livret.id, "500,00", undefined, "2026-09-12");
		// A proposal counts as the two lines it joins until confirmed, as Sure's `d55eac220`.
		await expect(cashFlowOf("2026-09")).resolves.toMatchObject({
			income: 50000,
			expenses: -50000,
		});
		await confirmProposals();
		const matched = (await listed("?direction=transfer")).items.find((item) => item.id === outflow);
		expect(matched?.transfer).not.toBeNull();

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({ income: 0, expenses: 0, lines: { income: [], expense: [] } });
	});

	it("counts the month's first and last days, not the next month's first", async () => {
		const account = await openOwn(august);
		await spend(account.id, "-1,00", undefined, "2026-08-31");
		await spend(account.id, "-2,00", undefined, "2026-09-01");
		await spend(account.id, "-4,00", undefined, "2026-09-30");
		await spend(account.id, "-8,00", undefined, "2026-10-01");

		await expect(cashFlowOf("2026-09")).resolves.toMatchObject({ expenses: -600 });
	});

	it("puts a category that earns and spends on the expense side, where it lowered income to zero", async () => {
		const account = await openOwn(august);
		const salaire = await ownCategory("Salaire");
		const primes = await ownCategory("Primes");
		await spend(account.id, "50,00", salaire);
		await spend(account.id, "-50,00", primes);

		const data = await cashFlowOf("2026-09");

		expect(data).toMatchObject({
			income: 5000,
			expenses: -5000,
			lines: {
				income: [line(salaire, "Salaire", 5000)],
				expense: [line(primes, "Primes", -5000)],
			},
		});
	});

	it("is zero with empty lines for a month without counted rows", async () => {
		await openOwn(august);

		await expect(cashFlowOf("2026-02")).resolves.toEqual({
			period: null,
			from: "2026-02-01",
			to: "2026-02-28",
			currency: "EUR",
			income: 0,
			expenses: 0,
			lines: { income: [], expense: [] },
			leftOut: [],
			sankey: { nodes: [expect.objectContaining({ id: "cash_flow_node" })], links: [] },
		});
	});

	it("reads the dashboard's period: the last 30 days by default, a key, and a range that does not parse as the default", async () => {
		const account = await openOwn(august);
		await spend(account.id, "-1,00", undefined, "2026-08-21");
		await spend(account.id, "-2,00", undefined, "2026-08-22");
		await spend(account.id, "-4,00", undefined, "2026-09-21");

		const byDefault = await ownRequest("GET", "/api/reports/cash-flow");
		const currentMonth = await ownRequest("GET", "/api/reports/cash-flow?period=current_month");
		const broken = await ownRequest(
			"GET",
			"/api/reports/cash-flow?startDate=2026-09-30&endDate=2026-09-01",
		);

		expect(cashFlowBody.parse(byDefault.body).data).toMatchObject({
			period: "last_30_days",
			from: "2026-08-22",
			to: "2026-09-21",
			expenses: -600,
		});
		expect(cashFlowBody.parse(currentMonth.body).data).toMatchObject({
			period: "current_month",
			from: "2026-09-01",
			expenses: -400,
		});
		expect(cashFlowBody.parse(broken.body).data).toMatchObject({ period: "last_30_days" });
	});
});

const cashFlowBody = z.object({
	data: z.object({
		period: z.string().nullable(),
		from: z.string(),
		to: z.string(),
		expenses: z.number(),
	}),
});

const moneyFlowBody = z.object({
	data: z.object({
		month: z.string(),
		from: z.string(),
		to: z.string(),
		income: z.number(),
		expenses: z.number(),
		balance: z.number(),
		accountIds: z.array(z.string()).nullable(),
		accounts: z.array(z.object({ id: z.string(), name: z.string() })),
		bars: z.array(
			z.object({
				month: z.string(),
				income: z.number(),
				expenses: z.number(),
				highlighted: z.boolean(),
				partial: z.boolean(),
			}),
		),
	}),
});

async function moneyFlowOf(query: string) {
	const { status, body } = await ownRequest("GET", `/api/reports/money-flow${query}`);

	expect(status).toBe(200);

	return moneyFlowBody.parse(body).data;
}

describe("GET /api/reports/money-flow", () => {
	const may = { openingDate: "2026-05-01" } as const;

	it("gives six months of gross income and expenses, the month picked last and highlighted, this one cut to today", async () => {
		const account = await openOwn({ ...may, name: "Courant" });
		await spend(account.id, "2 000,00", undefined, "2026-09-01");
		await spend(account.id, "-80,00", undefined, "2026-09-10");
		await spend(account.id, "30,00", undefined, "2026-09-12");
		await spend(account.id, "-500,00", undefined, "2026-09-25");
		await spend(account.id, "-40,00", undefined, "2026-06-15");

		const data = await moneyFlowOf("");

		expect(data).toMatchObject({
			month: "2026-09",
			from: "2026-09-01",
			to: "2026-09-21",
			income: 203000,
			expenses: -8000,
			balance: 195000,
			accountIds: null,
			accounts: [{ id: account.id, name: "Courant" }],
		});
		expect(data.bars.map((bar) => bar.month)).toEqual([
			"2026-04",
			"2026-05",
			"2026-06",
			"2026-07",
			"2026-08",
			"2026-09",
		]);
		expect(data.bars.at(-1)).toMatchObject({ highlighted: true, partial: true });
		expect(data.bars[2]).toMatchObject({
			expenses: -4000,
			income: 0,
			highlighted: false,
			partial: false,
		});
	});

	it("reads a month after this one, or one that does not parse, as this month, and an earlier one as asked", async () => {
		await openOwn(may);

		await expect(moneyFlowOf("?month=2027-03")).resolves.toMatchObject({ month: "2026-09" });
		await expect(moneyFlowOf("?month=abc")).resolves.toMatchObject({ month: "2026-09" });
		await expect(moneyFlowOf("?month=2026-06")).resolves.toMatchObject({
			month: "2026-06",
			from: "2026-06-01",
			to: "2026-06-30",
		});
		const early = await moneyFlowOf("?month=2019-02");
		expect(early.bars[0]?.month).toBe("2018-09");
	});

	it("totals the accounts picked, drops an unknown id, reads none left as all, and never offers a PEA", async () => {
		const checking = await openOwn({ ...may, name: "Courant" });
		const livret = await openOwn({ ...may, name: "Livret", subtype: "savings" });
		const account = await openOwn({ ...may, ...pea });
		await spend(checking.id, "-10,00");
		await spend(livret.id, "25,00");

		const lone = await moneyFlowOf(`?accountIds=${checking.id}`);
		const picked = await moneyFlowOf(`?accountIds=${livret.id}&accountIds=unknown`);
		const unknown = await moneyFlowOf("?accountIds=unknown");
		const ineligible = await moneyFlowOf(`?accountIds=${account.id}`);

		// A lone key reaches the schema as a string.
		expect(lone).toMatchObject({ accountIds: [checking.id], income: 0, expenses: -1000 });
		expect(picked).toMatchObject({ accountIds: [livret.id], income: 2500, expenses: 0 });
		expect(unknown).toMatchObject({ accountIds: null, income: 2500, expenses: -1000 });
		expect(ineligible.accountIds).toBeNull();
		expect(picked.accounts.map((row) => row.name)).toEqual(["Courant", "Livret"]);
	});
});

const spendingTrendBody = z.object({
	data: z.object({
		month: z.string(),
		previousMonth: z.string(),
		days: z.number(),
		current: z.array(z.object({ day: z.number(), date: z.string(), amount: z.number() })),
		previous: z.array(z.object({ day: z.number(), date: z.string(), amount: z.number() })),
		currentTotal: z.number(),
		previousTotal: z.number(),
		previousComparisonDay: z.number().nullable(),
	}),
});

async function spendingTrendOf(query: string) {
	const { status, body } = await ownRequest("GET", `/api/reports/spending-trend${query}`);

	expect(status).toBe(200);

	return spendingTrendBody.parse(body).data;
}

describe("GET /api/reports/spending-trend", () => {
	const july = { openingDate: "2026-07-01" } as const;

	it("compares this month's spending to day 21 with the previous month's same days, its whole curve drawn", async () => {
		const account = await openOwn(july);
		await spend(account.id, "-10,00", undefined, "2026-08-05");
		await spend(account.id, "-90,00", undefined, "2026-08-30");
		await spend(account.id, "-25,00", undefined, "2026-09-02");
		await spend(account.id, "15,00", undefined, "2026-09-03");

		const data = await spendingTrendOf("");

		expect(data).toMatchObject({
			month: "2026-09",
			previousMonth: "2026-08",
			days: 30,
			currentTotal: -2500,
			previousTotal: -1000,
			previousComparisonDay: 21,
		});
		expect(data.current).toHaveLength(21);
		expect(data.current[2]).toEqual({ day: 3, date: "2026-09-03", amount: -2500 });
		// August's 31 days fold into September's 30, its last point holding the 31st's total.
		expect(data.previous).toHaveLength(30);
		expect(data.previous.at(-1)).toEqual({ day: 30, date: "2026-08-31", amount: -10000 });
	});

	it("compares a past month with the whole previous one, and reads a future month as this one", async () => {
		const account = await openOwn(july);
		await spend(account.id, "-10,00", undefined, "2026-07-31");
		await spend(account.id, "-30,00", undefined, "2026-08-31");

		await expect(spendingTrendOf("?month=2026-08")).resolves.toMatchObject({
			month: "2026-08",
			days: 31,
			currentTotal: -3000,
			previousTotal: -1000,
			previousComparisonDay: null,
		});
		await expect(spendingTrendOf("?month=2027-01")).resolves.toMatchObject({
			month: "2026-09",
		});
	});
});

const investmentBody = z.object({
	data: z.discriminatedUnion("available", [
		z.object({ available: z.literal(false) }),
		z.object({
			available: z.literal(true),
			period: z.string().nullable(),
			from: z.string(),
			to: z.string(),
			currency: z.string(),
			value: z.number(),
			totalReturn: z
				.object({ gain: z.number(), percent: z.string(), trend: z.string() })
				.nullable(),
			holdings: z.array(
				z.object({
					security: z.object({ id: z.string(), name: z.string(), ticker: z.string().nullable() }),
					amount: z.number(),
					weight: z.string().nullable(),
					returnPercent: z.string().nullable(),
					returnTrend: z.enum(["up", "down", "flat"]).nullable(),
				}),
			),
			activity: z.object({
				contributions: z.number(),
				withdrawals: z.number(),
				trades: z.number(),
			}),
			leftOut: z.array(z.object({ id: z.string(), name: z.string(), currency: z.string() })),
		}),
	]),
});

async function investmentSummaryOf(query = "") {
	const { status, body } = await ownRequest("GET", `/api/reports/investment-summary${query}`);

	expect(status).toBe(200);

	return investmentBody.parse(body).data;
}

describe("GET /api/reports/investment-summary", () => {
	it("is unavailable for a household with a checking account alone", async () => {
		await openOwn();

		await expect(investmentSummaryOf()).resolves.toEqual({ available: false });
	});

	it("reads the dashboard's period: the last 30 days by default, and a custom range without a key", async () => {
		const account = await openOwn({ ...pea, openingDate: "2026-07-01" });
		if (own === undefined) {
			throw new Error("openOwn() opens the test's own database.");
		}

		const securityId = await insertSecurity(own.db, {}, { held: false });
		const security = { source: "known", id: securityId };
		const trade = async (body: Record<string, unknown>) =>
			expect((await ownRequest("POST", `/api/accounts/${account.id}/trades`, body)).status).toBe(
				201,
			);
		await trade({
			side: "buy",
			security,
			date: "2026-07-15",
			quantity: "10",
			price: "100",
			fee: "5",
		});
		await trade({
			side: "sell",
			security,
			date: "2026-09-10",
			quantity: "4",
			price: "125",
			fee: "0",
		});
		await trade({ side: "dividend", security, date: "2026-09-11", amount: "12" });

		const byDefault = await investmentSummaryOf();
		const july = await investmentSummaryOf("?startDate=2026-07-01&endDate=2026-07-31");

		expect(byDefault).toMatchObject({
			available: true,
			period: "last_30_days",
			from: "2026-08-22",
			to: "2026-09-21",
			activity: { contributions: 0, withdrawals: 0, trades: 2 },
		});
		expect(july).toMatchObject({
			period: null,
			from: "2026-07-01",
			to: "2026-07-31",
			activity: { contributions: 0, withdrawals: 0, trades: 1 },
		});
		// 25 000 € − 1 005 € + 500 € + 12 € of cash, and 6 shares at 125 €,
		// bought at 100,50 € with the fee: +147 € on 603 €.
		expect(july).toMatchObject({
			value: 2_450_700 + 75_000,
			holdings: [
				{
					security: { id: securityId },
					amount: 75_000,
					returnPercent: "24.378109",
					returnTrend: "up",
				},
			],
		});
	});
});

const reportsPageBody = z.object({
	data: z.object({
		period: z.object({ type: z.string(), from: z.string(), to: z.string(), swapped: z.boolean() }),
		navigation: z.object({ atLatest: z.boolean() }).nullable(),
		hasTransactions: z.boolean(),
		summary: z.object({ income: z.number(), expenses: z.number() }),
		breakdown: z.object({
			expense: z.array(z.object({ kind: z.string(), total: z.number() })),
		}),
	}),
});

describe("GET /api/reports/page", () => {
	it("requires a signed-in session before reading investment figures", async () => {
		const silent = createLogger("silent");
		const unsigned = buildTestApp(temp.db, silent, createTestAuth(temp.db, silent));
		const read = await unsigned.request("/api/reports/page");
		expect(read.status).toBe(401);
		expect(errorBody.parse(await read.json()).error.code).toBe("UNAUTHORIZED");
	});

	it("answers the period, the summary and the breakdown in one read", async () => {
		const account = await openOwn({ openingBalance: "1 000,00" });
		await postOwn(account.id, expense);

		const read = await ownRequest(
			"GET",
			"/api/reports/page?periodType=monthly&startDate=2026-09-01&endDate=2026-09-30",
		);

		expect(read.status).toBe(200);
		const { data } = reportsPageBody.parse(read.body);
		expect(data.period).toEqual({
			type: "monthly",
			from: "2026-09-01",
			to: "2026-09-30",
			swapped: false,
		});
		expect(data.navigation?.atLatest).toBe(true);
		expect(data.hasTransactions).toBe(true);
		expect(data.summary).toEqual(expect.objectContaining({ income: 0, expenses: 4290 }));
		expect(data.breakdown.expense).toEqual([
			expect.objectContaining({ kind: "uncategorized", total: 4290 }),
		]);
	});

	it("reads an unknown type as monthly and swaps a reversed custom range", async () => {
		const unknown = await ownRequest("GET", "/api/reports/page?periodType=weekly&startDate=nope");
		const reversed = await ownRequest(
			"GET",
			"/api/reports/page?periodType=custom&startDate=2026-09-20&endDate=2026-09-05",
		);

		expect(reportsPageBody.parse(unknown.body).data.period).toMatchObject({
			type: "monthly",
			from: "2026-09-01",
			to: "2026-09-30",
		});
		const farOff = await ownRequest(
			"GET",
			"/api/reports/page?periodType=custom&startDate=0001-01-01&endDate=9999-12-31",
		);

		// Outside 1900 to 2100, a date is the type's default, as one that does not parse.
		expect(reportsPageBody.parse(farOff.body).data.period).toMatchObject({
			from: "2026-08-21",
			to: "2026-09-21",
		});
		expect(reportsPageBody.parse(reversed.body).data).toMatchObject({
			period: { from: "2026-09-05", to: "2026-09-20", swapped: true },
			navigation: null,
		});
	});
});

describe("GET /api/reports/export", () => {
	it("downloads the period's CSV under Sure's name", async () => {
		const account = await openOwn({ openingBalance: "1 000,00" });
		await postOwn(account.id, expense);

		const response = await buildApp(own?.db).request(
			"/api/reports/export?periodType=monthly&startDate=2026-09-01&endDate=2026-09-30",
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
		expect(response.headers.get("content-disposition")).toContain(
			'attachment; filename="transactions_breakdown_20260901_to_20260930.csv"',
		);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect((await response.text()).split("\n").slice(0, 3)).toEqual([
			'"Category","Sep 2026","Total"',
			'"EXPENSES","",""',
			expect.stringMatching(/^"Uncategorized",/u),
		]);
	});
});

const reportsLayoutBody = z.object({
	data: z.strictObject({
		sectionOrder: z.array(z.string()),
		collapsedSections: z.record(z.string(), z.boolean()),
		biggestExpensesLimit: z.literal([5, 10, 25]),
	}),
});

const storedReportsLayouts = async (db: typeof temp.db) =>
	(await db.all<{ layout: string | null }>(sql`select reports_layout as layout from users`)).map(
		(row) => row.layout,
	);

describe("/api/reports/layout", () => {
	it("reads Sure's default, then each change merged, the order replaced", async () => {
		await openOwn();
		const first = await ownRequest("GET", "/api/reports/layout");

		expect(reportsLayoutBody.parse(first.body).data).toEqual({
			sectionOrder: [
				"trends_insights",
				"transactions_breakdown",
				"net_worth",
				"investment_performance",
				"investment_flows",
				"biggest_expenses",
			],
			biggestExpensesLimit: 10,
			collapsedSections: {
				biggest_expenses: false,
				net_worth: false,
				trends_insights: false,
				transactions_breakdown: false,
				investment_performance: false,
				investment_flows: false,
			},
		});

		await ownRequest("PATCH", "/api/reports/layout", {
			collapsedSections: { net_worth: true },
			biggestExpensesLimit: 25,
		});
		await ownRequest("PATCH", "/api/reports/layout", {
			sectionOrder: ["transactions_breakdown", "trends_insights", "net_worth"],
		});
		const read = await ownRequest("GET", "/api/reports/layout");

		expect(reportsLayoutBody.parse(read.body).data).toEqual({
			sectionOrder: [
				"transactions_breakdown",
				"trends_insights",
				"net_worth",
				"investment_performance",
				"investment_flows",
				"biggest_expenses",
			],
			biggestExpensesLimit: 25,
			collapsedSections: {
				biggest_expenses: false,
				net_worth: true,
				trends_insights: false,
				transactions_breakdown: false,
				investment_performance: false,
				investment_flows: false,
			},
		});
	});

	it("refuses an unknown key with its field, nothing stored", async () => {
		await openOwn();
		const refused = await ownRequest("PATCH", "/api/reports/layout", { sectionOrder: ["foo"] });

		expect(refused.status).toBe(400);
		const { error } = errorBody.parse(refused.body);
		expect(error.code).toBe("VALIDATION_ERROR");
		expect(error.fields).toEqual([expect.objectContaining({ path: "sectionOrder.0" })]);
		expect(await storedReportsLayouts(own?.db ?? temp.db)).toEqual([null]);
	});

	it("refuses an order naming a section twice", async () => {
		await openOwn();
		const refused = await ownRequest("PATCH", "/api/reports/layout", {
			sectionOrder: ["net_worth", "net_worth"],
		});

		expect(refused.status).toBe(400);
		const { error } = errorBody.parse(refused.body);
		expect(error.code).toBe("VALIDATION_ERROR");
		expect(error.fields).toEqual([{ path: "sectionOrder", code: "duplicate_section" }]);
	});

	describe("as a guest", () => {
		const silent = createLogger("silent");
		let auth: Auth;
		let guestCookie: string;

		// One guest sign-in for the block: Better Auth allows three per ten seconds.
		beforeAll(async () => {
			auth = createTestAuth(temp.db, silent);
			guestCookie = await addTestUser(buildTestApp(temp.db, silent, auth), auth);
			await insertSecurity(temp.db, { name: "Guest report holding" });
		});

		const guest = () => withSession(buildTestApp(temp.db, silent, auth), guestCookie);

		it("reads investment figures as a guest without changing preferences", async () => {
			const read = await guest().request("/api/reports/page");
			expect(read.status).toBe(200);
			const report = z
				.object({
					data: z.object({
						investments: z.object({
							available: z.literal(true),
							holdings: z.array(z.object({ security: z.object({ name: z.string() }) })),
						}),
					}),
				})
				.parse(await read.json());
			expect(report.data.investments.holdings.map((holding) => holding.security.name)).toContain(
				"Guest report holding",
			);
		});

		it("is refused FORBIDDEN on a save, nothing written, and still downloads the CSV", async () => {
			const refused = await guest().request("/api/reports/layout", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					collapsedSections: { investment_performance: true, investment_flows: true },
					biggestExpensesLimit: 5,
				}),
			});
			const exported = await guest().request("/api/reports/export");

			expect(refused.status).toBe(403);
			expect(errorBody.parse(await refused.json()).error.code).toBe("FORBIDDEN");
			expect(await temp.db.all(sql`select 1 from users where reports_layout is not null`)).toEqual(
				[],
			);
			expect(exported.status).toBe(200);
			expect(exported.headers.get("content-type")).toBe("text/csv; charset=utf-8");
		});
	});
});

it("accepts both investment section keys for administrator layout writes", async () => {
	await openOwn();
	const saved = await ownRequest("PATCH", "/api/reports/layout", {
		sectionOrder: ["investment_flows", "investment_performance"],
		collapsedSections: { investment_flows: true, investment_performance: true },
	});
	expect(saved.status).toBe(200);
	expect(reportsLayoutBody.parse(saved.body).data).toMatchObject({
		sectionOrder: [
			"investment_flows",
			"investment_performance",
			"net_worth",
			"trends_insights",
			"transactions_breakdown",
			"biggest_expenses",
		],
		collapsedSections: { investment_flows: true, investment_performance: true },
	});
});
