import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import type { ActivityLabel } from "@archant/data/activity-labels";
import { toMinorUnits } from "@archant/data/money";
import { securities } from "@archant/data/schema/securities";
import { transactions } from "@archant/data/schema/transactions";
import { transferFees } from "@archant/data/schema/transfer-fees";
import { transfers } from "@archant/data/schema/transfers";

import { countsInCashFlow } from "../../domain/cash-flow.ts";
import { monthRange } from "../../domain/dates.ts";
import { quantity as qty, tradePrice } from "../../testing/decimals.ts";
import {
	add,
	addStandard,
	asUser,
	contributionOf,
	bankDeps,
	deps,
	firstPage,
	importStatement,
	insertTransfer,
	loanPaymentOf,
	newCategory,
	newMerchant,
	newTag,
	openChecking,
	openHousehold,
	openLoan,
	openPea,
	pairOf,
	salary,
	setToday,
	splitInTwo,
	statementOf,
	temp,
	transferAmount,
	useLedgerDatabase,
} from "../../testing/ledger.ts";
import { createTempDatabase } from "../../testing/temp-database.ts";
import { updateAccount } from "../accounts.ts";
import { bulkUpdateTransactions, updateTransaction } from "./edits.ts";
import {
	investmentContributions,
	investmentFunding,
	cashFlowByCategory,
	cashFlowByMonth,
	entryOrigins,
	findTransaction,
	listTransactions,
	listTransactionsById,
	sumTransactions,
	sumTransactionsByLabel,
	oldestEntryDate,
} from "./queries.ts";
import { recordTrade } from "./trades.ts";

useLedgerDatabase();

describe("entryOrigins", () => {
	it("names the import behind each imported entry and leaves manual ones out", async () => {
		const account = await openChecking();
		const manual = await add(account.id);
		const { result } = await importStatement(account.id, statementOf(salary));
		const [imported = ""] = result.created;

		const origins = await entryOrigins(deps(), [manual, imported]);

		expect([...origins.keys()]).toEqual([imported]);
		const origin = origins.get(imported);
		expect(origin).toMatchObject({ kind: "import", source: "ofx" });
		expect(origin?.kind === "import" && typeof origin.confirmedAt).toBe("number");
		await expect(entryOrigins(deps(), [])).resolves.toEqual(new Map());
	});
});

describe("listTransactions", () => {
	it("orders by date, then creation, then id, most recent first, and pages", async () => {
		const account = await openChecking();
		const first = await add(account.id, { date: "2026-09-12", label: "A" });
		setToday("2026-09-21T10:00:01Z");
		const second = await add(account.id, { date: "2026-09-12", label: "B" });
		const older = await add(account.id, { date: "2026-09-02", label: "C" });

		const all = await listTransactions(
			deps(),
			{ accountIds: [account.id] },
			{ page: 1, pageSize: 50 },
		);
		const secondPage = await listTransactions(
			deps(),
			{ accountIds: [account.id] },
			{ page: 2, pageSize: 2 },
		);

		expect(all.items.map((item) => item.id)).toEqual([second, first, older]);
		expect(all.total).toBe(3);
		expect(secondPage).toEqual({ items: [expect.objectContaining({ id: older })], total: 3 });
	});
});

// Two accounts of the I/O matrix of Story 1.5, each test with its own pair, so
// rows from other tests never match.
async function openPair() {
	const joint = await openChecking({ name: "Compte joint" });
	const card = await openChecking({
		name: "Carte",
		type: "credit_card",
		subtype: null,
		openingBalance: toMinorUnits(0),
	});

	return { joint, card, accountIds: [joint.id, card.id] };
}

const labelsOf = (page: { items: { label: string }[] }) => page.items.map((item) => item.label);

