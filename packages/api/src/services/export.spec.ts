import { sql } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import Papa from "papaparse";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { Database } from "@archant/data/client";
import { toMinorUnits } from "@archant/data/money";

import { createLogger } from "../lib/logger.ts";
import {
	buildApp,
	creditAgricole,
	mortgage,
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
import { surePreflight } from "../testing/sure-preflight.ts";
import { DEFAULT_CATEGORIES } from "./default-categories.ts";
import { EXPORT_IDLE_MS, archiveName, exportArchive } from "./export.ts";
import { refreshReserveTargets } from "./goal-reserve-targets.ts";
import { linkBankAccount } from "./ledger/bank-link.ts";
import { seedDefaults } from "./seed.ts";

useSignedInApp();

// The clock is 2026-09-21 10:00 UTC, noon in Europe/Paris.

const ENTRIES = [
	"version.txt",
	"accounts.csv",
	"transactions.csv",
	"trades.csv",
	"categories.csv",
	"merchants.csv",
	"rules.csv",
	"attachments.json",
	"all.ndjson",
	"goals.ndjson",
	"prices.ndjson",
];

/** Sure's `Family::DataImporter#import!` order, which `all.ndjson` follows. */
const TYPE_ORDER = [
	"Account",
	"Balance",
	"Category",
	"Tag",
	"Merchant",
	"RecurringTransaction",
	"RecurrenceRule",
	"Transaction",
	"RecurringOccurrence",
	"RecurringAllocation",
	"RecurringPriceChange",
	"RecurringMatchRejection",
	"Transfer",
	"RejectedTransfer",
	"Trade",
	"Holding",
	"Valuation",
	"Budget",
	"BudgetCategory",
	"Rule",
];

const line = z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) });

type Line = z.infer<typeof line>;

function database(): Database {
	if (own === undefined) {
		throw new Error("The test has no database of its own.");
	}

	return own.db;
}

/** The archive of the test's own database, unzipped, with the log it wrote. */
async function exported(db = database()) {
	const log: string[] = [];
	const logger = createLogger("info", { write: (text: string) => log.push(text) });
	const archive = exportArchive({ db, timeZone: "Europe/Paris", logger });
	const files = unzipSync(new Uint8Array(await new Response(archive.body).arrayBuffer()));
	const text = Object.fromEntries(
		Object.entries(files).map(([name, bytes]) => [name, strFromU8(bytes)]),
	);
	const ndjson = text["all.ndjson"] ?? "";
	const lines = ndjson
		.split("\n")
		.filter((row) => row !== "")
		.map((row): Line => line.parse(JSON.parse(row)));

	return {
		fileName: archive.fileName,
		names: Object.keys(files),
		text,
		ndjson,
		lines,
		of: (type: string) => lines.filter((row) => row.type === type).map((row) => row.data),
		csv: (name: string) =>
			Papa.parse<string[]>((text[name] ?? "").trimEnd(), { skipEmptyLines: false }).data,
		log: log.map((entry) => z.record(z.string(), z.unknown()).parse(JSON.parse(entry))),
	};
}

async function account(json: Record<string, unknown>) {
	const body = await sendOwn("POST", "/api/accounts", {
		currency: "EUR",
		openingDate: "2026-04-01",
		openingBalance: "0",
		subtype: null,
		...json,
	});

	return z.object({ data: z.object({ id: z.string() }) }).parse(body).data.id;
}

async function created(path: string, json: Record<string, unknown>) {
	const body = await sendOwn("POST", path, json);

	return z.object({ data: z.object({ id: z.string() }) }).parse(body).data.id;
}

/** The security a trade of `accountId` is in. */
async function securityOf(accountId: string, tradeId: string) {
	const body = await sendOwn("GET", `/api/accounts/${accountId}/trades`);
	const { data } = z
		.object({
			data: z.object({
				items: z.array(z.object({ id: z.string(), security: z.object({ id: z.string() }) })),
			}),
		})
		.parse(body);

	return data.items.find((item) => item.id === tradeId)?.security.id ?? "";
}

async function transferOf(outflow: string) {
	const rows = await database().all<{ id: string }>(
		sql`select id from transfers where outflow_transaction_id = ${outflow}`,
	);

	return rows[0]?.id;
}

/** Two sides of one movement, linked as the matcher or the user links them. */
async function moved(from: string, to: string, date: string, amount: string) {
	const outflow = await postOwn(from, { date, label: "Virement", amount: `-${amount}` });
	const inflow = await postOwn(to, { date, label: "Virement reçu", amount });

	if ((await transferOf(outflow)) === undefined) {
		await sendOwn("POST", "/api/transfers", { transactionId: outflow, counterpartId: inflow });
	}

	return { outflow, inflow, transfer: (await transferOf(outflow)) ?? "" };
}

/**
 * A household with one account of each kind, a loan's details, categories,
 * tags, a merchant, transfers of each kind, one refused, a snapshot,
 * recurring patterns, budgets and rules.
 */
async function household() {
	await ownDatabase();
	await seedDefaults({ db: database() });
	const checking = await openOwn({
		name: "Compte joint",
		openingBalance: "2 000,00",
		openingDate: "2026-04-01",
	});
	const ids = {
		checking: checking.id,
		savings: await account({
			name: "Livret A",
			type: "depository",
			subtype: "savings",
			openingBalance: "500",
		}),
		card: await account({ name: "Carte", type: "credit_card", openingBalance: "100" }),
		autoLoan: await account({
			name: "Crédit auto",
			type: "loan",
			subtype: "auto",
			openingBalance: "12 000",
			details: {
				originalAmount: "15 000",
				downPayment: "1 500,50",
				startDate: "2025-01-15",
				termMonths: "60",
				rateType: "variable",
				interestRate: "3,45",
				insuranceRate: "0,2917",
				insuranceRateType: "decreasing_life",
				rateChanges: [
					{ effectiveDate: "2026-01-15", rate: "3" },
					{ effectiveDate: "2025-07-15", rate: "3,125" },
				],
			},
		}),
		mortgage: await account({
			name: "Prêt immobilier",
			type: "loan",
			subtype: "mortgage",
			openingBalance: "180 000",
		}),
		pea: await account({
			name: "PEA",
			type: "investment",
			subtype: "pea",
			openingBalance: "1 000",
		}),
		other: await account({
			name: "Crypto",
			type: "investment",
			subtype: "other",
			openingBalance: "50",
		}),
		home: await account({
			name: "Maison",
			type: "property",
			subtype: "apartment",
			openingBalance: "250 000",
		}),
		car: await account({ name: "Voiture", type: "vehicle", openingBalance: "9 000" }),
	};
	await sendOwn("PATCH", `/api/accounts/${ids.car}`, { active: false });
	await sendOwn("PATCH", `/api/accounts/${ids.home}`, { excludedFromReports: true });
	// A loan migrated from Story 7.1 keeps its end date until its details are saved.
	await database().run(
		sql`update accounts set details = json_set(details, '$.endDate', '2030-01-01') where id = ${ids.autoLoan}`,
	);

	const food = await ownCategory("Alimentation");
	const bakery = await ownCategory("Boulangerie", { parentId: food });
	const trip = await created("/api/tags", { name: "Voyage, été" });
	const odd = await created("/api/tags", { name: "A\\B|C" });
	const baker = await created("/api/merchants", {
		name: "Boulanger du coin",
		color: "#c44fe9",
		websiteUrl: "boulanger.test",
	});

	const bread = await postOwn(ids.checking, {
		date: "2026-09-10",
		label: "CB BOULANGERIE",
		amount: "-42,90",
	});
	await sendOwn("PATCH", `/api/transactions/${bread}`, {
		categoryId: bakery,
		merchantId: baker,
		tagIds: [trip, odd],
		notes: "Pain, croissants",
	});
	const salary = await postOwn(ids.checking, {
		date: "2026-08-28",
		label: "SALAIRE",
		amount: "2 500,00",
	});

	const toSavings = await moved(ids.checking, ids.savings, "2026-09-02", "100,00");
	const toCard = await moved(ids.checking, ids.card, "2026-09-03", "80,00");
	await sendOwn("POST", `/api/transfers/${toCard.transfer}/confirm`);
	const toLoan = await moved(ids.checking, ids.autoLoan, "2026-09-04", "300,00");
	const toPea = await moved(ids.checking, ids.pea, "2026-09-05", "200,00");
	const refused = await moved(ids.checking, ids.savings, "2026-09-06", "33,00");
	await sendOwn("POST", `/api/transfers/${refused.transfer}/reject`);

	await sendOwn("POST", `/api/accounts/${ids.checking}/snapshots`, {
		date: "2026-09-15",
		balance: "1 700,00",
	});

	const lvmh = await insertSecurity(database(), {}, { held: false });
	const trade = (json: Record<string, unknown>) =>
		created(`/api/accounts/${ids.other}/trades`, {
			side: "buy",
			date: "2026-09-10",
			fee: "0",
			...json,
		});
	const trades = {
		bought: await trade({
			security: { source: "known", id: lvmh },
			quantity: "1",
			price: "612,40",
			fee: "2,50",
		}),
		sold: await trade({
			side: "sell",
			security: { source: "known", id: lvmh },
			date: "2026-09-12",
			quantity: "0,5",
			price: "650",
		}),
		fund: await trade({
			security: { source: "manual", isin: "FR0010315770", name: "Fonds euros" },
			date: "2026-09-11",
			quantity: "100",
			price: "1",
		}),
		// Neither a ticker nor an ISIN: its name stands for its ticker.
		unnamed: await trade({
			security: { source: "manual", name: "Parts sociales" },
			date: "2026-09-13",
			quantity: "1",
			price: "10",
		}),
	};
	// Sold out at its price: its holdings go on at zero, no cost basis.
	const soldOut = await created(`/api/accounts/${ids.other}/trades`, {
		side: "sell",
		security: { source: "known", id: await securityOf(ids.other, trades.unnamed) },
		date: "2026-09-16",
		quantity: "1",
		price: "10",
		fee: "0",
	});

	const subscription = await postOwn(ids.checking, {
		date: "2026-09-08",
		label: "NETFLIX",
		amount: "-13,49",
	});
	const rent = await postOwn(ids.checking, {
		date: "2026-09-01",
		label: "LOYER",
		amount: "-900,00",
	});
	const netflix = await created("/api/recurring", { entryId: subscription });
	const paused = await created("/api/recurring", { entryId: rent });
	await sendOwn("PATCH", `/api/recurring/${paused}`, { status: "inactive" });
	// « Détecter »: each September line pays its occurrence.
	await sendOwn("POST", "/api/recurring/detect");
	await database().run(
		sql`insert into recurring_price_changes (id, recurring_transaction_id, effective_on, previous_amount, new_amount, currency, entry_id, created_at, updated_at) values ('price', ${netflix}, '2026-09-08', 1299, 1349, 'EUR', ${subscription}, 0, 0)`,
	);
	await database().run(
		sql`insert into recurring_match_rejections (id, recurring_transaction_id, entry_id, created_at, updated_at) values ('refused', ${netflix}, ${bread}, 0, 0)`,
	);

	await sendOwn("PUT", "/api/budgets/2026-08", {
		budgetedSpending: "1 000",
		expectedIncome: "2 500",
	});
	await sendOwn("PUT", `/api/budgets/2026-08/categories/${food}`, { budgetedSpending: "300" });
	await sendOwn("PUT", `/api/budgets/2026-08/categories/${food}/rollover`, {
		rolloverEnabled: true,
	});
	await sendOwn("PUT", "/api/budgets/2026-09", {
		budgetedSpending: "1 000",
		expectedIncome: "2 500",
	});

	const categorise = await created("/api/rules", {
		name: "Boulangerie",
		enabled: true,
		conditions: [
			{ conditionType: "transaction_name", operator: "like", value: "BOULANGERIE" },
			{
				conditionType: "compound",
				operator: "or",
				conditions: [
					{ conditionType: "transaction_amount", operator: ">", value: "10,50" },
					{ conditionType: "transaction_category", operator: "is_null", value: null },
					{ conditionType: "transaction_notes", operator: "not_like", value: "remboursé" },
					{ conditionType: "transaction_merchant", operator: "is_not_null", value: null },
				],
			},
		],
		actions: [
			{ actionType: "set_transaction_category", value: bakery },
			{ actionType: "set_transaction_merchant", value: baker },
			{ actionType: "set_transaction_tags", value: `${trip},${odd}` },
			{ actionType: "replace_in_transaction_name", value: "^CB ", replacement: "" },
			{ actionType: "set_investment_activity_label", value: "Dividend" },
		],
	});
	const transfer = await created("/api/rules", {
		name: null,
		conditions: [
			{ conditionType: "transaction_tag", operator: "=", value: odd },
			{ conditionType: "transaction_merchant", operator: "=", value: baker },
		],
		actions: [{ actionType: "set_as_transfer_or_payment", value: ids.savings }],
	});
	const replaceOnly = await created("/api/rules", {
		name: "Nettoyage",
		conditions: [{ conditionType: "transaction_name", operator: "like", value: "PRLV" }],
		actions: [{ actionType: "replace_in_transaction_name", value: "^PRLV ", replacement: "" }],
	});

	return {
		ids,
		food,
		bakery,
		trip,
		odd,
		baker,
		bread,
		salary,
		toSavings,
		toCard,
		toLoan,
		toPea,
		refused,
		lvmh,
		trades: { ...trades, soldOut },
		rules: { categorise, transfer, replaceOnly },
		recurring: { netflix, subscription, paused, rent },
	};
}