describe("listTransactions across accounts", () => {
	it("lists every account's transactions most recent first, with the account's name", async () => {
		const { joint, card, accountIds } = await openPair();
		await add(joint.id, { date: "2026-09-02", label: "C1" });
		await add(card.id, { date: "2026-09-05", label: "K1" });
		await add(joint.id, { date: "2026-09-08", label: "C2" });
		await add(card.id, { date: "2026-09-11", label: "K2" });
		await add(joint.id, { date: "2026-09-14", label: "C3" });
		await add(card.id, { date: "2026-09-17", label: "K3" });

		const page = await listTransactions(deps(), { accountIds }, firstPage);

		expect(labelsOf(page)).toEqual(["K3", "C3", "K2", "C2", "K1", "C1"]);
		expect(page.total).toBe(6);
		expect(page.items[0]).toMatchObject({ accountId: card.id, accountName: "Carte" });
		expect(page.items[1]).toMatchObject({ accountId: joint.id, accountName: "Compte joint" });
	});

	it("lists every account when no account is named", async () => {
		const { joint } = await openPair();
		const label = `Partout ${crypto.randomUUID()}`;
		await add(joint.id, { label });

		const page = await listTransactions(deps(), { q: label }, firstPage);

		expect(labelsOf(page)).toEqual([label]);
	});

	it("combines account, dates and text, the text in the label or the notes", async () => {
		const { joint, card, accountIds } = await openPair();
		await add(joint.id, { date: "2026-09-02", label: "Carrefour", notes: null });
		await add(joint.id, { date: "2026-09-03", label: "Carrefour Market" });
		await add(joint.id, { date: "2026-09-05", label: "Épicerie", notes: "chez CARREFOUR" });
		await add(joint.id, { date: "2026-09-12", label: "Carrefour City" });
		await add(joint.id, { date: "2026-09-06", label: "Boulangerie" });
		await add(card.id, { date: "2026-09-06", label: "Carrefour" });

		const page = await listTransactions(
			deps(),
			{ accountIds: [joint.id], from: "2026-09-03", to: "2026-09-10", q: "carre" },
			firstPage,
		);

		expect(labelsOf(page)).toEqual(["Épicerie", "Carrefour Market"]);
		expect(page.total).toBe(2);
		await expect(
			listTransactions(deps(), { accountIds, q: "carrefour" }, firstPage),
		).resolves.toMatchObject({ total: 5 });
	});

	it("matches %, _ and \\ in the text literally", async () => {
		const { joint } = await openPair();
		await add(joint.id, { label: "Remise 50%" });
		await add(joint.id, { label: "Remise 500" });
		await add(joint.id, { label: "Frais_bancaires" });
		await add(joint.id, { label: "Frais bancaires" });
		await add(joint.id, { label: "Dossier C:\\temp" });
		const accountIds = [joint.id];

		await expect(listTransactions(deps(), { accountIds, q: "50%" }, firstPage)).resolves.toEqual({
			items: [expect.objectContaining({ label: "Remise 50%" })],
			total: 1,
		});
		await expect(
			listTransactions(deps(), { accountIds, q: "s_b" }, firstPage),
		).resolves.toMatchObject({ items: [{ label: "Frais_bancaires" }] });
		await expect(
			listTransactions(deps(), { accountIds, q: ":\\t" }, firstPage),
		).resolves.toMatchObject({ items: [{ label: "Dossier C:\\temp" }] });
	});

	it("bounds the absolute amount, both ways", async () => {
		const { joint, accountIds } = await openPair();
		await add(joint.id, { label: "Dépense", amount: toMinorUnits(-4290) });
		await add(joint.id, { label: "Revenu", amount: toMinorUnits(4500) });
		await add(joint.id, { label: "Petite", amount: toMinorUnits(-1200) });
		await add(joint.id, { label: "Grosse", amount: toMinorUnits(-9000) });
		const range = (min: number | null, max: number | null) => ({
			accountIds,
			amounts: [
				{
					currency: "EUR",
					min: min === null ? null : toMinorUnits(min),
					max: max === null ? null : toMinorUnits(max),
				},
			],
		});

		const between = await listTransactions(deps(), range(4000, 5000), firstPage);
		const atLeast = await listTransactions(deps(), range(4290, null), firstPage);
		const atMost = await listTransactions(deps(), range(null, 4500), firstPage);
		const open = await listTransactions(deps(), range(null, null), firstPage);

		expect(labelsOf(between).toSorted()).toEqual(["Dépense", "Revenu"]);
		expect(labelsOf(atLeast).toSorted()).toEqual(["Dépense", "Grosse", "Revenu"]);
		expect(labelsOf(atMost).toSorted()).toEqual(["Dépense", "Petite", "Revenu"]);
		expect(open.total).toBe(4);
	});

	it("leaves out the currencies the amount bounds do not name", async () => {
		const { joint } = await openPair();
		const dollars = await openChecking({ name: "Dollars", currency: "USD" });
		await add(joint.id, { label: "Euros", amount: toMinorUnits(-4290) });
		await add(dollars.id, { label: "Dollars", amount: toMinorUnits(-4290), currency: "USD" });
		const amounts = [{ currency: "EUR", min: toMinorUnits(4000), max: toMinorUnits(5000) }];

		const page = await listTransactions(
			deps(),
			{ accountIds: [joint.id, dollars.id], amounts },
			firstPage,
		);

		expect(labelsOf(page)).toEqual(["Euros"]);
	});

	it("matches nothing for an empty account list or no currency left in range", async () => {
		const { joint, accountIds } = await openPair();
		await add(joint.id);

		await expect(listTransactions(deps(), { accountIds: [] }, firstPage)).resolves.toEqual({
			items: [],
			total: 0,
		});
		await expect(listTransactions(deps(), { accountIds, amounts: [] }, firstPage)).resolves.toEqual(
			{ items: [], total: 0 },
		);
		await expect(sumTransactions(deps(), { accountIds: [] })).resolves.toEqual([]);
	});

	it("filters on categories as given, on « Sans catégorie », or both", async () => {
		const { joint } = await openPair();
		const groceries = await newCategory("Courses");
		const leisure = await newCategory("Loisirs");
		const other = await newCategory("Santé");
		const categorise = async (label: string, categoryId: string | null) => {
			const id = await add(joint.id, { label });
			await updateTransaction(deps(), id, { categoryId }, { origin: "user" });
		};
		await categorise("Marché", groceries);
		await categorise("Cinéma", leisure);
		await categorise("Pharmacie", other);
		await categorise("Virement", null);
		const accountIds = [joint.id];
		const labels = async (filter: Parameters<typeof listTransactions>[1]) =>
			labelsOf(await listTransactions(deps(), { accountIds, ...filter }, firstPage)).toSorted();

		await expect(labels({ categoryIds: [groceries, leisure] })).resolves.toEqual([
			"Cinéma",
			"Marché",
		]);
		await expect(labels({ uncategorised: true })).resolves.toEqual(["Virement"]);
		await expect(labels({ categoryIds: [groceries], uncategorised: true })).resolves.toEqual([
			"Marché",
			"Virement",
		]);
		await expect(labels({ categoryIds: ["nope"] })).resolves.toEqual([]);
		await expect(labels({ categoryIds: [] })).resolves.toEqual([]);
		await expect(
			listTransactions(deps(), { accountIds, categoryIds: [groceries] }, firstPage),
		).resolves.toMatchObject({ total: 1, items: [{ categoryId: groceries }] });
		await expect(
			sumTransactions(deps(), { accountIds, categoryIds: [groceries], uncategorised: true }),
		).resolves.toEqual([{ currency: "EUR", amount: -8580, income: 0, expense: -8580, count: 2 }]);
	});

	it("filters on merchants, ORed, with count and sum to match", async () => {
		const { joint } = await openPair();
		const carrefour = await newMerchant("Carrefour");
		const lidl = await newMerchant("Lidl");
		const other = await newMerchant("Fnac");
		const link = async (label: string, merchantId: string | null) => {
			const id = await add(joint.id, { label });
			await updateTransaction(deps(), id, { merchantId }, { origin: "user" });
		};
		await link("CB CARREFOUR 1234", carrefour);
		await link("CARREFOUR MARKET", carrefour);
		await link("LIDL", lidl);
		await link("FNAC", other);
		await link("Virement", null);
		const accountIds = [joint.id];
		const labels = async (filter: Parameters<typeof listTransactions>[1]) =>
			labelsOf(await listTransactions(deps(), { accountIds, ...filter }, firstPage)).toSorted();

		await expect(labels({ merchantIds: [carrefour, lidl] })).resolves.toEqual([
			"CARREFOUR MARKET",
			"CB CARREFOUR 1234",
			"LIDL",
		]);
		await expect(labels({ merchantIds: ["nope"] })).resolves.toEqual([]);
		await expect(labels({ merchantIds: [] })).resolves.toEqual([]);
		await expect(
			listTransactions(deps(), { accountIds, merchantIds: [carrefour, lidl] }, firstPage),
		).resolves.toMatchObject({ total: 3 });
		await expect(
			sumTransactions(deps(), { accountIds, merchantIds: [carrefour, lidl] }),
		).resolves.toEqual([{ currency: "EUR", amount: -12870, income: 0, expense: -12870, count: 3 }]);
	});

	it("filters on tags, ORed, listing and counting a row with both tags once", async () => {
		const { joint } = await openPair();
		const holidays = await newTag("Vacances");
		const work = await newTag("Travaux");
		const other = await newTag("Autre");
		const tag = async (label: string, tagIds: string[]) => {
			const id = await add(joint.id, { label });
			await updateTransaction(deps(), id, { tagIds }, { origin: "user" });

			return id;
		};
		const both = await tag("Hôtel", [holidays, work]);
		await tag("Train", [holidays]);
		await tag("Peinture", [work]);
		await tag("Livre", [other]);
		await tag("Virement", []);
		const accountIds = [joint.id];
		const labels = async (filter: Parameters<typeof listTransactions>[1]) =>
			labelsOf(await listTransactions(deps(), { accountIds, ...filter }, firstPage)).toSorted();

		await expect(labels({ tagIds: [holidays, work] })).resolves.toEqual([
			"Hôtel",
			"Peinture",
			"Train",
		]);
		await expect(labels({ tagIds: ["nope"] })).resolves.toEqual([]);
		await expect(labels({ tagIds: [] })).resolves.toEqual([]);
		const page = await listTransactions(
			deps(),
			{ accountIds, tagIds: [holidays, work] },
			firstPage,
		);
		expect(page.total).toBe(3);
		expect(page.items.find((item) => item.id === both)?.tagIds).toEqual(
			[holidays, work].toSorted(),
		);
		await expect(
			sumTransactions(deps(), { accountIds, tagIds: [holidays, work] }),
		).resolves.toEqual([{ currency: "EUR", amount: -12870, income: 0, expense: -12870, count: 3 }]);
	});

	it("lists, counts and filters a split's children, never its parent", async () => {
		const account = await openChecking({ name: "Divisé" });
		const { parent, food, home } = await splitInTwo(account.id);
		const filtered = await listTransactions(
			deps(),
			{ accountIds: [account.id], q: "HYPERMARCHE" },
			firstPage,
		);
		const all = await listTransactions(deps(), { accountIds: [account.id] }, firstPage);

		expect(all.items.map((item) => item.id).toSorted()).toEqual([food, home].toSorted());
		expect(all.items.map((item) => item.parentEntryId)).toEqual([parent, parent]);
		expect(all.total).toBe(2);
		expect(filtered).toEqual({ items: [], total: 0 });
		await expect(findTransaction(deps(), parent)).resolves.toMatchObject({
			excluded: true,
			parentEntryId: null,
		});
	});

	it("is an empty page for an unknown account", async () => {
		await expect(listTransactions(deps(), { accountIds: ["nope"] }, firstPage)).resolves.toEqual({
			items: [],
			total: 0,
		});
	});
});

describe("listTransactionsById", () => {
	it("reads the rows named, as the list shows them and in its order, whatever the filter leaves out", async () => {
		const account = await openChecking({ name: "Divisé" });
		const older = await add(account.id, { date: "2026-09-02", label: "Ancienne" });
		const { parent, food } = await splitInTwo(account.id, { date: "2026-09-12" });

		const rows = await listTransactionsById(deps(), [older, parent, "nope"]);

		expect(rows.map((row) => row.id)).toEqual([parent, older]);
		expect(rows[0]).toMatchObject({
			label: "HYPERMARCHE",
			excluded: true,
			parentEntryId: null,
			accountName: "Divisé",
			accountType: "depository",
			tagIds: [],
			transfer: null,
		});
		await expect(listTransactionsById(deps(), [food])).resolves.toMatchObject([
			{ id: food, parentEntryId: parent },
		]);
		await expect(listTransactionsById(deps(), [])).resolves.toEqual([]);
	});
});

describe("sumTransactions", () => {
	it("sums and counts per currency, excluded and pending transactions included", async () => {
		const { joint } = await openPair();
		const dollars = await openChecking({ name: "Dollars", currency: "USD" });
		const excluded = await add(joint.id, { amount: toMinorUnits(-4290) });
		await updateTransaction(deps(), excluded, { excluded: true }, { origin: "user" });
		await add(joint.id, { amount: toMinorUnits(10000) });
		await add(joint.id, { amount: toMinorUnits(-800), label: "En attente", pending: true });
		await add(dollars.id, { amount: toMinorUnits(-1000), currency: "USD" });

		await expect(sumTransactions(deps(), { accountIds: [joint.id, dollars.id] })).resolves.toEqual([
			{ currency: "EUR", amount: 4910, income: 10000, expense: -5090, count: 3 },
			{ currency: "USD", amount: -1000, income: 0, expense: -1000, count: 1 },
		]);
	});

	it("keeps a one-time row in the list's totals, as Sure's `Transaction::Search#totals`", async () => {
		const joint = await openChecking({ name: "Somme ponctuelle" });
		const oneTime = await add(joint.id, { amount: toMinorUnits(-90_000), label: "Électroménager" });
		await updateTransaction(deps(), oneTime, { oneTime: true }, asUser);

		await expect(sumTransactions(deps(), { accountIds: [joint.id] })).resolves.toEqual([
			{ currency: "EUR", amount: -90_000, income: 0, expense: -90_000, count: 1 },
		]);
	});

	it("keeps the income and the expense sums to the rows the direction filter matches", async () => {
		const { joint } = await openPair();
		await add(joint.id, { amount: toMinorUnits(10000) });
		const excluded = await add(joint.id, { amount: toMinorUnits(-4290) });
		await updateTransaction(deps(), excluded, { excluded: true }, { origin: "user" });
		await add(joint.id, { amount: toMinorUnits(-800), label: "En attente", pending: true });

		await expect(
			sumTransactions(deps(), { accountIds: [joint.id], direction: ["expense"] }),
		).resolves.toEqual([{ currency: "EUR", amount: -5090, income: 0, expense: -5090, count: 2 }]);
	});

	it("sums a split's children, never its parent", async () => {
		const account = await openChecking({ name: "Somme divisée" });
		const { amount } = await splitInTwo(account.id);

		await expect(sumTransactions(deps(), { accountIds: [account.id] })).resolves.toEqual([
			{ currency: "EUR", amount, income: 0, expense: amount, count: 2 },
		]);
		await expect(sumTransactionsByLabel(deps(), { accountIds: [account.id] })).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ label: "Courses", amount: -6_000 }),
				expect.objectContaining({ label: "Maison", amount: amount + 6_000 }),
			]),
		);
	});

	it("sums only the rows the text matches", async () => {
		const { joint } = await openPair();
		await add(joint.id, { label: "Loyer", amount: toMinorUnits(-90000) });
		await add(joint.id, { label: "Pain", amount: toMinorUnits(-120) });

		await expect(sumTransactions(deps(), { accountIds: [joint.id], q: "loyer" })).resolves.toEqual([
			{ currency: "EUR", amount: -90000, income: 0, expense: -90000, count: 1 },
		]);
	});
});