/** Creates a goal through the API in the test's own database and answers its id. */
async function goalOf(json: Record<string, unknown>) {
	const body = await sendOwn("POST", "/api/goals", {
		targetDate: null,
		color: "#27a644",
		icon: "piggy-bank",
		notes: null,
		...json,
	});

	return z.object({ data: z.object({ id: z.string() }) }).parse(body).data.id;
}

describe("exportArchive", () => {
	it("names the file after the time in APP_TIMEZONE", () => {
		expect(archiveName(new Date("2026-09-21T10:00:00Z"), "Europe/Paris")).toBe(
			"archant_export_20260921_120000.zip",
		);
		expect(archiveName(new Date("2026-12-31T23:30:05Z"), "Europe/Paris")).toBe(
			"archant_export_20270101_003005.zip",
		);
	});

	it("writes every file with Sure's header for an empty household, and the seeded categories", async () => {
		await ownDatabase();
		await seedDefaults({ db: database() });

		const archive = await exported();

		expect(archive.fileName).toBe("archant_export_20260921_120000.zip");
		expect(archive.names).toEqual(ENTRIES);
		expect(archive.text["version.txt"]).toBe("export_version: 2\n");
		expect(archive.text["accounts.csv"]).toBe(
			'"id","name","type","subtype","balance","currency","created_at"\n',
		);
		expect(archive.text["transactions.csv"]).toBe(
			'"date","account_name","amount","name","category","tags","notes","currency"\n',
		);
		expect(archive.text["trades.csv"]).toBe(
			'"date","account_name","ticker","quantity","price","amount","currency"\n',
		);
		expect(archive.text["merchants.csv"]).toBe('"name","color","website_url"\n');
		expect(archive.text["rules.csv"]).toBe(
			'"name","resource_type","active","effective_date","conditions","actions"\n',
		);
		expect(archive.text["attachments.json"]).toBe(
			'{"version":1,"binary_included":false,"attachments":[]}',
		);
		expect(archive.csv("categories.csv")).toHaveLength(DEFAULT_CATEGORIES.length + 1);
		expect(archive.csv("categories.csv")[0]).toEqual([
			"name",
			"color",
			"parent_category",
			"lucide_icon",
		]);
		expect(archive.lines.map((row) => row.type)).toEqual(DEFAULT_CATEGORIES.map(() => "Category"));
		expect(archive.text["goals.ndjson"]).toBe("");
		expect(archive.text["prices.ndjson"]).toBe("");
		expect(archive.ndjson.endsWith("\n")).toBe(true);
		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.log).toHaveLength(1);
		expect(archive.log[0]).toMatchObject({
			msg: "export finished",
			Category: DEFAULT_CATEGORIES.length,
		});
		expect(typeof archive.log[0]?.["durationMs"]).toBe("number");
	});

	it("passes Sure's preflight on a rich household, its types in the importer's order", async () => {
		await household();

		const archive = await exported();
		const types = archive.lines.map((row) => TYPE_ORDER.indexOf(row.type));

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(types).toEqual(types.toSorted((a, b) => a - b));
		expect(new Set(archive.lines.map((row) => row.type))).toEqual(new Set(TYPE_ORDER));
	});

	it("writes trades as Sure's exporter, the security named on each line and its ISIN under archant", async () => {
		const { ids, lvmh, trades } = await household();

		const archive = await exported();

		expect(archive.csv("trades.csv").slice(1)).toEqual([
			["2026-09-10", "Crypto", "MC.PA", "1", "612.4", "614.90", "EUR"],
			// Typed by hand: the ISIN stands for the ticker, else the name.
			["2026-09-11", "Crypto", "FR0010315770", "100", "1", "100.00", "EUR"],
			["2026-09-12", "Crypto", "MC.PA", "-0.5", "650", "-325.00", "EUR"],
			["2026-09-13", "Crypto", "Parts sociales", "1", "10", "10.00", "EUR"],
			["2026-09-16", "Crypto", "Parts sociales", "-1", "10", "-10.00", "EUR"],
		]);
		const lines = archive.of("Trade");
		expect(lines).toEqual([
			expect.objectContaining({
				id: trades.bought,
				entry_id: trades.bought,
				account_id: ids.other,
				security_id: lvmh,
				ticker: "MC.PA",
				security_name: "LVMH",
				exchange_operating_mic: "XPAR",
				date: "2026-09-10",
				qty: "1",
				price: "612.4",
				amount: "614.90",
				currency: "EUR",
				investment_activity_label: "Buy",
				archant: { isin: "FR0000121014", fee: "2.50", parent_entry_id: null },
			}),
			expect.objectContaining({
				id: trades.fund,
				ticker: "FR0010315770",
				security_name: "Fonds euros",
				exchange_operating_mic: null,
				archant: { isin: "FR0010315770", fee: "0.00", parent_entry_id: null },
			}),
			expect.objectContaining({
				id: trades.sold,
				qty: "-0.5",
				amount: "-325.00",
				investment_activity_label: "Sell",
			}),
			// Sure's preflight requires a ticker: a blank one would fail the import whole.
			expect.objectContaining({
				id: trades.unnamed,
				ticker: "Parts sociales",
				exchange_operating_mic: null,
				archant: { isin: null, fee: "0.00", parent_entry_id: null },
			}),
			expect.objectContaining({ id: trades.soldOut, qty: "-1", amount: "-10.00" }),
		]);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes dividends, interest on cash and a converted transaction as Sure's own trades leave them", async () => {
		const { ids, lvmh } = await household();
		const dividend = await created(`/api/accounts/${ids.other}/trades`, {
			side: "dividend",
			security: { source: "known", id: lvmh },
			date: "2026-09-15",
			amount: "1,20",
		});
		const interest = await created(`/api/accounts/${ids.other}/trades`, {
			side: "interest",
			security: null,
			date: "2026-09-16",
			amount: "0,30",
		});
		const source = await postOwn(ids.other, {
			date: "2026-09-17",
			label: "ACHAT LVMH",
			amount: "-306,20",
		});
		const converted = await created(`/api/transactions/${source}/trade`, {
			side: "buy",
			security: { source: "known", id: lvmh },
			quantity: "0,5",
			price: "612",
		});

		const archive = await exported();
		const cash = `CASH-${ids.other}`.toUpperCase();

		expect(archive.csv("trades.csv")).toEqual(
			expect.arrayContaining([
				["2026-09-15", "Crypto", "MC.PA", "0", "0", "-1.20", "EUR"],
				["2026-09-16", "Crypto", cash, "0", "0", "-0.30", "EUR"],
				["2026-09-17", "Crypto", "MC.PA", "0.5", "612", "306.20", "EUR"],
			]),
		);
		expect(archive.of("Trade")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: dividend,
					security_id: lvmh,
					ticker: "MC.PA",
					investment_activity_label: "Dividend",
					qty: "0",
					price: "0",
					amount: "-1.20",
					archant: { isin: "FR0000121014", fee: "0.00", parent_entry_id: null },
				}),
				// Sure's `Security.cash_for`: its ticker and name, no security of Archant's.
				expect.objectContaining({
					id: interest,
					security_id: null,
					ticker: cash,
					security_name: "Cash",
					exchange_operating_mic: null,
					investment_activity_label: "Interest",
					amount: "-0.30",
					archant: { isin: null, fee: "0.00", parent_entry_id: null },
				}),
				expect.objectContaining({
					id: converted,
					investment_activity_label: "Buy",
					qty: "0.5",
					amount: "306.20",
					archant: { isin: "FR0000121014", fee: "0.20", parent_entry_id: source },
				}),
			]),
		);
		// The converted line leaves as Sure's own conversion leaves it: excluded.
		expect(archive.of("Transaction")).toContainEqual(
			expect.objectContaining({ id: source, excluded: true, amount: "306.20" }),
		);
		expect(archive.of("Transaction").find((row) => row["id"] === source)).not.toHaveProperty(
			"split_lines",
		);
		expect(archive.csv("transactions.csv").some((row) => row.includes("ACHAT LVMH"))).toBe(false);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes holdings as Sure's exporter, each naming its security as a Trade line, and the cash beside each balance", async () => {
		const { ids, lvmh } = await household();

		const archive = await exported();
		const holdings = archive.of("Holding");
		const lvmhOn = (date: string) =>
			holdings.find((row) => row["security_id"] === lvmh && row["date"] === date);

		// One a day and security, from each security's first trade to today.
		expect(holdings).toHaveLength(12 + 11 + 9);
		expect(lvmhOn("2026-09-10")).toEqual({
			account_id: ids.other,
			security_id: lvmh,
			ticker: "MC.PA",
			security_name: "LVMH",
			exchange_operating_mic: "XPAR",
			date: "2026-09-10",
			qty: "1",
			price: "612.4",
			amount: "612.40",
			currency: "EUR",
			cost_basis: "614.9",
			cost_basis_source: "calculated",
			cost_basis_locked: false,
			security_locked: false,
			archant: { isin: "FR0000121014" },
		});
		// Half sold at 650: the cost basis stays, the price is the sale's.
		expect(lvmhOn("2026-09-21")).toMatchObject({
			qty: "0.5",
			price: "650",
			amount: "325.00",
			cost_basis: "614.9",
		});
		expect(holdings).toContainEqual(
			expect.objectContaining({ ticker: "Parts sociales", date: "2026-09-13", amount: "10.00" }),
		);
		// Sold out: the days after go on at zero, with no cost basis and no source.
		expect(holdings).toContainEqual(
			expect.objectContaining({
				ticker: "Parts sociales",
				date: "2026-09-21",
				qty: "0",
				amount: "0.00",
				cost_basis: null,
				cost_basis_source: null,
				cost_basis_locked: false,
			}),
		);
		// The 50 € opening less the five trades, the holdings' 325 + 100 on top.
		expect(archive.of("Balance")).toContainEqual(
			expect.objectContaining({
				account_id: ids.other,
				date: "2026-09-21",
				cash_balance: "-339.90",
				balance: "85.10",
			}),
		);
		// Today's Balance line, as Sure's `update_account_info` takes both from one.
		expect(archive.of("Account").find((row) => row["id"] === ids.other)).toMatchObject({
			balance: "85.10",
			cash_balance: "-339.90",
		});
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes each typed price to prices.ndjson, and a locked cost basis on the Holding lines of the days held", async () => {
		const { ids, lvmh, trades } = await household();
		const fund = await securityOf(ids.other, trades.fund);
		await sendOwn("POST", `/api/securities/${fund}/prices`, { date: "2026-09-15", price: "1" });
		await sendOwn("POST", `/api/securities/${fund}/prices`, { date: "2026-09-14", price: "1,000" });
		await sendOwn("PUT", `/api/accounts/${ids.other}/holdings/${lvmh}/cost-basis`, {
			costBasis: "600",
		});
		// Sold out on 2026-09-16, bought again, then locked: the lock is the new position's.
		const parts = await securityOf(ids.other, trades.unnamed);
		await created(`/api/accounts/${ids.other}/trades`, {
			side: "buy",
			security: { source: "known", id: parts },
			date: "2026-09-18",
			quantity: "2",
			price: "12",
			fee: "0",
		});
		await sendOwn("PUT", `/api/accounts/${ids.other}/holdings/${parts}/cost-basis`, {
			costBasis: "11",
		});

		const archive = await exported();
		const prices = (archive.text["prices.ndjson"] ?? "")
			.split("\n")
			.filter((row) => row !== "")
			.map((row): Line => line.parse(JSON.parse(row)));
		const lvmhOn = (date: string) =>
			archive.of("Holding").find((row) => row["security_id"] === lvmh && row["date"] === date);

		expect(prices).toEqual([
			{
				type: "SecurityPrice",
				data: {
					security_id: fund,
					ticker: "FR0010315770",
					security_name: "Fonds euros",
					exchange_operating_mic: null,
					date: "2026-09-14",
					price: "1",
					currency: "EUR",
					source: "manual",
					archant: { isin: "FR0010315770" },
				},
			},
			{ type: "SecurityPrice", data: { ...prices[0]?.data, date: "2026-09-15" } },
		]);
		expect(lvmhOn("2026-09-10")).toMatchObject({
			cost_basis: "600",
			cost_basis_source: "manual",
			cost_basis_locked: true,
		});
		expect(lvmhOn("2026-09-21")).toMatchObject({ qty: "0.5", cost_basis: "600" });
		const partsOn = (date: string) =>
			archive.of("Holding").find((row) => row["security_id"] === parts && row["date"] === date);
		expect(partsOn("2026-09-15")).toMatchObject({
			qty: "1",
			cost_basis: "10",
			cost_basis_source: "calculated",
			cost_basis_locked: false,
		});
		expect(partsOn("2026-09-17")).toMatchObject({
			qty: "0",
			cost_basis: null,
			cost_basis_source: null,
			cost_basis_locked: false,
		});
		expect(partsOn("2026-09-18")).toMatchObject({
			qty: "2",
			cost_basis: "11",
			cost_basis_source: "manual",
			cost_basis_locked: true,
		});
		// Nothing else changes: the price lines stay out of all.ndjson, which Sure's preflight passes.
		expect(archive.lines.some((row) => row.type === "SecurityPrice")).toBe(false);
		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.log[0]).toMatchObject({ SecurityPrice: 2 });
	});

	it("maps accounts to Sure's accountables, the rest under archant", async () => {
		const { ids } = await household();

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(ids.card)).toMatchObject({
			accountable_type: "CreditCard",
			subtype: "credit_card",
			accountable: { subtype: "credit_card" },
			archant: { type: "credit_card", subtype: null },
		});
		expect(accounts.get(ids.autoLoan)).toMatchObject({
			accountable_type: "Loan",
			subtype: "auto",
			balance: "11700.00",
			accountable: {
				subtype: "auto",
				initial_balance: "15000.00",
				down_payment: "1500.50",
				start_date: "2025-01-15",
				term_months: 60,
				rate_type: "variable",
				interest_rate: "3.45",
				variable_rate_schedule: { "2025-07-15": "3.125", "2026-01-15": "3.0" },
				insurance_rate: "0.2917",
				insurance_rate_type: "decreasing_life",
			},
			archant: { type: "loan", subtype: "auto", loan_end_date: "2030-01-01" },
		});
		expect(accounts.get(ids.mortgage)).toMatchObject({
			accountable: {
				subtype: "mortgage",
				initial_balance: null,
				down_payment: null,
				start_date: null,
				term_months: null,
				rate_type: null,
				interest_rate: null,
				variable_rate_schedule: {},
				insurance_rate: null,
				insurance_rate_type: null,
			},
			archant: { loan_end_date: null },
		});
		expect(accounts.get(ids.pea)).toMatchObject({ accountable_type: "Investment", subtype: "pea" });
		expect(accounts.get(ids.home)).toMatchObject({
			accountable_type: "Property",
			exclude_from_reports: true,
			status: "active",
		});
		expect(accounts.get(ids.car)).toMatchObject({
			accountable_type: "Vehicle",
			subtype: null,
			status: "disabled",
			archant: { type: "vehicle", subtype: null },
		});
		expect(accounts.get(ids.checking)).not.toHaveProperty("archant.loan_end_date");
		expect(archive.csv("accounts.csv")).toContainEqual([
			ids.autoLoan,
			"Crédit auto",
			"Loan",
			"auto",
			"11700.00",
			"EUR",
			expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u),
		]);
	});

	it("writes an account's institution and notes as Sure's `as_json`, a linked one's bank as its name", async () => {
		await ownDatabase();
		const db = database();
		const typed = await openOwn({
			name: "Compte BNP",
			institutionName: "BNP",
			institutionDomain: "bnp.fr",
			notes: "IBAN dans le classeur",
		});
		const linked = await openOwn({ name: "Compte lié" });
		const blank = await openOwn({ name: "Tirelire" });
		const named = await openOwn({ name: "Compte lié nommé", institutionName: "Ma banque" });
		await db.run(
			sql`insert into bank_connections (id, connector, institution_name, country, status, created_at, updated_at) values ('connection-1', 'enable-banking', 'Banque Démo', 'FR', 'active', 0, 0)`,
		);
		await db.run(
			sql`insert into bank_accounts (id, bank_connection_id, identification_hash, provider_uid, name, currency, created_at, updated_at) values ('bank-account-1', 'connection-1', 'hash-1', 'uid-1', 'Compte', 'EUR', 0, 0)`,
		);
		await db.run(
			sql`insert into bank_accounts (id, bank_connection_id, identification_hash, provider_uid, name, currency, created_at, updated_at) values ('bank-account-2', 'connection-1', 'hash-2', 'uid-2', 'Compte 2', 'EUR', 0, 0)`,
		);
		await db.run(
			sql`update accounts set bank_account_id = 'bank-account-1' where id = ${linked.id}`,
		);
		await db.run(
			sql`update accounts set bank_account_id = 'bank-account-2' where id = ${named.id}`,
		);

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(typed.id)).toMatchObject({
			institution_name: "BNP",
			institution_domain: "bnp.fr",
			notes: "IBAN dans le classeur",
		});
		expect(accounts.get(linked.id)).toMatchObject({
			institution_name: "Banque Démo",
			institution_domain: null,
			notes: null,
		});
		// The typed name wins over the bank's, as Sure's reader.
		expect(accounts.get(named.id)).toMatchObject({ institution_name: "Ma banque" });
		expect(accounts.get(blank.id)).toMatchObject({
			institution_name: null,
			institution_domain: null,
			notes: null,
		});
		expect(archive.csv("accounts.csv")[0]).toHaveLength(7);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes each account's cash balance beside its balance, zero before its opening date", async () => {
		await ownDatabase();
		const checking = await openOwn({
			name: "Compte joint",
			openingBalance: "1 500,00",
			openingDate: "2026-04-01",
		});
		await postOwn(checking.id, { date: "2026-09-10", label: "Garage", amount: "-300,00" });
		const later = await openOwn({ name: "Livret à venir", openingDate: "2026-12-01" });

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(checking.id)).toMatchObject({
			balance: "1200.00",
			cash_balance: "1200.00",
		});
		// Sure's fallback when the account has no balance yet.
		expect(accounts.get(later.id)).toMatchObject({ balance: "0.00", cash_balance: "0.00" });
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes a depository's subtype as stored, a blank one null, in all three places", async () => {
		await ownDatabase();
		const cd = await account({ name: "Compte à terme", type: "depository", subtype: "cd" });
		const blank = await account({ name: "Enveloppe", type: "depository", subtype: null });

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(cd)).toMatchObject({
			accountable_type: "Depository",
			subtype: "cd",
			accountable: { subtype: "cd" },
			archant: { type: "depository", subtype: "cd" },
		});
		expect(accounts.get(blank)).toMatchObject({
			accountable_type: "Depository",
			subtype: null,
			accountable: { subtype: null },
			archant: { type: "depository", subtype: null },
		});
		expect(archive.csv("accounts.csv").map((row) => row.slice(0, 4))).toEqual(
			expect.arrayContaining([
				[cd, "Compte à terme", "Depository", "cd"],
				[blank, "Enveloppe", "Depository", ""],
			]),
		);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes an investment's new subtype as stored, a blank one null, and a trade on it as on a PEA", async () => {
		await ownDatabase();
		const fund = await account({
			name: "Fonds commun",
			type: "investment",
			subtype: "mutual_fund",
			openingBalance: "1 000",
		});
		const blank = await account({ name: "Placement", type: "investment", subtype: null });
		const trade = await created(`/api/accounts/${fund}/trades`, {
			side: "buy",
			security: { source: "manual", isin: "FR0010315770", name: "Fonds euros" },
			date: "2026-09-10",
			quantity: "2",
			price: "10",
			fee: "0",
		});

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(fund)).toMatchObject({
			accountable_type: "Investment",
			subtype: "mutual_fund",
			accountable: { subtype: "mutual_fund" },
			archant: { type: "investment", subtype: "mutual_fund" },
		});
		expect(accounts.get(blank)).toMatchObject({
			accountable_type: "Investment",
			subtype: null,
			accountable: { subtype: null },
			archant: { type: "investment", subtype: null },
		});
		expect(archive.csv("accounts.csv").map((row) => row.slice(0, 4))).toEqual(
			expect.arrayContaining([
				[fund, "Fonds commun", "Investment", "mutual_fund"],
				[blank, "Placement", "Investment", ""],
			]),
		);
		expect(archive.of("Trade")).toEqual([
			expect.objectContaining({ id: trade, account_id: fund, qty: "2", amount: "20.00" }),
		]);
		expect(archive.of("Holding")).toContainEqual(
			expect.objectContaining({ account_id: fund, date: "2026-09-10", qty: "2" }),
		);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes a card's details as Sure's `CreditCard` columns, a blank one null", async () => {
		await ownDatabase();
		const visa = await account({
			name: "Visa",
			type: "credit_card",
			details: {
				availableCredit: "3000",
				minimumPayment: "25,50",
				apr: "15,99",
				expirationDate: "2028-04-30",
				annualFee: "",
			},
		});
		const blank = await account({ name: "Carte", type: "credit_card" });

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(visa)).toMatchObject({
			accountable: {
				subtype: "credit_card",
				available_credit: "3000.00",
				minimum_payment: "25.50",
				apr: "15.99",
				annual_fee: null,
				expiration_date: "2028-04-30",
			},
		});
		expect(accounts.get(blank)).toMatchObject({
			accountable: {
				available_credit: null,
				minimum_payment: null,
				apr: null,
				annual_fee: null,
				expiration_date: null,
			},
		});
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes a property's and a vehicle's details as Sure's columns, the address under archant", async () => {
		await ownDatabase();
		const flat = await account({
			name: "Appartement",
			type: "property",
			subtype: "condominium",
			details: {
				yearBuilt: "1975",
				areaValue: "68",
				addressLine1: "3 rue Mercière",
				locality: "Lyon",
				postalCode: "69002",
				country: "FR",
			},
		});
		const plot = await account({ name: "Terrain", type: "property", subtype: "agri_land" });
		const van = await account({
			name: "Fourgon",
			type: "vehicle",
			subtype: null,
			details: { make: "Renault", model: "Trafic", year: "2019", mileageValue: "84000" },
		});

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(flat)).toMatchObject({
			accountable_type: "Property",
			subtype: "condominium",
			accountable: { subtype: "condominium", year_built: 1975, area_value: 68, area_unit: "sqm" },
			archant: {
				address: {
					line1: "3 rue Mercière",
					locality: "Lyon",
					region: null,
					postal_code: "69002",
					country: "FR",
				},
			},
		});
		expect(accounts.get(plot)).toMatchObject({
			accountable: { subtype: "agri_land", year_built: null, area_value: null },
			archant: { address: { line1: null, locality: null } },
		});
		expect(accounts.get(van)).toMatchObject({
			accountable_type: "Vehicle",
			accountable: {
				subtype: null,
				make: "Renault",
				model: "Trafic",
				year: 2019,
				mileage_value: 84000,
				mileage_unit: "km",
			},
		});
		expect(accounts.get(van)).not.toHaveProperty("archant.address");
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes an other asset and an other liability as Sure's, without a subtype, their valuations named as Sure's", async () => {
		await ownDatabase();
		const jewellery = await account({
			name: "Bijoux",
			type: "other_asset",
			subtype: null,
			openingBalance: "5 000",
		});
		const relative = await account({
			name: "Prêt de Marie",
			type: "other_liability",
			subtype: null,
			openingBalance: "2 000",
		});

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));
		const openings = new Map(
			archive
				.of("Valuation")
				.filter((row) => row["kind"] === "opening_anchor")
				.map((row) => [row["account_id"], row["name"]]),
		);

		expect(accounts.get(jewellery)).toMatchObject({
			accountable_type: "OtherAsset",
			subtype: null,
			balance: "5000.00",
			accountable: { subtype: null },
			archant: { type: "other_asset", subtype: null },
		});
		expect(accounts.get(relative)).toMatchObject({
			accountable_type: "OtherLiability",
			subtype: null,
			balance: "2000.00",
			accountable: { subtype: null },
			archant: { type: "other_liability", subtype: null },
		});
		expect(openings.get(jewellery)).toBe("Opening account value");
		expect(openings.get(relative)).toBe("Opening balance");
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes a crypto exchange as Sure's Crypto, its tax treatment in its accountable, its eighteen decimals as text", async () => {
		const { db } = await ownDatabase();
		const exchange = await account({
			name: "Kraken",
			type: "crypto",
			subtype: "exchange",
			openingBalance: "1 000",
			details: { taxTreatment: "tax_exempt" },
		});
		const wallet = await account({ name: "Ledger", type: "crypto", subtype: "wallet" });
		const bitcoin = await insertSecurity(
			db,
			{ ticker: "BTC-EUR", mic: null, name: "Bitcoin" },
			{ held: false },
		);
		await created(`/api/accounts/${exchange}/trades`, {
			side: "buy",
			security: { source: "known", id: bitcoin },
			date: "2026-09-10",
			quantity: "0,000166666666666667",
			price: "60 000",
			fee: "0",
		});

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));
		const openings = new Map(
			archive
				.of("Valuation")
				.filter((row) => row["kind"] === "opening_anchor")
				.map((row) => [row["account_id"], row["name"]]),
		);

		expect(accounts.get(exchange)).toMatchObject({
			accountable_type: "Crypto",
			subtype: "exchange",
			accountable: { subtype: "exchange", tax_treatment: "tax_exempt" },
			archant: { type: "crypto", subtype: "exchange" },
		});
		expect(accounts.get(wallet)).toMatchObject({
			accountable_type: "Crypto",
			accountable: { subtype: "wallet", tax_treatment: "taxable" },
		});
		expect(openings.get(exchange)).toBe("Opening account value");
		expect(archive.of("Trade")).toEqual([
			expect.objectContaining({ qty: "0.000166666666666667", price: "60000", amount: "10.00" }),
		]);
		expect(archive.of("Holding").at(-1)).toMatchObject({
			qty: "0.000166666666666667",
			amount: "10.00",
		});
		expect(archive.csv("trades.csv").slice(1)).toEqual([
			["2026-09-10", "Kraken", "BTC-EUR", "0.000166666666666667", "60000", "10.00", "EUR"],
		]);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes a loan's terms Sure saves without amortising them, and passes its preflight", async () => {
		await ownDatabase();
		const loan = await account({
			name: "Prêt familial",
			type: "loan",
			subtype: "other",
			openingBalance: "5 000",
			details: { originalAmount: "-5 000", termMonths: "0", interestRate: "150" },
		});

		const archive = await exported();
		const accounts = new Map(archive.of("Account").map((row) => [row["id"], row]));

		expect(accounts.get(loan)).toMatchObject({
			accountable: { initial_balance: "-5000.00", term_months: 0, interest_rate: "150.0" },
		});
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("writes Sure's `one_time` kind for a one-time row, where it was `standard`", async () => {
		const { ids } = await household();
		const appliance = await postOwn(ids.checking, {
			date: "2026-09-14",
			label: "ÉLECTROMÉNAGER",
			amount: "-900,00",
		});
		await sendOwn("PATCH", `/api/transactions/${appliance}`, { oneTime: true });

		const archive = await exported();
		const transactions = new Map(archive.of("Transaction").map((row) => [row["id"], row]));

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(transactions.get(appliance)).toMatchObject({ kind: "one_time", excluded: false });
	});

	it("writes the activity label under `archant`, which Sure's `Transaction` line has no field for", async () => {
		const { ids } = await household();
		const sweep = await postOwn(ids.checking, {
			date: "2026-09-14",
			label: "BALAYAGE",
			amount: "-100,00",
		});
		await sendOwn("PATCH", `/api/transactions/${sweep}`, { investmentActivityLabel: "Sweep Out" });

		const archive = await exported();
		const row = archive.of("Transaction").find((transaction) => transaction["id"] === sweep);

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(row).not.toHaveProperty("investment_activity_label");
		expect(row).toMatchObject({ archant: { investment_activity_label: "Sweep Out" } });
	});

	it("writes amounts in Sure's sign, balances and valuations as stored", async () => {
		const { ids, bread, salary, bakery, baker, trip, odd } = await household();
		// A lock 0070 migrated, whose time nobody knows.
		await database().run(
			sql`update transactions set locked_fields = json_set(locked_fields, '$.date', json('null')) where entry_id = ${bread}`,
		);
		const lockedAt: unknown = expect.stringMatching(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,
		);

		const archive = await exported();
		const transactions = new Map(archive.of("Transaction").map((row) => [row["id"], row]));
		const valuations = archive.of("Valuation").filter((row) => row["account_id"] === ids.checking);

		expect(transactions.get(bread)).toMatchObject({
			amount: "42.90",
			name: "CB BOULANGERIE",
			notes: "Pain, croissants",
			category_id: bakery,
			merchant_id: baker,
			tag_ids: [trip, odd].toSorted(),
			kind: "standard",
			excluded: false,
			archant: {
				pending: false,
				locked_fields: {
					date: null,
					amount: lockedAt,
					label: lockedAt,
					notes: lockedAt,
					category: lockedAt,
					merchant: lockedAt,
					tags: lockedAt,
				},
				category_origin: "user",
				reference: null,
				possible_duplicate: false,
				investment_activity_label: null,
			},
		});
		expect(transactions.get(salary)).toMatchObject({ amount: "-2500.00" });
		expect(valuations).toEqual([
			expect.objectContaining({
				kind: "opening_anchor",
				name: "Opening balance",
				amount: "2000.00",
			}),
			expect.objectContaining({
				kind: "reconciliation",
				name: "Manual balance update",
				date: "2026-09-15",
				amount: "1700.00",
			}),
		]);
		expect(archive.of("Valuation")).toContainEqual(
			expect.objectContaining({
				account_id: ids.autoLoan,
				name: "Original principal",
				amount: "12000.00",
			}),
		);
		expect(archive.of("Balance")).toContainEqual({
			account_id: ids.autoLoan,
			date: "2026-04-01",
			balance: "12000.00",
			cash_balance: "12000.00",
			currency: "EUR",
		});
		expect(archive.csv("transactions.csv")).toContainEqual([
			"2026-09-10",
			"Compte joint",
			"42.90",
			"CB BOULANGERIE",
			"Boulangerie",
			expect.any(String),
			"Pain, croissants",
			"EUR",
		]);
		const tags = archive.csv("transactions.csv").find((row) => row[3] === "CB BOULANGERIE")?.[5];

		expect(tags?.split(/(?<!\\),/u).toSorted()).toEqual(["A\\\\B\\|C", "Voyage\\, été"]);
	});

	it("lists every attachment in attachments.json as Sure's manifest, without its bytes", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		const first = await postOwn(checking.id, {
			date: "2026-09-09",
			label: "Pharmacie",
			amount: "-12,00",
		});
		const second = await postOwn(checking.id, {
			date: "2026-09-10",
			label: "Garage",
			amount: "-300,00",
		});
		const attach = async (transactionId: string, name: string, bytes: Uint8Array<ArrayBuffer>) => {
			const form = new FormData();
			form.append("file", new File([bytes], name));
			const response = await buildApp(database()).request(
				`/api/transactions/${transactionId}/attachments`,
				{ method: "POST", body: form },
			);

			expect(response.status).toBe(201);
		};
		const pdf = new TextEncoder().encode("%PDF-1.7 SECRET-CONTENT");
		await attach(second, "facture.pdf", pdf);
		await attach(second, "avoir.pdf", pdf);
		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		await attach(first, "ordonnance.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]));
		const ids = await database().all<{ id: string; filename: string }>(
			sql`select id, filename from transaction_attachments`,
		);
		const idOf = (filename: string) => ids.find((row) => row.filename === filename)?.id;
		const ofSecond = (filename: string) => ({
			id: idOf(filename),
			record_type: "Transaction",
			record_id: second,
			name: "attachments",
			filename,
			content_type: "application/pdf",
			byte_size: pdf.byteLength,
			// Ruby's `Digest::MD5.base64digest` of the bytes, Active Storage's `blob.checksum`.
			checksum: "0baBgm6/mF8zDAFCXCV4sw==",
			binary_included: false,
			created_at: "2026-09-21T10:00:00.000Z",
			entry_id: second,
			account_id: checking.id,
		});

		const archive = await exported();
		const manifest = archive.text["attachments.json"] ?? "";

		expect(manifest).not.toContain("\n");
		expect(Object.values(archive.text).join("\n")).not.toContain("SECRET");
		// By transaction, then by name.
		const [before, after] = [first, second].toSorted();
		const manifestOf = (transactionId: string | undefined) =>
			transactionId === first
				? [
						{
							id: idOf("ordonnance.png"),
							record_type: "Transaction",
							record_id: first,
							name: "attachments",
							filename: "ordonnance.png",
							content_type: "image/png",
							byte_size: 8,
							checksum: "6d0nlwGMrXkYbgPoxa7I3A==",
							binary_included: false,
							created_at: "2026-09-21T10:00:01.000Z",
							entry_id: first,
							account_id: checking.id,
						},
					]
				: [ofSecond("avoir.pdf"), ofSecond("facture.pdf")];

		expect(JSON.parse(manifest)).toEqual({
			version: 1,
			binary_included: false,
			attachments: [...manifestOf(before), ...manifestOf(after)],
		});
	});

	it("gives an attachment saved before checksums existed the checksum of the same bytes uploaded now", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		const transaction = await postOwn(checking.id, {
			date: "2026-09-10",
			label: "Garage",
			amount: "-300,00",
		});
		// The row a release before Story 30.7 wrote: the same columns, nothing else.
		const bytes = Buffer.from("%PDF-1.7 SECRET-CONTENT");
		await database().run(
			sql`insert into transaction_attachments (id, transaction_id, filename, content_type, byte_size, created_at, content) values ('attachment-0', ${transaction}, 'avoir.pdf', 'application/pdf', ${bytes.byteLength}, 0, ${bytes})`,
		);
		// The same bytes uploaded now.
		const form = new FormData();
		form.append("file", new File([bytes], "facture.pdf"));
		const response = await buildApp(database()).request(
			`/api/transactions/${transaction}/attachments`,
			{ method: "POST", body: form },
		);

		expect(response.status).toBe(201);

		const manifest = z
			.object({
				attachments: z.array(z.object({ filename: z.string(), checksum: z.string() })),
			})
			.parse(JSON.parse((await exported()).text["attachments.json"] ?? ""));

		expect(manifest.attachments).toEqual([
			{ filename: "avoir.pdf", checksum: "0baBgm6/mF8zDAFCXCV4sw==" },
			{ filename: "facture.pdf", checksum: "0baBgm6/mF8zDAFCXCV4sw==" },
		]);
	});

	it("writes Sure's `one_time` kind on the split lines of a one-time parent", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		const parent = await postOwn(checking.id, {
			date: "2026-09-09",
			label: "CUISINE",
			amount: "-1 000,00",
		});
		await sendOwn("PATCH", `/api/transactions/${parent}`, { oneTime: true });
		await sendOwn("POST", `/api/transactions/${parent}/split`, {
			lines: [
				{ label: "Four", amount: "-600,00", categoryId: null },
				{ label: "Pose", amount: "-400,00", categoryId: null },
			],
		});

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.of("Transaction")).toEqual([
			expect.objectContaining({
				id: parent,
				kind: "one_time",
				split_lines: [
					expect.objectContaining({ name: "Four", kind: "one_time" }),
					expect.objectContaining({ name: "Pose", kind: "one_time" }),
				],
			}),
		]);
	});

	it("lists a split's lines in transactions.csv, and nests them under their parent in all.ndjson", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		const food = await ownCategory("Alimentation");
		const receipt = await created("/api/tags", { name: "Reçu" });
		const parent = await postOwn(checking.id, {
			date: "2026-09-09",
			label: "HYPERMARCHE",
			amount: "-100,00",
		});
		const body = await sendOwn("POST", `/api/transactions/${parent}/split`, {
			lines: [
				{ label: "Courses", amount: "-60,00", categoryId: food },
				{ label: "Maison", amount: "-40,00", categoryId: null },
			],
		});
		const [first, second] = z
			.object({ data: z.object({ children: z.array(z.object({ id: z.string() })) }) })
			.parse(body).data.children;
		// A line's tags and notes come from its own sheet, as Sure's drawer.
		await sendOwn("PATCH", `/api/transactions/${first?.id ?? ""}`, {
			tagIds: [receipt],
			notes: "Fruits",
		});

		const archive = await exported();

		expect(archive.csv("transactions.csv").slice(1)).toEqual([
			["2026-09-09", "Compte joint", "60.00", "Courses", "Alimentation", "Reçu", "Fruits", "EUR"],
			["2026-09-09", "Compte joint", "40.00", "Maison", "", "", "", "EUR"],
		]);
		expect(archive.of("Transaction")).toEqual([
			expect.objectContaining({
				id: parent,
				amount: "100.00",
				excluded: true,
				split_lines: [
					{
						id: first?.id,
						entry_id: first?.id,
						amount: "60.00",
						currency: "EUR",
						name: "Courses",
						notes: "Fruits",
						excluded: false,
						category_id: food,
						merchant_id: null,
						tag_ids: [receipt],
						kind: "standard",
						created_at: "2026-09-21T10:00:00.000Z",
						updated_at: "2026-09-21T10:00:00.000Z",
						archant: {
							reconciliation_status: "unreconciled",
							pending: false,
							locked_fields: {
								date: "2026-09-21T10:00:00.000Z",
								amount: "2026-09-21T10:00:00.000Z",
								label: "2026-09-21T10:00:00.000Z",
								excluded: "2026-09-21T10:00:00.000Z",
								notes: "2026-09-21T10:00:00.000Z",
								category: "2026-09-21T10:00:00.000Z",
								tags: "2026-09-21T10:00:00.000Z",
							},
							category_origin: "user",
							reference: null,
							possible_duplicate: false,
							investment_activity_label: null,
						},
					},
					expect.objectContaining({ id: second?.id, amount: "40.00", category_id: null }),
				],
			}),
		]);
		expect(surePreflight(archive.ndjson)).toEqual([]);

		const parentLine = archive.lines.find((row) => row.type === "Transaction");
		const unbalanced = {
			type: "Transaction",
			data: {
				...parentLine?.data,
				id: "t2",
				split_lines: [
					{
						...z.array(z.record(z.string(), z.unknown())).parse(parentLine?.data["split_lines"])[0],
						amount: "60.01",
						category_id: "nowhere",
					},
				],
			},
		};

		expect(surePreflight(`${archive.ndjson}${JSON.stringify(unbalanced)}\n`)).toEqual(
			expect.arrayContaining([
				expect.stringContaining("split line amounts that do not sum"),
				expect.stringContaining("repeats the transactions id"),
				expect.stringContaining("Transaction split line.category_id points at no exported row"),
			]),
		);
	});

	it("keeps one valuation per account and day: the opening anchor, then the bank's, then a snapshot", async () => {
		const { ids } = await household();
		const db = database();
		// A bank-linked account's figures, written as a sync writes them.
		await db.run(
			sql`insert into entries (id, account_id, kind, valuation_kind, date, amount, currency, created_at, updated_at) values (${crypto.randomUUID()}, ${ids.checking}, 'valuation', 'current_anchor', '2026-04-01', 170000, 'EUR', 0, 0), (${crypto.randomUUID()}, ${ids.checking}, 'valuation', 'current_anchor', '2026-09-15', 170000, 'EUR', 0, 0)`,
		);

		const archive = await exported();
		const valuations = archive.of("Valuation").filter((row) => row["account_id"] === ids.checking);

		expect(valuations.map((row) => [row["date"], row["kind"], row["name"]])).toEqual([
			["2026-04-01", "opening_anchor", "Opening balance"],
			["2026-09-15", "current_anchor", "Current balance"],
		]);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("keeps a transfer Sure would refuse on its two transactions, out of Sure's lines", async () => {
		await ownDatabase();
		const checking = await openOwn({ openingDate: "2026-04-01" });
		const savings = await account({ name: "Livret A", type: "depository", subtype: "savings" });
		const pair = await moved(checking.id, savings, "2026-09-10", "75,00");
		await sendOwn("PATCH", `/api/transactions/${pair.outflow}`, { date: "2026-08-01" });

		const archive = await exported();
		const transactions = new Map(archive.of("Transaction").map((row) => [row["id"], row]));

		expect(pair.transfer).not.toBe("");
		expect(archive.of("Transfer")).toEqual([]);
		expect(transactions.get(pair.outflow)).toMatchObject({
			kind: "standard",
			archant: {
				transfer: { id: pair.transfer, kind: "internal_move", status: "pending", side: "outflow" },
			},
		});
		expect(transactions.get(pair.inflow)).toMatchObject({
			kind: "standard",
			archant: { transfer: { id: pair.transfer, kind: "internal_move", side: "inflow" } },
		});
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("takes Sure's 4 days for a pending transfer and 30 for a confirmed one", async () => {
		await ownDatabase();
		const checking = await openOwn({ openingDate: "2026-04-01" });
		const savings = await account({ name: "Livret A", type: "depository", subtype: "savings" });
		const pending = await moved(checking.id, savings, "2026-09-10", "75,00");
		await sendOwn("PATCH", `/api/transactions/${pending.outflow}`, { date: "2026-09-05" });
		const confirmed = await moved(checking.id, savings, "2026-09-20", "45,00");
		await sendOwn("POST", `/api/transfers/${confirmed.transfer}/confirm`);
		await sendOwn("PATCH", `/api/transactions/${confirmed.outflow}`, { date: "2026-08-21" });

		const archive = await exported();

		const transactions = new Map(archive.of("Transaction").map((row) => [row["id"], row]));

		expect(archive.of("Transfer")).toEqual([
			expect.objectContaining({ id: confirmed.transfer, status: "confirmed" }),
		]);
		// Refused by Sure, the pending pair keeps its link and status on both sides.
		expect(transactions.get(pending.outflow)).toMatchObject({
			kind: "standard",
			archant: {
				transfer: { id: pending.transfer, status: "pending", side: "outflow" },
			},
		});
		expect(transactions.get(pending.inflow)).toMatchObject({
			kind: "standard",
			archant: {
				transfer: { id: pending.transfer, status: "pending", side: "inflow" },
			},
		});
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("leaves a trade before Sure's 29 years out of all.ndjson, and keeps it in trades.csv", async () => {
		await ownDatabase();
		const pea = await account({
			name: "PEA",
			type: "investment",
			subtype: "pea",
			openingDate: "1990-01-01",
			openingBalance: "1 000",
		});
		const trade = async (date: string) =>
			created(`/api/accounts/${pea}/trades`, {
				side: "buy",
				security: { source: "manual", isin: "FR0010315770", name: "Fonds euros" },
				date,
				quantity: "1",
				price: "10",
				fee: "0",
			});
		await trade("1995-06-01");
		const recent = await trade("2026-09-10");

		const archive = await exported();

		expect(archive.of("Trade").map((row) => row["id"])).toEqual([recent]);
		expect(archive.of("Holding")[0]).toMatchObject({ date: "1997-09-21", qty: "1" });
		expect(
			archive
				.csv("trades.csv")
				.slice(1)
				.map((row) => row[0]),
		).toEqual(["1995-06-01", "2026-09-10"]);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("leaves the days sold short out of the Holding lines, which Sure's importer would refuse", async () => {
		await ownDatabase();
		const pea = await account({ name: "PEA", type: "investment", subtype: "pea" });
		const trade = async (side: string, date: string, quantity: string) =>
			created(`/api/accounts/${pea}/trades`, {
				side,
				security: { source: "manual", isin: "FR0010315770", name: "Fonds euros" },
				date,
				quantity,
				price: "10",
				fee: "0",
			});
		await trade("buy", "2026-09-10", "10");
		await trade("sell", "2026-09-12", "15");

		const archive = await exported();
		const days = archive.of("Holding").map((row) => [row["date"], row["qty"]]);

		expect(days.slice(0, 2)).toEqual([
			["2026-09-10", "10"],
			["2026-09-11", "10"],
		]);
		expect(days.some(([, qty]) => String(qty).startsWith("-"))).toBe(false);
		expect(days.some(([date]) => date === "2026-09-12")).toBe(false);
		expect(archive.of("Trade")).toHaveLength(2);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("starts Sure's lines 29 years back, the opening anchor moved there at that day's balance", async () => {
		await ownDatabase();
		const old = await openOwn({
			name: "Maison",
			openingDate: "1990-01-01",
			openingBalance: "1 000,00",
		});
		const early = await postOwn(old.id, {
			date: "1991-03-01",
			label: "Travaux",
			amount: "-200,00",
		});
		const recent = await postOwn(old.id, {
			date: "2026-09-10",
			label: "Entretien",
			amount: "-50,00",
		});

		const archive = await exported();
		const ids = archive.of("Transaction").map((row) => row["id"]);

		expect(archive.of("Valuation")).toEqual([
			expect.objectContaining({
				account_id: old.id,
				kind: "opening_anchor",
				date: "1997-09-21",
				amount: "800.00",
				archant: { opening_date: "1990-01-01" },
			}),
		]);
		expect(ids).toContain(recent);
		expect(ids).not.toContain(early);
		expect(archive.csv("transactions.csv")).toContainEqual([
			"1991-03-01",
			"Maison",
			"200.00",
			"Travaux",
			"",
			"",
			"",
			"EUR",
		]);
		expect(archive.of("Balance")).toContainEqual(expect.objectContaining({ date: "1990-01-01" }));
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("gives a bank-linked account's opening anchor its own amount, the balance of its day", async () => {
		await ownDatabase();
		const db = database();
		const linked = await openOwn({ openingDate: "2026-04-01", openingBalance: "2 000,00" });
		await db.run(
			sql`insert into bank_connections (id, connector, institution_name, country, status, created_at, updated_at) values ('connection-1', 'enable-banking', 'Banque Test', 'FR', 'active', 0, 0)`,
		);
		await db.run(
			sql`insert into bank_accounts (id, bank_connection_id, identification_hash, provider_uid, name, currency, created_at, updated_at) values ('bank-account-1', 'connection-1', 'hash-1', 'uid-1', 'Compte', 'EUR', 0, 0)`,
		);
		await linkBankAccount(
			{ db, timeZone: "Europe/Paris" },
			linked.id,
			{ bankAccountId: "bank-account-1", balance: toMinorUnits(500_000), pendingCounted: null },
			{ origin: "sync" },
		);

		const archive = await exported();
		const anchor = archive
			.of("Valuation")
			.find((row) => row["account_id"] === linked.id && row["kind"] === "opening_anchor");
		const stored = await db.all<{ amount: number }>(
			sql`select entries.amount from entries where account_id = ${linked.id} and valuation_kind = 'opening_anchor'`,
		);

		// Computed backward from the bank's 5 000,00, the day ending at the anchor's 2 000,00.
		expect(stored).toEqual([{ amount: 200_000 }]);
		expect(anchor).toMatchObject({ date: "2026-04-01", amount: "2000.00" });
		expect(archive.of("Balance")).toContainEqual(
			expect.objectContaining({ account_id: linked.id, date: "2026-04-01", balance: "2000.00" }),
		);
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("keeps the id of a deleted merchant a rule names, without a value_ref, as Sure does", async () => {
		const { baker, rules } = await household();
		await sendOwn("DELETE", `/api/merchants/${baker}`);

		const archive = await exported();
		const written = new Map(archive.of("Rule").map((row) => [row["id"], row]));

		expect(written.get(rules.categorise)?.["actions"]).toContainEqual({
			action_type: "set_transaction_merchant",
			value: baker,
		});
		expect(written.get(rules.transfer)?.["conditions"]).toContainEqual({
			condition_type: "transaction_merchant",
			operator: "=",
			value: baker,
		});
		expect(surePreflight(archive.ndjson)).toEqual([]);
	});

	it("escapes a CSV cell a spreadsheet would run, and keeps all.ndjson exact", async () => {
		await ownDatabase();
		const checking = await openOwn();
		const label = '=HYPERLINK("http://x","y")';
		const id = await postOwn(checking.id, { date: "2026-09-10", label, amount: "-1,00" });

		const archive = await exported();

		expect(archive.csv("transactions.csv")).toContainEqual([
			"2026-09-10",
			"Compte joint",
			"1.00",
			`'${label}`,
			"",
			"",
			"",
			"EUR",
		]);
		expect(archive.of("Transaction").find((row) => row["id"] === id)?.["name"]).toBe(label);
	});

	it("escapes each CSV cell so two names never read back as one, and quotes every cell", async () => {
		await ownDatabase();
		const checking = await openOwn();
		await created("/api/categories", {
			name: "=SUM(1)",
			color: "#e99537",
			icon: "tag",
			parentId: null,
		});
		await created("/api/categories", {
			name: "'=SUM(1)",
			color: "#e99537",
			icon: "tag",
			parentId: null,
		});
		await created("/api/categories", {
			name: "Food;=1+1",
			color: "#e99537",
			icon: "tag",
			parentId: null,
		});
		await postOwn(checking.id, { date: "2026-09-10", label: "-42", amount: "-1,00" });
		await postOwn(checking.id, { date: "2026-09-11", label: "'+44 Taxis", amount: "-1,00" });

		const archive = await exported();

		expect(archive.csv("categories.csv").map(([name]) => name)).toEqual(
			expect.arrayContaining(["'=SUM(1)", "''=SUM(1)", "Food;=1+1"]),
		);
		expect(archive.csv("transactions.csv").map((row) => row[3])).toEqual(
			expect.arrayContaining(["-42", "''+44 Taxis"]),
		);
		expect(archive.text["categories.csv"]).toMatch(
			/^"name","color","parent_category","lucide_icon"\n/u,
		);
		expect(archive.text["categories.csv"]).toContain('"Food;=1+1"');
		expect(archive.of("Category").map((row) => row["name"])).toEqual(
			expect.arrayContaining(["=SUM(1)", "'=SUM(1)"]),
		);
	});

	it("is checked by a preflight that refuses what Sure refuses", async () => {
		const { ids, toSavings } = await household();
		const archive = await exported();
		const broken = [
			{ type: "Security", data: { id: "s" } },
			{
				type: "Balance",
				data: { account_id: "nowhere", date: "2026-09-01", balance: "1.00", currency: "EUR" },
			},
			{ type: "Valuation", data: archive.of("Valuation")[0] },
			{ type: "Holding", data: { ...archive.of("Holding")[0], qty: "-1", account_id: "nowhere" } },
			{ type: "Tag", data: archive.of("Tag")[0] },
			{
				type: "Transfer",
				data: {
					...archive.of("Transfer")[0],
					id: "t",
					inflow_transaction_id: toSavings.inflow,
					outflow_transaction_id: toSavings.inflow,
				},
			},
			{
				type: "Account",
				data: {
					...archive.of("Account").find((row) => row["id"] === ids.pea),
					id: "a",
					subtype: "car",
					accountable: { subtype: "car" },
				},
			},
		];

		const problems = surePreflight(
			`${archive.ndjson}${broken.map((row) => JSON.stringify(row)).join("\n")}\n`,
		);

		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringContaining("has an unsupported type Security"),
				expect.stringContaining("Balance.account_id points at no exported row"),
				expect.stringContaining("Holding.account_id points at no exported row"),
				expect.stringContaining("Holding: ✖ negative"),
				expect.stringContaining("is a second valuation"),
				expect.stringContaining("repeats the tags id"),
				expect.stringContaining("Tag name"),
				expect.stringContaining("reuses the inflow_transaction_id"),
				expect.stringContaining("has sides of the wrong sign"),
				expect.stringContaining("moves money within one account"),
				expect.stringContaining("has a subtype Sure refuses: car"),
				expect.stringContaining("is an account without an opening anchor"),
			]),
		);
	});

	it("gives each side of a transfer Sure's kind, and keeps the refused pair", async () => {
		const { toSavings, toCard, toLoan, toPea, refused } = await household();
		await sendOwn("PATCH", `/api/transfers/${toCard.transfer}`, { notes: "Carte de mars" });
		await sendOwn("POST", `/api/transfers/${toLoan.transfer}/confirm`);
		await sendOwn("POST", `/api/transfers/${toPea.transfer}/confirm`);

		const archive = await exported();
		const kinds = new Map(archive.of("Transaction").map((row) => [row["id"], row["kind"]]));
		const transfers = new Map(archive.of("Transfer").map((row) => [row["id"], row]));

		expect(
			[toSavings, toCard, toLoan, toPea].map((pair) => [
				kinds.get(pair.outflow),
				kinds.get(pair.inflow),
			]),
		).toEqual([
			// Still a proposal: Sure's sides keep `standard` until `Transfer#confirm!`.
			["standard", "standard"],
			["cc_payment", "funds_movement"],
			["loan_payment", "funds_movement"],
			["investment_contribution", "funds_movement"],
		]);
		expect(transfers.get(toCard.transfer)).toMatchObject({
			outflow_transaction_id: toCard.outflow,
			inflow_transaction_id: toCard.inflow,
			status: "confirmed",
			// Sure's `Transfer.notes`, the drawer's.
			notes: "Carte de mars",
			archant: { kind: "credit_card_payment" },
		});
		expect(transfers.get(toSavings.transfer)).toMatchObject({ status: "pending", notes: null });
		expect(kinds.get(refused.outflow)).toBe("standard");
		expect(archive.of("RejectedTransfer")).toEqual([
			expect.objectContaining({
				outflow_transaction_id: refused.outflow,
				inflow_transaction_id: refused.inflow,
			}),
		]);
	});

	it("writes a recurring band in Sure's sign, its minimum below its maximum", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		await database().run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, amount, expected_amount_min, expected_amount_max, expected_amount_avg, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, dedup_scope, created_at, updated_at) values ('r1', ${checking.id}, 'pret', 'PRET', -57122, -57136, -57122, -57129, 'EUR', 7, '2026-09-08', '2026-10-07', 3, '-57129', 0, 0)`,
		);

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.of("RecurringTransaction")).toEqual([
			expect.objectContaining({
				amount: "571.22",
				expected_amount_min: "571.22",
				expected_amount_max: "571.36",
				expected_amount_avg: "571.29",
				status: "suggested",
				dedup_scope: "-57129",
			}),
		]);
	});

	it("writes a bill paid from any account with Sure's null account", async () => {
		await ownDatabase();
		await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		await database().run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, name, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, status, manual, dedup_scope, created_at, updated_at) values ('r1', null, 'edf', 'EDF', 'EDF', -4500, 'EUR', 5, '2026-10-05', '2026-10-05', 0, 'active', 1, '-4500', 0, 0)`,
		);

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.of("RecurringTransaction")).toEqual([
			expect.objectContaining({ id: "r1", account_id: null }),
		]);
	});

	it("writes a recurring transfer as Sure's line, a bill Sure's importer accepts", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		const loan = await openOwn({ ...mortgage, openingDate: "2026-04-01" });
		await database().run(
			sql`insert into recurring_transactions (id, account_id, destination_account_id, label, name, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, status, manual, bill_type, created_at, updated_at) values ('r1', ${checking.id}, ${loan.id}, 'ECHEANCE PRET', 'Remboursement vers Prêt immobilier', -80000, 'EUR', 5, '2026-09-05', '2026-10-05', 1, 'active', 1, 'transfer', 0, 0)`,
		);

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.of("RecurringTransaction")).toEqual([
			expect.objectContaining({
				id: "r1",
				account_id: checking.id,
				merchant_id: null,
				name: "Remboursement vers Prêt immobilier",
				amount: "800.00",
				bill_type: "bill",
				archant: { destination_account_id: loan.id, bill_type: "transfer" },
			}),
		]);
	});

	it("writes a bill's fields and its rules as Sure's lines", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "2026-04-01" });
		await database().run(
			sql`insert into categories (id, name, color, icon, created_at, updated_at) values ('eau', 'Eau', '#e99537', 'tag', 0, 0)`,
		);
		await database().run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, name, amount, currency, expected_day_of_month, anchor_date, last_occurrence_date, next_expected_date, occurrence_count, status, manual, bill_type, category_id, autopay, notes, payment_url, end_after_count, schedule_pinned_at, dedup_scope, created_at, updated_at) values ('r1', ${checking.id}, 'eau', 'PRLV EAU', 'Eau', -8420, 'EUR', 10, '2026-07-10', '2026-07-10', '2026-10-10', 1, 'active', 1, 'installment', 'eau', 1, 'Contrat 4821', 'https://eau.example/payer', 4, ${Date.parse("2026-09-20T08:00:00Z")}, '-8420', 0, 0), ('r2', ${checking.id}, 'edf', 'PRLV EDF', null, -6500, 'EUR', 5, null, '2026-09-05', '2026-10-05', 3, 'suggested', 0, 'bill', null, 0, null, null, null, null, '', 1, 1)`,
		);
		await database().run(
			sql`insert into recurrence_rules (id, recurring_transaction_id, frequency, interval, day_of_month, weekday, month_of_year, position) values ('x2', 'r1', 'weekly', 2, null, 3, null, 1), ('x1', 'r1', 'monthly', 3, 10, null, null, 0), ('x3', 'r2', 'yearly', 1, -1, null, 2, 0)`,
		);

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.of("RecurringTransaction")).toEqual([
			expect.objectContaining({
				id: "r1",
				name: "Eau",
				bill_type: "installment",
				category_id: "eau",
				autopay: true,
				notes: "Contrat 4821",
				payment_url: "https://eau.example/payer",
				anchor_date: "2026-07-10",
				end_mode: "after_count",
				end_after_count: 4,
				matcher_hints: { schedule_pinned_at: "2026-09-20T08:00:00.000Z" },
			}),
			expect.objectContaining({
				id: "r2",
				name: "PRLV EDF",
				bill_type: "bill",
				category_id: null,
				autopay: false,
				payment_url: null,
				anchor_date: null,
				end_mode: "never",
				end_after_count: null,
				matcher_hints: {},
			}),
		]);
		expect(archive.of("RecurrenceRule")).toEqual([
			{
				id: "x1",
				recurring_transaction_id: "r1",
				frequency: "monthly",
				interval: 3,
				day_of_month: 10,
				weekday: null,
				weekday_ordinal: null,
				month_of_year: null,
				position: 0,
			},
			expect.objectContaining({ id: "x2", frequency: "weekly", weekday: 3, position: 1 }),
			expect.objectContaining({
				id: "x3",
				frequency: "yearly",
				day_of_month: -1,
				month_of_year: 2,
			}),
		]);
	});

	it("writes occurrences, payments, price changes and rejections as Sure's lines, after the transactions", async () => {
		const { recurring, bread } = await household();
		await database().run(
			sql`update recurring_transactions set name_aliases = '["NETFLIX.COM"]', learned_tolerance = 80 where id = ${recurring.netflix}`,
		);

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(
			archive.of("RecurringTransaction").find((row) => row["id"] === recurring.netflix),
		).toMatchObject({ matcher_hints: { name_aliases: ["NETFLIX.COM"], learned_tolerance_pct: 8 } });
		const occurrences = archive.of("RecurringOccurrence");
		const paid = occurrences.find(
			(row) => row["recurring_transaction_id"] === recurring.netflix && row["status"] === "paid",
		);
		expect(paid).toEqual({
			id: paid?.["id"],
			recurring_transaction_id: recurring.netflix,
			original_due_on: "2026-09-08",
			due_on: "2026-09-08",
			currency: "EUR",
			expected_amount: "13.49",
			status: "paid",
			snoozed_until: null,
			closed_at: "2026-09-21T10:00:00.000Z",
			closed_source: "auto",
			notes: null,
		});
		expect(occurrences).toContainEqual(
			expect.objectContaining({
				recurring_transaction_id: recurring.netflix,
				due_on: "2026-10-08",
				expected_amount: null,
				status: "scheduled",
				closed_at: null,
			}),
		);
		expect(archive.of("RecurringAllocation")).toContainEqual({
			id: archive
				.of("RecurringAllocation")
				.find((row) => row["transaction_id"] === recurring.subscription)?.["id"],
			recurring_occurrence_id: paid?.["id"],
			transaction_id: recurring.subscription,
			allocated_amount: "13.49",
			currency: "EUR",
			source_amount: "13.49",
			source_currency: "EUR",
			state: "confirmed",
			source: "auto_matched",
			match_confidence: "0.9500",
			match_signals: { name: 0.35, amount: 0.3, date: 0.2, account: 0.1 },
			paid_on: "2026-09-08",
		});
		expect(archive.of("RecurringPriceChange")).toEqual([
			{
				id: "price",
				recurring_transaction_id: recurring.netflix,
				effective_on: "2026-09-08",
				previous_amount: "12.99",
				new_amount: "13.49",
				currency: "EUR",
				source: "detected",
				transaction_id: recurring.subscription,
			},
		]);
		expect(archive.of("RecurringMatchRejection")).toEqual([
			{ id: "refused", recurring_transaction_id: recurring.netflix, transaction_id: bread },
		]);
		const types = archive.lines.map((row) => row.type);
		expect(types.lastIndexOf("Transaction")).toBeLessThan(types.indexOf("RecurringOccurrence"));
	});

	it("names no transaction too old for Sure on a payment, a price change or a rejection", async () => {
		await ownDatabase();
		const checking = await openOwn({ name: "Compte joint", openingDate: "1990-01-01" });
		const old = await postOwn(checking.id, { date: "1990-02-05", label: "PRLV", amount: "-10" });
		await database().run(
			sql`insert into recurring_transactions (id, account_id, label_key, label, amount, currency, expected_day_of_month, last_occurrence_date, next_expected_date, occurrence_count, status, created_at, updated_at) values ('r1', ${checking.id}, 'prlv', 'PRLV', -1000, 'EUR', 5, '1990-02-05', '1990-03-05', 1, 'active', 0, 0)`,
		);
		await database().run(
			sql`insert into recurring_occurrences (id, recurring_transaction_id, original_due_on, due_on, currency, expected_amount, status, closed_at, closed_source, created_at, updated_at) values ('o1', 'r1', '1990-02-05', '1990-02-05', 'EUR', 1000, 'paid', 0, 'user', 0, 0)`,
		);
		await database().run(
			sql`insert into recurring_allocations (id, recurring_occurrence_id, entry_id, allocated_amount, state, source, paid_on, created_at, updated_at) values ('p1', 'o1', ${old}, 1000, 'confirmed', 'user_confirmed', '1990-02-05', 0, 0), ('p2', 'o1', null, 1, 'confirmed', 'user_created', '1990-02-06', 1, 1)`,
		);
		await database().run(
			sql`insert into recurring_price_changes (id, recurring_transaction_id, effective_on, previous_amount, new_amount, currency, entry_id, created_at, updated_at) values ('c1', 'r1', '1990-02-05', 900, 1000, 'EUR', ${old}, 0, 0)`,
		);
		await database().run(
			sql`insert into recurring_match_rejections (id, recurring_transaction_id, entry_id, created_at, updated_at) values ('j1', 'r1', ${old}, 0, 0)`,
		);

		const archive = await exported();

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.of("RecurringAllocation")).toEqual([
			expect.objectContaining({ id: "p1", transaction_id: null, match_confidence: null }),
			expect.objectContaining({
				id: "p2",
				transaction_id: null,
				source_amount: null,
				source_currency: null,
				match_signals: {},
			}),
		]);
		expect(archive.of("RecurringPriceChange")).toEqual([
			expect.objectContaining({ id: "c1", transaction_id: null }),
		]);
		expect(archive.of("RecurringMatchRejection")).toEqual([
			{ id: "j1", recurring_transaction_id: "r1", transaction_id: null },
		]);
	});

	it("maps recurring patterns, categories and budgets", async () => {
		const { food, bakery, baker } = await household();

		const archive = await exported();

		// Created in the same millisecond: the id orders them.
		expect(
			archive
				.of("RecurringTransaction")
				.toSorted((a, b) => String(a["name"]).localeCompare(String(b["name"]))),
		).toEqual([
			expect.objectContaining({
				name: "LOYER",
				amount: "900.00",
				status: "inactive",
			}),
			expect.objectContaining({
				name: "NETFLIX",
				amount: "13.49",
				expected_amount_min: "13.49",
				expected_amount_max: "13.49",
				expected_amount_avg: "13.49",
				status: "active",
				manual: true,
				dedup_scope: "",
			}),
		]);
		expect(archive.of("RecurringTransaction").every((entry) => !("archant" in entry))).toBe(true);
		expect(archive.of("Category")).toContainEqual(
			expect.objectContaining({
				id: bakery,
				parent_id: food,
				lucide_icon: "tag",
			}),
		);
		expect(archive.of("Category").every((entry) => !("classification" in entry))).toBe(true);
		expect(archive.csv("categories.csv")).toContainEqual([
			"Boulangerie",
			"#e99537",
			"Alimentation",
			"tag",
		]);
		expect(archive.of("Merchant")).toEqual([
			expect.objectContaining({
				id: baker,
				name: "Boulanger du coin",
				color: "#c44fe9",
				website_url: "boulanger.test",
			}),
		]);
		expect(archive.csv("merchants.csv")).toEqual([
			["name", "color", "website_url"],
			["Boulanger du coin", "#c44fe9", "boulanger.test"],
		]);
		expect(archive.of("Budget")).toEqual([
			expect.objectContaining({
				start_date: "2026-08-01",
				end_date: "2026-08-31",
				budgeted_spending: "1000.00",
				expected_income: "2500.00",
				currency: "EUR",
			}),
			expect.objectContaining({ start_date: "2026-09-01", end_date: "2026-09-30" }),
		]);
		expect(archive.of("BudgetCategory")).toEqual([
			expect.objectContaining({
				category_id: food,
				budgeted_spending: "300.00",
				rollover_enabled: true,
				rolled_over_amount: "0.00",
			}),
			expect.objectContaining({
				category_id: food,
				budgeted_spending: "0.00",
				rollover_enabled: true,
				rolled_over_amount: "300.00",
			}),
		]);
	});

	it("writes goals and their links to goals.ndjson, outside the lines Sure's preflight reads", async () => {
		const { ids, food, toSavings } = await household();
		// Confirmed, the move to savings is no expense of September (Sure's `d55eac220`).
		await sendOwn("POST", `/api/transfers/${toSavings.transfer}/confirm`);
		const holiday = await goalOf({
			name: "Vacances",
			targetAmount: "2 000,50",
			targetDate: "2027-06-30",
			notes: "Grèce",
			accounts: [
				{ accountId: ids.savings, allocatedAmount: "" },
				{ accountId: ids.pea, allocatedAmount: "150" },
			],
		});
		// A second later, so the archive's order by creation is the test's.
		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		const car = await goalOf({
			name: "Voiture",
			progressBasis: "contributions",
			targetAmount: "8 000",
			accounts: [{ accountId: ids.pea, allocatedAmount: "" }],
		});
		await sendOwn("POST", `/api/goals/${car}/complete`);
		vi.setSystemTime(new Date("2026-09-21T10:00:02Z"));
		// August's 400 beside September's 1 489,40: a median of 944,70, three
		// months of it 2 834,10.
		const groceries = await postOwn(ids.checking, {
			date: "2026-08-10",
			label: "Courses",
			amount: "-400",
		});
		await sendOwn("PATCH", `/api/transactions/${groceries}`, { categoryId: food });
		const reserve = await goalOf({
			name: "Urgences",
			kind: "maintained",
			targetMode: "months_of_expenses",
			targetMonths: "3",
			targetAmount: "",
			accounts: [{ accountId: ids.checking, allocatedAmount: "" }],
		});
		// Later spending in the same month leaves both the goal and its export as stored.
		await refreshReserveTargets({ db: database(), timeZone: "Europe/Paris" });
		await postOwn(ids.checking, { date: "2026-07-10", label: "Courses", amount: "-1 000" });
		const read = z
			.object({ data: z.object({ targetAmount: z.number() }) })
			.parse(await sendOwn("GET", `/api/goals/${reserve}`));

		expect(read.data.targetAmount).toBe(283_410);

		const archive = await exported();
		const goals = (archive.text["goals.ndjson"] ?? "")
			.split("\n")
			.filter((row) => row !== "")
			.map((row): Line => line.parse(JSON.parse(row)));

		expect(surePreflight(archive.ndjson)).toEqual([]);
		expect(archive.lines.filter((row) => row.type.startsWith("Goal"))).toEqual([]);
		expect(goals[0]).toEqual({
			type: "Goal",
			data: {
				id: holiday,
				name: "Vacances",
				target_amount: "2000.50",
				currency: "EUR",
				target_date: "2027-06-30",
				color: "#27a644",
				icon: "piggy-bank",
				notes: "Grèce",
				state: "active",
				kind: "one_off",
				progress_basis: "balance",
				target_mode: "fixed",
				target_months: null,
				consumed_amount: "0.00",
				completed_amount: null,
				completed_at: null,
				created_at: "2026-09-21T10:00:00.000Z",
				updated_at: "2026-09-21T10:00:00.000Z",
			},
		});
		expect(goals[1]).toMatchObject({
			type: "Goal",
			data: {
				id: car,
				progress_basis: "contributions",
				target_amount: "8000.00",
				target_date: null,
				notes: null,
				state: "completed",
				// The PEA's 1 200, less the 150 the holiday takes first.
				completed_amount: "1050.00",
				completed_at: "2026-09-21T10:00:01.000Z",
			},
		});
		expect(goals[2]).toMatchObject({
			type: "Goal",
			data: {
				id: reserve,
				target_amount: "2834.10",
				kind: "maintained",
				target_mode: "months_of_expenses",
				target_months: 3,
			},
		});
		expect(goals.slice(3)).toEqual(
			[
				...[
					{ goal_id: holiday, account_id: ids.savings, allocated_amount: null },
					{ goal_id: holiday, account_id: ids.pea, allocated_amount: "150.00" },
				].toSorted((a, b) => a.account_id.localeCompare(b.account_id)),
				{ goal_id: car, account_id: ids.pea, allocated_amount: null },
				{ goal_id: reserve, account_id: ids.checking, allocated_amount: null },
			].map((data) => ({ type: "GoalAccount", data })),
		);
		expect(archive.log[0]).toMatchObject({ Goal: 3, GoalAccount: 4 });
	});

	it("writes rule operands as names with a value_ref, and keeps a replacement under archant", async () => {
		const { ids, bakery, baker, trip, odd, rules } = await household();

		const archive = await exported();
		const written = new Map(archive.of("Rule").map((row) => [row["id"], row]));

		expect(written.get(rules.categorise)).toMatchObject({
			name: "Boulangerie",
			resource_type: "transaction",
			active: true,
			effective_date: null,
			conditions: [
				{ condition_type: "transaction_name", operator: "like", value: "BOULANGERIE" },
				{
					condition_type: "compound",
					operator: "or",
					value: null,
					sub_conditions: [
						{ condition_type: "transaction_amount", operator: ">", value: "10.50" },
						{ condition_type: "transaction_category", operator: "is_null", value: null },
						{ condition_type: "transaction_notes", operator: "not_like", value: "remboursé" },
						{ condition_type: "transaction_merchant", operator: "is_not_null", value: null },
					],
				},
			],
			actions: [
				{
					action_type: "set_transaction_category",
					value: "Boulangerie",
					value_ref: { type: "Category", id: bakery, name: "Boulangerie" },
				},
				{
					action_type: "set_transaction_merchant",
					value: "Boulanger du coin",
					value_ref: { type: "Merchant", id: baker, name: "Boulanger du coin" },
				},
				{
					action_type: "set_transaction_tags",
					value: '"Voyage, été",A\\B|C',
					value_ref: [
						{ type: "Tag", id: trip, name: "Voyage, été" },
						{ type: "Tag", id: odd, name: "A\\B|C" },
					],
				},
				{ action_type: "set_investment_activity_label", value: "Dividend" },
			],
			archant: {
				actions: [{ action_type: "replace_in_transaction_name", value: "^CB ", replacement: "" }],
			},
		});
		expect(written.get(rules.transfer)).toMatchObject({
			name: null,
			conditions: [
				{
					condition_type: "transaction_tag",
					value: "A\\B|C",
					value_ref: { type: "Tag", id: odd, name: "A\\B|C" },
				},
				{
					condition_type: "transaction_merchant",
					value: "Boulanger du coin",
					value_ref: { type: "Merchant", id: baker, name: "Boulanger du coin" },
				},
			],
			actions: [{ action_type: "set_as_transfer_or_payment", value: ids.savings }],
			archant: { actions: [] },
		});
		expect(archive.csv("rules.csv")).toContainEqual([
			"Boulangerie",
			"transaction",
			"true",
			"",
			JSON.stringify(written.get(rules.categorise)?.["conditions"]),
			JSON.stringify(written.get(rules.categorise)?.["actions"]),
		]);
	});

	it("leaves a rule that only replaces in the label out of Sure's files", async () => {
		const { rules } = await household();

		const archive = await exported();

		expect(new Set(archive.of("Rule").map((row) => row["id"]))).toEqual(
			new Set([rules.categorise, rules.transfer]),
		);
		expect(archive.text["rules.csv"]).not.toContain("Nettoyage");
		expect(archive.csv("rules.csv")).toHaveLength(3);
	});

	it("writes what the budget page reads as rolled over, never a stale stored carry", async () => {
		await ownDatabase();
		const checking = await openOwn({ openingDate: "2026-04-01", openingBalance: "10 000,00" });
		const gift = await ownCategory("Cadeaux");
		await sendOwn("PUT", "/api/budgets/2026-06", {
			budgetedSpending: "1 000",
			expectedIncome: "0",
		});
		await sendOwn("PUT", `/api/budgets/2026-06/categories/${gift}`, { budgetedSpending: "100" });
		await sendOwn("PUT", `/api/budgets/2026-06/categories/${gift}/rollover`, {
			rolloverEnabled: true,
		});
		const spent = await postOwn(checking.id, {
			date: "2026-06-10",
			label: "Cadeau",
			amount: "-30,00",
		});
		await sendOwn("PATCH", `/api/transactions/${spent}`, { categoryId: gift });
		await sendOwn("PUT", "/api/budgets/2026-07", {
			budgetedSpending: "1 000",
			expectedIncome: "0",
		});
		const withdrawal = await postOwn(checking.id, {
			date: "2026-06-12",
			label: "Retrait",
			amount: "-30,00",
		});
		await sendOwn("PATCH", `/api/transactions/${withdrawal}`, { categoryId: gift });

		const page = z
			.object({
				data: z.object({
					categories: z.array(z.object({ categoryId: z.string(), rolledOver: z.number() })),
				}),
			})
			.parse((await ownRequest("GET", "/api/budgets/2026-07")).body)
			.data.categories.find((row) => row.categoryId === gift);
		const stored = await database().all<{ carried: number }>(
			sql`select rolled_over_amount as carried from budget_categories join budgets on budgets.id = budget_id where month = '2026-07'`,
		);
		const archive = await exported();
		const july = archive
			.of("BudgetCategory")
			.find((row) => row["category_id"] === gift && row["budgeted_spending"] === "0.00");

		expect(page?.rolledOver).toBe(4_000);
		expect(stored).toEqual([{ carried: 7_000 }]);
		expect(july?.["rolled_over_amount"]).toBe("40.00");
	});

	it("holds no secret, key, hash, entry key, session or file content", async () => {
		await ownDatabase();
		const db = database();
		const checking = await openOwn();
		const form = new FormData();
		form.append("file", new File([await creditAgricole()], "releve.ofx"));
		const upload = await buildApp(db).request(`/api/accounts/${checking.id}/imports`, {
			method: "POST",
			body: form,
		});
		const preview = z
			.object({ data: z.object({ id: z.string() }) })
			.parse(await upload.json()).data;
		await sendOwn("POST", `/api/imports/${preview.id}/confirm`);
		await db.run(
			sql`insert into bank_connections (id, connector, institution_name, country, status, session_id, created_at, updated_at) values ('connection-1', 'enable-banking', 'Banque Test', 'FR', 'active', 'secret-session-id', 0, 0)`,
		);
		await db.run(
			sql`insert into bank_accounts (id, bank_connection_id, identification_hash, provider_uid, name, iban_last4, currency, created_at, updated_at) values ('bank-account-1', 'connection-1', 'identification-hash-1', 'provider-uid-1', 'Compte', '4321', 'EUR', 0, 0)`,
		);
		await db.run(
			sql`update accounts set bank_account_id = 'bank-account-1' where id = ${checking.id}`,
		);
		await db.run(
			sql`insert into settings (key, value, updated_at) values ('enable_banking_private_key', 'encrypted-private-key', 0)`,
		);
		const secrets = [
			...(await db.all<{ value: string }>(sql`select token as value from sessions`)),
			...(await db.all<{ value: string }>(sql`select key as value from entry_keys`)),
			...(await db.all<{ value: string }>(
				sql`select password as value from auth_accounts where password is not null`,
			)),
			{ value: "secret-session-id" },
			{ value: "identification-hash-1" },
			{ value: "provider-uid-1" },
			{ value: "bank-account-1" },
			{ value: "encrypted-private-key" },
			{ value: "OFXHEADER" },
			{ value: "releve.ofx" },
			{ value: preview.id },
		].map((row) => row.value);

		const archive = await exported();
		const everything = Object.values(archive.text).join("\n");

		expect(secrets.length).toBeGreaterThan(10);
		expect(secrets.filter((secret) => everything.includes(secret))).toEqual([]);
		expect(archive.of("Transaction").length).toBeGreaterThan(0);
	});
});

/** Every libSQL transaction the database opens from now on, as the snapshot opens one. */
function transactionsOpened(db: Database) {
	type Opened = Awaited<ReturnType<Database["$client"]["transaction"]>>;
	const opened: Opened[] = [];
	const original = db.$client.transaction.bind(db.$client);

	vi.spyOn(db.$client, "transaction").mockImplementation(
		async (...mode: Parameters<typeof original>) => {
			const transaction = await original(...mode);
			opened.push(transaction);

			return transaction;
		},
	);

	return opened;
}

/** Reads `reader` to its end, one chunk after the other. */
async function readToEnd(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	const { done } = await reader.read();

	if (!done) {
		await readToEnd(reader);
	}
}

describe("the stream", () => {
	it("closes its snapshot when the client goes mid-way, and logs it", async () => {
		await household();
		const db = database();
		const opened = transactionsOpened(db);
		const log: string[] = [];
		const archive = exportArchive({
			db,
			timeZone: "Europe/Paris",
			logger: createLogger("info", { write: (text: string) => log.push(text) }),
		});
		const reader = archive.body.getReader();

		const first = await reader.read();
		await reader.cancel();

		expect(first.value?.slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
		expect(opened).toHaveLength(1);
		expect(opened[0]?.closed).toBe(true);
		expect(JSON.parse(log[0] ?? "{}")).toMatchObject({ msg: "export cancelled" });
	});

	it("opens nothing for a body never read", async () => {
		await ownDatabase();
		const opened = transactionsOpened(database());

		const archive = exportArchive({
			db: database(),
			timeZone: "Europe/Paris",
			logger: createLogger("silent"),
		});
		// A macrotask: a stream that pulls ahead would have opened its snapshot by then.
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(opened).toHaveLength(0);
		await archive.body.cancel();
	});

	it("gives its snapshot back when the client stops reading, and errors the stream", async () => {
		await ownDatabase();
		const db = database();
		const opened = transactionsOpened(db);
		const archive = exportArchive({ db, timeZone: "Europe/Paris", logger: createLogger("silent") });
		const reader = archive.body.getReader();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

		try {
			await reader.read();
			vi.advanceTimersByTime(EXPORT_IDLE_MS);
			const next = expect(reader.read()).rejects.toThrow("nothing read for too long");
			// The generator's `finally` runs on the next turns of the event loop.
			await new Promise((resolve) => setImmediate(resolve));

			await next;
			expect(opened).toHaveLength(1);
			expect(opened[0]?.closed).toBe(true);
		} finally {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date("2026-09-21T10:00:00Z"));
		}
	});

	it("errors the stream on a failed read, closes its snapshot and logs the error's name only", async () => {
		await household();
		const db = database();
		const opened = transactionsOpened(db);
		const log: string[] = [];
		const archive = exportArchive({
			db,
			timeZone: "Europe/Paris",
			logger: createLogger("info", { write: (text: string) => log.push(text) }),
		});
		const reader = archive.body.getReader();
		await reader.read();
		const transaction = opened[0];

		if (transaction === undefined) {
			throw new Error("No snapshot was opened.");
		}

		vi.spyOn(transaction, "execute").mockRejectedValue(new RangeError("Compte joint 42.90"));
		const reads = readToEnd(reader);

		// Drizzle wraps the driver's error, its message holding the query.
		// Neutral: the server prints a stream's error, and Drizzle's holds the query.
		await expect(reads).rejects.toThrow(/^The export stopped\.$/u);
		expect(transaction.closed).toBe(true);
		expect(log).toHaveLength(1);
		expect(JSON.parse(log[0] ?? "{}")).toMatchObject({
			level: 50,
			msg: "export failed",
			error: "Error",
		});
		expect(log.join("")).not.toContain("42.90");
	});
});