const byLabelAndSign = <Row extends { label: string; outflow: boolean; currency: string }>(
	rows: Row[],
) =>
	rows.toSorted(
		(a, b) =>
			a.label.localeCompare(b.label) ||
			Number(a.outflow) - Number(b.outflow) ||
			a.currency.localeCompare(b.currency),
	);

describe("sumTransactionsByLabel", () => {
	it("counts and sums per exact label, currency, sign and category, with the last date", async () => {
		const joint = await openChecking();
		const dollars = await openChecking({ name: "Dollars", currency: "USD" });
		const groceries = await newCategory("Courses");
		await add(joint.id, { label: "CB LIDL", amount: toMinorUnits(-1000), date: "2026-09-10" });
		await add(joint.id, { label: "CB LIDL", amount: toMinorUnits(-500), date: "2026-09-12" });
		await add(joint.id, { label: "CB LIDL", amount: toMinorUnits(300), date: "2026-09-11" });
		await add(joint.id, { label: "cb lidl", amount: toMinorUnits(-200), date: "2026-09-05" });
		const filed = await add(joint.id, { label: "CB LIDL", amount: toMinorUnits(-100) });
		await updateTransaction(deps(), filed, { categoryId: groceries }, { origin: "user" });
		await add(dollars.id, { label: "CB LIDL", amount: toMinorUnits(-700), currency: "USD" });

		const rows = await sumTransactionsByLabel(deps(), { accountIds: [joint.id, dollars.id] });

		expect(byLabelAndSign(rows)).toEqual(
			byLabelAndSign([
				{
					label: "CB LIDL",
					currency: "EUR",
					outflow: true,
					categoryId: null,
					count: 2,
					amount: -1500,
					lastDate: "2026-09-12",
				},
				{
					label: "CB LIDL",
					currency: "EUR",
					outflow: true,
					categoryId: groceries,
					count: 1,
					amount: -100,
					lastDate: "2026-09-10",
				},
				{
					label: "CB LIDL",
					currency: "EUR",
					outflow: false,
					categoryId: null,
					count: 1,
					amount: 300,
					lastDate: "2026-09-11",
				},
				{
					label: "CB LIDL",
					currency: "USD",
					outflow: true,
					categoryId: null,
					count: 1,
					amount: -700,
					lastDate: "2026-09-10",
				},
				{
					label: "cb lidl",
					currency: "EUR",
					outflow: true,
					categoryId: null,
					count: 1,
					amount: -200,
					lastDate: "2026-09-05",
				},
			]),
		);
	});

	it("groups only the rows the filter keeps, and none for a filter that matches nothing", async () => {
		const joint = await openChecking();
		await add(joint.id, { label: "Loyer", amount: toMinorUnits(-90000) });
		await add(joint.id, { label: "Pain", amount: toMinorUnits(-120) });

		await expect(
			sumTransactionsByLabel(deps(), { accountIds: [joint.id], q: "loyer" }),
		).resolves.toMatchObject([{ label: "Loyer", count: 1 }]);
		await expect(sumTransactionsByLabel(deps(), { accountIds: [] })).resolves.toEqual([]);
	});
});

const byCategoryAndAmount = (rows: { categoryId: string | null; amount: number }[]) =>
	rows.toSorted(
		(a, b) => String(a.categoryId).localeCompare(String(b.categoryId)) || a.amount - b.amount,
	);

describe("cashFlowByCategory", () => {
	it("sums per category and sign exactly the rows `countsInCashFlow` counts", async () => {
		const { livret, card } = await openHousehold();
		const mortgage = await openLoan();
		const pea = await openPea();
		// Opened in August, so a row can sit on the last day before the month.
		const joint = await openChecking({ name: "Compte courant", openingDate: "2026-08-01" });
		const accountIds = [joint.id, livret.id, card.id, mortgage.id, pea.id];
		const groceries = await newCategory("Courses");
		const inCategory = async (amount: number, date = "2026-09-10") => {
			const id = await add(joint.id, { amount: toMinorUnits(amount), date, label: "Courses" });
			await updateTransaction(deps(), id, { categoryId: groceries }, asUser);

			return id;
		};
		// Amounts of their own: step 6 would link them to another test's rows.
		await inCategory(-transferAmount());
		await inCategory(transferAmount());
		await inCategory(-transferAmount(), "2026-09-01");
		await inCategory(-transferAmount(), "2026-09-30");
		await inCategory(-transferAmount(), "2026-10-01");
		await inCategory(-transferAmount(), "2026-08-31");
		await add(joint.id, { amount: toMinorUnits(transferAmount()), label: "income" });
		await add(joint.id, { amount: toMinorUnits(-transferAmount()), label: "expense" });
		await add(joint.id, { amount: toMinorUnits(0), label: "zero" });
		const excluded = await inCategory(-transferAmount());
		await updateTransaction(deps(), excluded, { excluded: true }, asUser);
		const oneTime = await inCategory(-transferAmount());
		await updateTransaction(deps(), oneTime, { oneTime: true }, asUser);
		const pendingRow = await add(joint.id, {
			amount: toMinorUnits(-transferAmount()),
			label: "pending",
			pending: true,
		});
		await updateTransaction(deps(), pendingRow, { categoryId: groceries }, asUser);
		await add(joint.id, {
			amount: toMinorUnits(transferAmount()),
			label: "pending",
			pending: true,
		});
		const categorisedSide = await inCategory(-transferAmount());
		const counterpart = await addStandard(livret.id, {
			amount: toMinorUnits(transferAmount()),
			label: "side in",
		});
		await insertTransfer(categorisedSide, counterpart, "internal_move");
		await pairOf("internal_move", joint.id, livret.id);
		await pairOf("credit_card_payment", joint.id, card.id);
		await loanPaymentOf(joint.id, mortgage.id);
		await contributionOf(joint.id, pea.id);
		// Sure's `INTERNAL_MOVEMENT_LABELS` leave cash flow; any other label counts.
		const labelled = async (amount: number, investmentActivityLabel: ActivityLabel) => {
			const id = await add(pea.id, {
				amount: toMinorUnits(amount),
				label: investmentActivityLabel,
			});
			await updateTransaction(deps(), id, { investmentActivityLabel }, asUser);
		};
		await labelled(transferAmount(), "Sweep In");
		await labelled(-transferAmount(), "Sweep Out");
		await labelled(-transferAmount(), "Transfer");
		await labelled(transferAmount(), "Exchange");
		await labelled(transferAmount(), "Dividend");
		// A split: the list leaves its parent out, so it is read apart, and
		// `countsInCashFlow` must leave it out on its own.
		const split = await splitInTwo(joint.id, { date: "2026-09-12" });
		// A line's category is read-only on its own (AD-20); a bulk edit sets it, as Sure's.
		await bulkUpdateTransactions(deps(), { ids: [split.food] }, { categoryId: groceries }, asUser);
		const parent = await findTransaction(deps(), split.parent);

		const all = await listTransactions(deps(), { accountIds }, firstPage);
		const expected = new Map<string, { categoryId: string | null; amount: number }>();
		for (const item of [...all.items, ...(parent === null ? [] : [parent])]) {
			if (item.date >= "2026-09-01" && item.date <= "2026-09-30" && countsInCashFlow(item)) {
				const key = `${item.categoryId}:${item.amount > 0}`;
				const current = expected.get(key);
				expected.set(key, {
					categoryId: item.categoryId,
					amount: (current?.amount ?? 0) + item.amount,
				});
			}
		}
		const rows = await cashFlowByCategory(deps(), {
			from: "2026-09-01",
			to: "2026-09-30",
			accountIds,
		});

		expect(byCategoryAndAmount(rows)).toEqual(byCategoryAndAmount([...expected.values()]));
		// Courses: both signs of three counted expenses and one refund,
		// uncategorised: the income and the PEA's dividend, then the expense,
		// the zero and two outflows, and the contribution's outflow in
		// « Contributions aux investissements ». The four internal movements
		// count nowhere.
		expect(rows).toHaveLength(5);
		await expect(
			cashFlowByCategory(deps(), { from: "2026-09-01", to: "2026-09-30", accountIds: [] }),
		).resolves.toEqual([]);
	});
});

describe("cashFlowByCategory and transfers", () => {
	it("counts a contribution's outflow as an expense in its category and its PEA side nowhere", async () => {
		const joint = await openChecking({ name: "Courant versement", openingDate: "2026-08-01" });
		const pea = await openPea({ name: "PEA versement", openingDate: "2026-08-01" });
		const { outflow } = await contributionOf(joint.id, pea.id);
		const contributed = await findTransaction(deps(), outflow);

		expect(contributed?.categoryId).toEqual(expect.any(String));
		await expect(
			cashFlowByCategory(deps(), { ...monthRange("2026-09"), accountIds: [joint.id, pea.id] }),
		).resolves.toEqual([{ categoryId: contributed?.categoryId, amount: contributed?.amount }]);
	});
});

describe("cashFlowByMonth", () => {
	it("gives each month exactly the rows `cashFlowByCategory` gives it, up to `to`", async () => {
		const { livret } = await openHousehold();
		const mortgage = await openLoan();
		const joint = await openChecking({ name: "Compte courant", openingDate: "2026-06-01" });
		const accountIds = [joint.id, livret.id, mortgage.id];
		const groceries = await newCategory("Courses par mois");
		const inCategory = async (amount: number, date: string) => {
			const id = await add(joint.id, { amount: toMinorUnits(amount), date, label: "Courses" });
			await updateTransaction(deps(), id, { categoryId: groceries }, asUser);

			return id;
		};
		await inCategory(-transferAmount(), "2026-07-03");
		await inCategory(transferAmount(), "2026-07-31");
		await inCategory(-transferAmount(), "2026-08-01");
		await add(joint.id, { amount: toMinorUnits(transferAmount()), date: "2026-08-15" });
		await add(joint.id, { amount: toMinorUnits(-transferAmount()), date: "2026-08-16" });
		const excluded = await inCategory(-transferAmount(), "2026-08-20");
		await updateTransaction(deps(), excluded, { excluded: true }, asUser);
		const oneTime = await inCategory(-transferAmount(), "2026-08-21");
		await updateTransaction(deps(), oneTime, { oneTime: true }, asUser);
		await add(joint.id, {
			amount: toMinorUnits(-transferAmount()),
			date: "2026-09-02",
			pending: true,
		});
		await pairOf("internal_move", joint.id, livret.id);
		await loanPaymentOf(joint.id, mortgage.id);
		// After `to`: left out.
		await inCategory(-transferAmount(), "2026-10-01");

		const rows = await cashFlowByMonth(deps(), { to: "2026-09-30", accountIds });

		const months = ["2026-06", "2026-07", "2026-08", "2026-09"];
		const expected = await Promise.all(
			months.map((month) => cashFlowByCategory(deps(), { ...monthRange(month), accountIds })),
		);

		expect(
			months.map((month) =>
				byCategoryAndAmount(
					rows
						.filter((row) => row.month === month)
						.map(({ categoryId, amount }) => ({ categoryId, amount })),
				),
			),
		).toEqual(expected.map(byCategoryAndAmount));
		expect([...new Set(rows.map((row) => row.month))].toSorted()).toEqual([
			"2026-07",
			"2026-08",
			"2026-09",
		]);
		await expect(cashFlowByMonth(deps(), { to: "2026-09-30", accountIds: [] })).resolves.toEqual(
			[],
		);
	});

	it("reads every month without `to`, future ones included", async () => {
		const joint = await openChecking({ name: "Compte sans borne", openingDate: "2026-06-01" });
		const groceries = await newCategory("Courses sans borne");
		const later = await add(joint.id, {
			amount: toMinorUnits(-transferAmount()),
			date: "2026-12-01",
			label: "Courses",
		});
		await updateTransaction(deps(), later, { categoryId: groceries }, asUser);

		const rows = await cashFlowByMonth(deps(), { accountIds: [joint.id] });

		expect(rows.map((row) => row.month)).toContain("2026-12");
	});
});

const trade = async (accountId: string, input: Parameters<typeof recordTrade>[2]) =>
	recordTrade(deps(), accountId, input, asUser);

describe("trades in the cash flow", () => {
	it("count nowhere, a dividend and interest no more than a buy or a sale, where income counted 12,34 € and 3,50 €", async () => {
		const pea = await openPea({ name: "PEA revenus", openingDate: "2026-06-01" });
		const elsewhere = await openPea({ name: "PEA ailleurs", openingDate: "2026-06-01" });
		const securityId = crypto.randomUUID();
		await temp.db.insert(securities).values({
			id: securityId,
			name: "Fonds",
			currency: "EUR",
			createdAt: 0,
			updatedAt: 0,
		});
		const order = {
			security: { source: "known", id: securityId },
			quantity: qty("10"),
			price: tradePrice("10"),
			fee: toMinorUnits(0),
		} as const;
		await trade(pea.id, { ...order, side: "buy", date: "2026-07-01" });
		await trade(elsewhere.id, { ...order, side: "buy", date: "2026-07-01" });
		await trade(pea.id, { ...order, side: "sell", date: "2026-08-20" });
		const income = (date: string, amount: number) => ({
			side: "dividend" as const,
			security: { source: "known" as const, id: securityId },
			date,
			amount: toMinorUnits(amount),
		});
		await trade(pea.id, income("2026-08-14", 1234));
		await trade(pea.id, {
			side: "interest",
			security: null,
			date: "2026-09-02",
			amount: toMinorUnits(300),
		});
		await trade(pea.id, {
			side: "interest",
			security: null,
			date: "2026-09-03",
			amount: toMinorUnits(50),
		});
		await trade(elsewhere.id, income("2026-08-14", 999));

		await expect(
			cashFlowByCategory(deps(), { ...monthRange("2026-08"), accountIds: [pea.id] }),
		).resolves.toEqual([]);
		await expect(
			cashFlowByCategory(deps(), { ...monthRange("2026-07"), accountIds: [pea.id] }),
		).resolves.toEqual([]);
		await expect(
			cashFlowByMonth(deps(), { to: "2026-09-30", accountIds: [pea.id] }),
		).resolves.toEqual([]);
	});
});

describe("sumTransactions and tax-advantaged accounts", () => {
	it("leaves a PEA's lines out of income and expenses, where they counted, and keeps them in the count and the signed sum", async () => {
		const joint = await openChecking({ name: "Courant totaux", openingDate: "2026-06-01" });
		const pea = await openPea({ name: "PEA totaux", openingDate: "2026-06-01" });
		const spent = transferAmount();
		const fee = transferAmount();
		const earned = transferAmount();
		await add(joint.id, { amount: toMinorUnits(-spent), label: "Courses" });
		await add(pea.id, { amount: toMinorUnits(-fee), label: "Frais de garde" });
		await add(pea.id, { amount: toMinorUnits(earned), label: "Remboursement" });

		await expect(sumTransactions(deps(), { accountIds: [joint.id, pea.id] })).resolves.toEqual([
			{ currency: "EUR", amount: earned - fee - spent, income: 0, expense: -spent, count: 3 },
		]);
	});
});

/** A crypto exchange held under `taxTreatment`. */
const openCrypto = (name: string, taxTreatment: "taxable" | "tax_deferred" | "tax_exempt") =>
	openPea({ name, type: "crypto", subtype: "exchange", details: { taxTreatment } });

describe("sumTransactions and Sure's tax treatment", () => {
	it("leaves a crypto account held tax-exempt or tax-deferred out of income and expenses, and counts a taxable one", async () => {
		const exempt = await openCrypto("Crypto exonérée", "tax_exempt");
		const deferred = await openCrypto("Crypto différée", "tax_deferred");
		const taxable = await openCrypto("Crypto imposable", "taxable");
		const income = transferAmount();
		await add(exempt.id, { amount: toMinorUnits(income), label: "Revenu" });
		await add(deferred.id, { amount: toMinorUnits(income), label: "Revenu" });
		await add(taxable.id, { amount: toMinorUnits(income), label: "Revenu" });

		await expect(
			sumTransactions(deps(), { accountIds: [exempt.id, deferred.id, taxable.id] }),
		).resolves.toEqual([{ currency: "EUR", amount: 3 * income, income, expense: 0, count: 3 }]);
	});

	it("leaves a pillar 3a's and a riester's lines out of income and expenses, and counts a gold account's and a blank investment's", async () => {
		const pillar = await openPea({ name: "Pilier 3a totaux", subtype: "pillar_3a" });
		const riester = await openPea({ name: "Riester totaux", subtype: "riester" });
		const gold = await openPea({ name: "Or totaux", subtype: "gold" });
		const blank = await openPea({ name: "Placement totaux", subtype: null });
		const deferred = transferAmount();
		const taxable = transferAmount();
		await add(pillar.id, { amount: toMinorUnits(-deferred), label: "Frais" });
		await add(riester.id, { amount: toMinorUnits(-deferred), label: "Frais" });
		await add(gold.id, { amount: toMinorUnits(-taxable), label: "Garde" });
		await add(blank.id, { amount: toMinorUnits(-taxable), label: "Garde" });

		await expect(
			sumTransactions(deps(), { accountIds: [pillar.id, riester.id, gold.id, blank.id] }),
		).resolves.toEqual([
			{
				currency: "EUR",
				amount: -2 * (deferred + taxable),
				income: 0,
				expense: -2 * taxable,
				count: 4,
			},
		]);
	});
});

describe("oldestEntryDate", () => {
	it("names the earliest entry of any kind, and nothing in an empty ledger", async () => {
		const empty = await createTempDatabase();

		try {
			await expect(oldestEntryDate({ db: empty.db, timeZone: "Europe/Paris" })).resolves.toBe(null);
		} finally {
			await empty.dispose();
		}

		// An opening anchor is an entry: the account's opening date counts.
		await openChecking({ name: "Ancien compte", openingDate: "2003-04-05" });

		await expect(oldestEntryDate(deps())).resolves.toBe("2003-04-05");
	});
});

// As Sure's `Entry.visible`: a deactivated account's rows are hidden from the
// list, its count and sums, and the label groups, even when the filter names
// the account; only the account's own page asks for them.

describe("transactions of a deactivated account", () => {
	it("are hidden everywhere a filter reads, even when the account is named", async () => {
		const { joint, card, accountIds } = await openPair();
		const label = `Doublon ${crypto.randomUUID()}`;
		await add(joint.id, { label, amount: toMinorUnits(-549) });
		await add(card.id, { label, amount: toMinorUnits(-549) });
		await updateAccount(bankDeps(), card.id, { active: false });

		const page = await listTransactions(deps(), { accountIds, q: label }, firstPage);
		const named = await listTransactions(deps(), { accountIds: [card.id] }, firstPage);
		const sums = await sumTransactions(deps(), { accountIds, q: label });
		const groups = await sumTransactionsByLabel(deps(), { accountIds, q: label });

		expect(page.items.map((item) => item.accountId)).toEqual([joint.id]);
		expect(page.total).toBe(1);
		expect(named).toEqual({ items: [], total: 0 });
		expect(sums).toEqual([expect.objectContaining({ count: 1 })]);
		expect(groups).toEqual([expect.objectContaining({ count: 1, amount: -549 })]);
	});

	it("are listed on the account's own page", async () => {
		const { card } = await openPair();
		await add(card.id, { label: "Copie" });
		await updateAccount(bankDeps(), card.id, { active: false });

		const page = await listTransactions(
			deps(),
			{ accountIds: [card.id], includeInactiveAccounts: true },
			firstPage,
		);

		expect(labelsOf(page)).toEqual(["Copie"]);
	});
});

async function addLabelled(accountId: string, amount: number, label: ActivityLabel) {
	const id = await addStandard(accountId, { amount: toMinorUnits(amount) });
	await updateTransaction(deps(), id, { investmentActivityLabel: label }, asUser);
	return id;
}

async function linked(from: string, to: string, amount: number) {
	const outflow = await addStandard(from, { amount: toMinorUnits(-amount) });
	const inflow = await addStandard(to, { amount: toMinorUnits(amount) });
	await insertTransfer(outflow, inflow, "internal_move");
	return { outflow, inflow };
}

describe("investmentContributions", () => {
	it("counts money in and out of the scope, as Sure's flow classifier, never a trade, an internal move or an unlabelled line", async () => {
		const checking = await openChecking();
		const pea = await openPea();
		const cto = await openPea({ name: "CTO", subtype: "brokerage" });
		const scope = [pea.id, cto.id];
		const contribution = await contributionOf(checking.id, pea.id);
		const deposited = (await findTransaction(deps(), contribution.inflow))?.amount ?? 0;
		await addLabelled(pea.id, 5_000, "Contribution");
		await addLabelled(pea.id, -2_000, "Withdrawal");
		await addLabelled(pea.id, 300, "Dividend");
		await addStandard(pea.id, { amount: toMinorUnits(-700) });
		await linked(pea.id, cto.id, 3_000);
		const moved = await linked(pea.id, cto.id, 4_000);
		await updateTransaction(
			deps(),
			moved.inflow,
			{ investmentActivityLabel: "Contribution" },
			asUser,
		);
		await linked(pea.id, checking.id, 1_000);
		const bought = await linked(checking.id, cto.id, 800);
		await updateTransaction(deps(), bought.inflow, { investmentActivityLabel: "Buy" }, asUser);
		const securityId = crypto.randomUUID();
		await temp.db
			.insert(securities)
			.values({ id: securityId, name: "Fonds", currency: "EUR", createdAt: 0, updatedAt: 0 });
		await recordTrade(
			deps(),
			pea.id,
			{
				side: "buy",
				security: { source: "known", id: securityId },
				date: "2026-09-15",
				quantity: qty("1"),
				price: tradePrice("100"),
				fee: toMinorUnits(0),
			},
			asUser,
		);
		const excluded = await addLabelled(pea.id, 1_200, "Contribution");
		await updateTransaction(deps(), excluded, { excluded: true }, asUser);
		await addStandard(pea.id, { amount: toMinorUnits(1_100), pending: true }).then((id) =>
			updateTransaction(deps(), id, { investmentActivityLabel: "Contribution" }, asUser),
		);
		const fee = await addLabelled(pea.id, -900, "Withdrawal");
		const [transfer] = await temp.db
			.select({ id: transfers.id })
			.from(transfers)
			.where(eq(transfers.inflowTransactionId, contribution.inflow));
		await temp.db
			.insert(transferFees)
			.values({ transactionId: fee, transferId: transfer?.id ?? "" });
		await addStandard(pea.id, { date: "2026-08-31", amount: toMinorUnits(9_000) }).then((id) =>
			updateTransaction(deps(), id, { investmentActivityLabel: "Contribution" }, asUser),
		);

		await expect(
			investmentContributions(deps(), {
				accountIds: scope,
				scopeAccountIds: scope,
				from: "2026-09-01",
				to: "2026-09-30",
			}),
		).resolves.toEqual({
			contributions: BigInt(deposited) + 5_000n,
			withdrawals: 2_000n + 1_000n,
		});
	});

	it("reads a move to an account outside the sum but inside the scope as internal", async () => {
		const pea = await openPea();
		const foreign = await openPea({ name: "Compte USD", currency: "USD" });
		const outflow = await addStandard(pea.id, { amount: toMinorUnits(-2_500) });
		const inflow = await addStandard(foreign.id, { amount: toMinorUnits(2_500), currency: "USD" });
		await insertTransfer(outflow, inflow, "internal_move");
		const range = { from: "2026-09-01", to: "2026-09-30" } as const;

		await expect(
			investmentContributions(deps(), {
				accountIds: [pea.id],
				scopeAccountIds: [pea.id, foreign.id],
				...range,
			}),
		).resolves.toEqual({ contributions: 0n, withdrawals: 0n });
		await expect(
			investmentContributions(deps(), {
				accountIds: [pea.id],
				scopeAccountIds: [pea.id],
				...range,
			}),
		).resolves.toEqual({ contributions: 0n, withdrawals: 2_500n });
		await expect(
			investmentContributions(deps(), { accountIds: [], scopeAccountIds: [], ...range }),
		).resolves.toEqual({ contributions: 0n, withdrawals: 0n });
	});

	it("reads a proposed transfer's sides as standard lines until it is confirmed, as Sure", async () => {
		const checking = await openChecking();
		const pea = await openPea();
		const scope = [pea.id];
		const range = {
			accountIds: scope,
			scopeAccountIds: scope,
			from: "2026-09-01",
			to: "2026-09-30",
		};
		const outflow = await addStandard(checking.id, { amount: toMinorUnits(-1_500) });
		const inflow = await addStandard(pea.id, { amount: toMinorUnits(1_500) });
		await insertTransfer(outflow, inflow, "investment_contribution", temp.db, "pending");
		const labelledOut = await addStandard(pea.id, { amount: toMinorUnits(-400) });
		const labelledIn = await addStandard(checking.id, { amount: toMinorUnits(400) });
		await updateTransaction(deps(), labelledOut, { investmentActivityLabel: "Withdrawal" }, asUser);
		await insertTransfer(labelledOut, labelledIn, "internal_move", temp.db, "pending");

		await expect(investmentContributions(deps(), range)).resolves.toEqual({
			contributions: 0n,
			withdrawals: 400n,
		});

		await temp.db
			.update(transfers)
			.set({ status: "confirmed" })
			.where(inArray(transfers.outflowTransactionId, [outflow, labelledOut]));

		await expect(investmentContributions(deps(), range)).resolves.toEqual({
			contributions: 1_500n,
			withdrawals: 400n,
		});
	});
});

describe("investmentFunding", () => {
	it("takes the absolute signed sum per label, over inclusive dates", async () => {
		const account = await openPea();
		const labeled = async (
			amount: number,
			label: ActivityLabel,
			date = "2026-09-15",
			pending = false,
		) => {
			const id = await addStandard(account.id, { date, amount: toMinorUnits(amount), pending });
			await updateTransaction(deps(), id, { investmentActivityLabel: label }, asUser);
			return id;
		};
		await labeled(5000, "Contribution", "2026-09-01");
		await labeled(-1000, "Contribution", "2026-09-30");
		await labeled(-2000, "Withdrawal");
		await labeled(500, "Withdrawal");
		await labeled(40000, "Contribution", "2026-10-01");
		await labeled(1100, "Contribution", "2026-09-15", true);
		const excluded = await labeled(1200, "Contribution");
		const once = await labeled(1300, "Contribution");
		await updateTransaction(deps(), excluded, { excluded: true }, asUser);
		await updateTransaction(deps(), once, { oneTime: true }, asUser);
		expect(
			await investmentFunding(deps(), {
				accountIds: [account.id],
				from: "2026-09-01",
				to: "2026-09-30",
			}),
		).toEqual({ contributions: 4000n, withdrawals: 1500n });
		expect(
			await investmentFunding(deps(), { accountIds: [], from: "2026-09-01", to: "2026-09-30" }),
		).toEqual({ contributions: 0n, withdrawals: 0n });
	});
	it("keeps investment contributions but no other transfer kind or split parent", async () => {
		const checking = await openChecking();
		const pea = await openPea();
		const contribution = await contributionOf(checking.id, pea.id);
		await updateTransaction(
			deps(),
			contribution.inflow,
			{ investmentActivityLabel: "Contribution" },
			asUser,
		);
		const plainOut = await addStandard(checking.id, { amount: toMinorUnits(-1234) });
		const plainIn = await addStandard(pea.id, { amount: toMinorUnits(1234) });
		await insertTransfer(plainOut, plainIn, "internal_move");
		await updateTransaction(deps(), plainIn, { investmentActivityLabel: "Contribution" }, asUser);
		const split = await splitInTwo(pea.id);
		await temp.db
			.update(transactions)
			.set({ investmentActivityLabel: "Contribution" })
			.where(eq(transactions.entryId, split.parent));
		const funding = await investmentFunding(deps(), {
			accountIds: [checking.id, pea.id],
			from: "2026-09-01",
			to: "2026-09-30",
		});
		expect(funding.contributions).toBe(
			BigInt((await findTransaction(deps(), contribution.inflow))?.amount ?? 0),
		);
	});
});
