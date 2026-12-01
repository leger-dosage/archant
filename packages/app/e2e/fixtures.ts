import type { APIRequestContext, APIResponse, Locator, Page } from "@playwright/test";

import { test as base, expect } from "@playwright/test";
import { randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

import type {
	LoanDetailsInput,
	PropertyDetailsInput,
	VehicleDetailsInput,
} from "@archant/api/schemas/accounts";
import type { DashboardLayoutInput } from "@archant/api/schemas/dashboard-layout";
import type { ReportsLayoutInput } from "@archant/api/schemas/reports";
import type { AccountOrder } from "@archant/data/account-orders";
import type { CategoryIcon } from "@archant/data/category-presets";
import {
	DASHBOARD_SECTION_LAYOUTS,
	DEFAULT_DASHBOARD_ORDER,
	DEFAULT_HEIGHT_PRESET,
	perSection,
} from "@archant/data/dashboard-sections";
import type { GoalEvent, GoalKind, GoalTargetMode } from "@archant/data/goals";
import { formatMoney, toMinorUnits } from "@archant/data/money";
import type { SurePeriod } from "@archant/data/periods";
import { DEFAULT_PERIOD } from "@archant/data/periods";
import {
	DEFAULT_BIGGEST_EXPENSES_LIMIT,
	DEFAULT_REPORTS_ORDER,
} from "@archant/data/reports-sections";
import type { CsvMapping } from "@archant/data/schema/imports";
import type { UserRole } from "@archant/data/user-roles";

import { ACCOUNT_KINDS } from "../src/lib/account-kinds.ts";
import { OPENID_ORIGIN_FILE } from "./fake-openid-connect.ts";
import { PORT, TIME_ZONE, WEB_URL } from "./settings.ts";

export { expect };

type AccountKind = (typeof ACCOUNT_KINDS)[number]["id"];

export type OpenAccountOptions = {
	name?: string;
	kind?: AccountKind;
	/** As typed in the form: `1 234,56`. */
	openingBalance?: string;
	openingDate?: string;
	/** ISO 4217; EUR by default. */
	currency?: string;
	/** A loan's, a property's or a vehicle's details, as typed in the form. */
	details?: LoanDetailsInput | PropertyDetailsInput | VehicleDetailsInput;
};

export type Created = { id: string; name: string };

export type CreateCategoryOptions = {
	name?: string;
	color?: string;
	icon?: CategoryIcon;
	parentId?: string | null;
};

// `request` carries the session cookie from the storage state, but no
// `Origin`: a browser adds one itself, and the API's `csrf()` refuses a form
// post, or a bodiless one, without it.
const sameOrigin = { origin: WEB_URL };

const createdBody = z.object({ data: z.object({ id: z.string() }) });

const invitationBody = z.object({ data: z.object({ id: z.string(), url: z.string() }) });

const linkedBody = z.object({
	data: z.object({ transfer: z.object({ id: z.string() }).nullable() }),
});

const splitBody = z.object({
	data: z.object({ children: z.array(z.object({ id: z.string() })) }),
});

const currentBody = z.object({
	data: z.object({ record: z.object({ currentOccurrence: z.object({ id: z.string() }) }) }),
});

const accountListBody = z.object({
	data: z.object({
		groups: z.array(z.object({ classification: z.string(), total: z.number() })),
	}),
});

const netWorthBody = z.object({
	data: z.object({
		netWorth: z.number(),
		assets: z.number(),
		liabilities: z.number(),
		points: z.array(z.object({ date: z.string(), balance: z.number() })),
		change: z.object({ amount: z.number(), percent: z.number().nullable() }).nullable(),
		leftOut: z.array(z.object({ id: z.string(), name: z.string(), currency: z.string() })),
	}),
});

/** A name no other test uses, so each test finds its own rows. */
export function uniqueName(prefix: string): string {
	return `${prefix} ${randomUUID().slice(0, 8)}`;
}

/** The calendar day `days` before today in the suite's time zone, as `YYYY-MM-DD`. */
export function daysAgo(days: number): string {
	// `en-CA` formats a date as `YYYY-MM-DD`.
	const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(new Date());
	const date = new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000);

	return date.toISOString().slice(0, 10);
}

/** `2026-09-15` as `15/09/2026`, as a user types it in a date field. */
export function typed(iso: string): string {
	const [year, month, day] = iso.split("-");

	return `${day}/${month}/${year}`;
}

/** An amount in euros as the interface shows it, from minor units. */
export function euros(amount: number): string {
	return formatMoney({ amount: toMinorUnits(amount), currency: "EUR" });
}

/**
 * The « … » menu beside an account page's title, Sure's `accounts/show/_menu`.
 * Each row of « Comptes » carries a menu of the same name: right after a click
 * on that row, while the account page's code still loads, a page-wide locator
 * opened the row's menu, and the page then unmounted it under the next click
 * (CI run 46581521389). Scoped to the page header, it resolves on the account
 * page only.
 */
export const accountMenu = (page: Page, name: string) =>
	page
		.locator('[data-slot="page-header"]')
		.getByRole("button", { name: `Actions du compte ${name}`, exact: true });

/** `#rrggbb` as the browser computes it. */
export const rgb = (hex: string) =>
	`rgb(${[1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16)).join(", ")})`;

/** A line of an OFX statement built by `sgml`, dated `daysAgo` days before today. */
export type Line = { daysAgo: number; amount: string; label: string; fitid: string };

/** The trigger of Sure's period menu inside `scope`, named after the period it shows. */
export const periodPicker = (scope: Page | Locator) =>
	scope.getByRole("button", { name: /^Période : /u });

/**
 * Opens the period menu inside `scope` and picks `label`, as « 90J ». An
 * administrator's pick is saved: it waits for that save's answer, so a test
 * restoring the saved period afterwards is never overtaken by it. A guest's
 * sends nothing, so `saved` is false.
 */
export async function pickPeriod(
	page: Page,
	scope: Page | Locator,
	label: string,
	{ saved = true }: { saved?: boolean } = {},
) {
	const save = saved
		? page.waitForResponse(
				(response) =>
					response.url().endsWith("/api/preferences") && response.request().method() === "PATCH",
			)
		: undefined;
	await periodPicker(scope).click();
	await page.getByRole("menuitemradio", { name: label, exact: true }).click();
	await expect(page.getByRole("menu")).toBeHidden();
	await save;
}

export const ofxDate = (days: number) => daysAgo(days).replaceAll("-", "");

export type SgmlOptions = {
	/** `LEDGERBAL`, signed as the bank prints it; none when absent. */
	ledger?: { amount: string; daysAgo: number };
	/** A credit card statement, `CCSTMTRS`, rather than a bank one. */
	card?: boolean;
};

/** An OFX 1.x SGML statement: unclosed leaves, an empty MEMO, decimal commas. */
export function sgml(lines: Line[], options: SgmlOptions = {}): Buffer {
	const transactions = lines.map((line) =>
		[
			"<STMTTRN>",
			"<TRNTYPE>OTHER",
			`<DTPOSTED>${ofxDate(line.daysAgo)}`,
			`<TRNAMT>${line.amount}`,
			`<FITID>${line.fitid}`,
			`<NAME>${line.label}`,
			"<MEMO>",
			"</STMTTRN>",
		].join("\r\n"),
	);
	const text = [
		"OFXHEADER:100",
		"DATA:OFXSGML",
		"VERSION:102",
		"CHARSET:1252",
		"",
		"<OFX>",
		options.card === true
			? "<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>"
			: "<BANKMSGSRSV1><STMTTRNRS><STMTRS>",
		"<CURDEF>EUR",
		"<BANKTRANLIST>",
		...transactions,
		"</BANKTRANLIST>",
		...(options.ledger === undefined
			? []
			: [
					"<LEDGERBAL>",
					`<BALAMT>${options.ledger.amount}`,
					`<DTASOF>${ofxDate(options.ledger.daysAgo)}`,
					"</LEDGERBAL>",
				]),
		options.card === true
			? "</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>"
			: "</STMTRS></STMTTRNRS></BANKMSGSRSV1>",
		"</OFX>",
	].join("\r\n");

	return Buffer.from(text, "latin1");
}

async function created(response: APIResponse): Promise<string> {
	expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);

	return createdBody.parse(await response.json()).data.id;
}

export function apiHelpers(request: APIRequestContext) {
	async function addTransaction(
		accountId: string,
		input: { date: string; label: string; amount: string; notes?: string },
	): Promise<string> {
		return created(await request.post(`/api/accounts/${accountId}/transactions`, { data: input }));
	}

	/** The id of the transfer `transactionId` sits in; fails the test when it sits in none. */
	async function transferIdOf(transactionId: string): Promise<string> {
		// An empty patch answers the row as it is, its transfer included.
		const row = await request.patch(`/api/transactions/${transactionId}`, { data: {} });

		expect(row.ok(), `${row.url()} answered ${await row.text()}`).toBe(true);
		const { data } = linkedBody.parse(await row.json());

		expect(data.transfer, `${transactionId} is in no transfer`).not.toBeNull();

		return data.transfer?.id ?? "";
	}

	return {
		async openAccount(options: OpenAccountOptions = {}): Promise<Created> {
			const name = options.name ?? uniqueName("Compte");
			const kindId = options.kind ?? "checking";
			const kind = ACCOUNT_KINDS.find((candidate) => candidate.id === kindId);

			if (kind === undefined) {
				throw new Error(`Unknown account kind ${kindId}`);
			}

			const response = await request.post("/api/accounts", {
				data: {
					name,
					type: kind.type,
					subtype: kind.subtype,
					currency: options.currency ?? "EUR",
					openingBalance: options.openingBalance ?? "1 000,00",
					openingDate: options.openingDate ?? daysAgo(30),
					...(options.details === undefined ? {} : { details: options.details }),
				},
			});

			return { id: await created(response), name };
		},

		addTransaction,

		/**
		 * One transaction of `-1` on each of the `count` days before today,
		 * labelled `<prefix> 01` for yesterday onwards: one per day, so the list's
		 * order never depends on creation time.
		 */
		async addDailyTransactions(accountId: string, count: number, prefix: string) {
			// One after the other: each is an `immediate` ledger transaction, and
			// dozens queued at once on SQLite's busy timeout can fail on a slow runner.
			await Array.from({ length: count }, (_, index) => index + 1).reduce(async (previous, day) => {
				await previous;
				await addTransaction(accountId, {
					date: daysAgo(day),
					label: `${prefix} ${String(day).padStart(2, "0")}`,
					amount: "-1",
				});
			}, Promise.resolve());
		},

		/** Marks a transaction « Exclue des rapports », as the sheet's switch does. */
		async excludeTransaction(id: string) {
			const response = await request.patch(`/api/transactions/${id}`, {
				data: { excluded: true },
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Turns on « Exclure des rapports », as the account's settings do. */
		async excludeAccount(id: string) {
			const response = await request.patch(`/api/accounts/${id}`, {
				data: { excludedFromReports: true },
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Turns « Compte actif » off, as the account's settings do. */
		async deactivateAccount(id: string) {
			const response = await request.patch(`/api/accounts/${id}`, { data: { active: false } });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		async recordSnapshot(accountId: string, input: { date: string; balance: string }) {
			return created(await request.post(`/api/accounts/${accountId}/snapshots`, { data: input }));
		},

		/**
		 * Records a trade on an investment account, as « Ajouter un ordre »
		 * does: a buy by default, a sale, or a dividend or interest of `amount`,
		 * `security` `null` for cash.
		 */
		async recordTrade(
			accountId: string,
			input:
				| {
						side?: "buy" | "sell";
						security: Record<string, unknown>;
						date: string;
						quantity: string;
						price: string;
						fee?: string;
				  }
				| {
						side: "dividend" | "interest";
						security: Record<string, unknown> | null;
						date: string;
						amount: string;
				  },
		): Promise<string> {
			return created(
				await request.post(`/api/accounts/${accountId}/trades`, {
					data: "amount" in input ? input : { side: "buy", fee: "0", ...input },
				}),
			);
		},

		/**
		 * Uploads a file and confirms its preview unchanged, as « Importer »
		 * does; a CSV file is read with `csv` first. Returns the import's id.
		 */
		async importFile(
			accountId: string,
			buffer: Buffer,
			name = "releve.ofx",
			csv?: CsvMapping,
		): Promise<string> {
			const mimeType = csv === undefined ? "application/x-ofx" : "text/csv";
			const id = await created(
				await request.post(`/api/accounts/${accountId}/imports`, {
					headers: sameOrigin,
					multipart: { file: { name, mimeType, buffer } },
				}),
			);

			if (csv !== undefined) {
				const mapped = await request.post(`/api/imports/${id}/preview`, {
					headers: sameOrigin,
					data: { csv },
				});

				expect(mapped.ok(), `${mapped.url()} answered ${await mapped.text()}`).toBe(true);
			}

			const response = await request.post(`/api/imports/${id}/confirm`, { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);

			return id;
		},

		async createCategory(options: CreateCategoryOptions = {}): Promise<Created> {
			const name = options.name ?? uniqueName("Catégorie");
			const response = await request.post("/api/categories", {
				data: {
					name,
					color: options.color ?? "#e99537",
					icon: options.icon ?? "tag",
					parentId: options.parentId ?? null,
				},
			});

			return { id: await created(response), name };
		},

		/** Puts transactions in a category by hand, as the row's combobox does. */
		async categorise(transactionIds: string[], categoryId: string | null) {
			// One after the other: each is an `immediate` ledger write.
			await transactionIds.reduce(async (previous, id) => {
				await previous;
				const response = await request.patch(`/api/transactions/${id}`, {
					data: { categoryId },
				});

				expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
			}, Promise.resolve());
		},

		/** Clears the administrator's default account; the path's account only has to exist. */
		async clearDefaultAccount(accountId: string) {
			// Bodiless, so it needs the `Origin` a browser would add.
			const response = await request.delete(`/api/accounts/${accountId}/default`, {
				headers: sameOrigin,
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Saves the administrator's account order, one for the whole run: reset it after. */
		async setAccountOrder(defaultAccountOrder: AccountOrder) {
			const response = await request.patch("/api/preferences", { data: { defaultAccountOrder } });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Saves the administrator's chart period, one for the whole run: reset it after. */
		async setDefaultPeriod(defaultPeriod: SurePeriod) {
			const response = await request.patch("/api/preferences", { data: { defaultPeriod } });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/**
		 * Saves one change to the administrator's dashboard layout, one for the
		 * whole run: `resetDashboardLayout` after.
		 */
		async setDashboardLayout(change: DashboardLayoutInput) {
			const response = await request.patch("/api/dashboard/layout", { data: change });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Puts the administrator's dashboard back to Sure's default layout. */
		async resetDashboardLayout() {
			const response = await request.patch("/api/dashboard/layout", {
				data: {
					sectionOrder: [...DEFAULT_DASHBOARD_ORDER],
					collapsedSections: perSection(() => false),
					hiddenSections: perSection(() => false),
					sectionLayout: perSection((key) => ({
						...(DASHBOARD_SECTION_LAYOUTS[key].grow ? { height: DEFAULT_HEIGHT_PRESET } : {}),
						...(DASHBOARD_SECTION_LAYOUTS[key].widthToggle
							? { colSpan: DASHBOARD_SECTION_LAYOUTS[key].colSpan }
							: {}),
					})),
				} satisfies DashboardLayoutInput,
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Puts the administrator's reports page back to Sure's default order, nothing collapsed. */
		async resetReportsLayout() {
			const response = await request.patch("/api/reports/layout", {
				data: {
					sectionOrder: [...DEFAULT_REPORTS_ORDER],
					biggestExpensesLimit: DEFAULT_BIGGEST_EXPENSES_LIMIT,
					collapsedSections: {
						net_worth: false,
						trends_insights: false,
						transactions_breakdown: false,
						investment_performance: false,
						investment_flows: false,
						biggest_expenses: false,
					},
				} satisfies ReportsLayoutInput,
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Saves whether the administrator's lists group split lines, one for the whole run: reset it after. */
		async setSplitGrouped(showSplitGrouped: boolean) {
			const response = await request.patch("/api/preferences", { data: { showSplitGrouped } });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		async createMerchant(name: string = uniqueName("Marchand")): Promise<Created> {
			return { id: await created(await request.post("/api/merchants", { data: { name } })), name };
		},

		async deleteMerchant(id: string) {
			// Bodiless, so it needs the `Origin` a browser would add.
			const response = await request.delete(`/api/merchants/${id}`, { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Links transactions to a merchant by hand, as the row's combobox does. */
		async setMerchant(transactionIds: string[], merchantId: string | null) {
			// One after the other: each is an `immediate` ledger write.
			await transactionIds.reduce(async (previous, id) => {
				await previous;
				const response = await request.patch(`/api/transactions/${id}`, {
					data: { merchantId },
				});

				expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
			}, Promise.resolve());
		},

		/** Invites `email` as the administrator would, and answers the link, shown once. */
		async invite(email: string, role: UserRole = "guest"): Promise<{ id: string; url: string }> {
			const response = await request.post("/api/invitations", { data: { email, role } });

			expect(response.status(), `${response.url()} answered ${await response.text()}`).toBe(201);

			return invitationBody.parse(await response.json()).data;
		},

		async createTag(name: string = uniqueName("Étiquette")): Promise<Created> {
			return { id: await created(await request.post("/api/tags", { data: { name } })), name };
		},

		async deleteTag(id: string) {
			// Bodiless, so it needs the `Origin` a browser would add.
			const response = await request.delete(`/api/tags/${id}`, { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Replaces transactions' tags by hand, as the row's combobox does. */
		async setTags(transactionIds: string[], tagIds: string[]) {
			// One after the other: each is an `immediate` ledger write.
			await transactionIds.reduce(async (previous, id) => {
				await previous;
				const response = await request.patch(`/api/transactions/${id}`, {
					data: { tagIds },
				});

				expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
			}, Promise.resolve());
		},

		/**
		 * Creates a rule with `actions`, enabled as a confirmed one is. Every
		 * rule reaches every later transaction of the shared database, so the
		 * test that creates one deletes it with `deleteRules`.
		 */
		async createRule(input: {
			name?: string;
			applyImmediately?: boolean;
			conditions: { conditionType: string; operator: string; value: string | null }[];
			actions: { actionType: string; value: string | null; replacement?: string }[];
		}): Promise<string> {
			return created(
				await request.post("/api/rules", {
					data: {
						name: input.name ?? null,
						enabled: true,
						applyImmediately: input.applyImmediately,
						conditions: input.conditions,
						actions: input.actions,
					},
				}),
			);
		},

		/**
		 * Applies the rule to existing transactions and enables it, as
		 * « Confirmer les modifications » does, recording one run.
		 */
		async applyRule(ruleId: string) {
			// Bodiless, so it needs the `Origin` a browser would add.
			const response = await request.post(`/api/rules/${ruleId}/apply`, { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/**
		 * Deletes every rule, as « Supprimer toutes les règles », so none
		 * outlives the test that created it. Their runs stay, as they would for
		 * the user, with no rule to point at: a test reads runs by a rule name
		 * or a label of its own.
		 */
		async deleteRules() {
			// Bodiless, so it needs the `Origin` a browser would add.
			const response = await request.delete("/api/rules", { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/**
		 * Creates a goal, as « Nouvel objectif » does; each link takes the
		 * whole balance unless it names an amount, typed as in the form. A
		 * one-off goal with a fixed target unless `kind` and `targetMode` say
		 * otherwise.
		 */
		async createGoal(input: {
			name?: string;
			kind?: GoalKind;
			targetMode?: GoalTargetMode;
			targetAmount: string;
			targetMonths?: string;
			targetDate?: string | null;
			accounts: { accountId: string; allocatedAmount?: string }[];
		}): Promise<Created> {
			const name = input.name ?? uniqueName("Objectif");
			const response = await request.post("/api/goals", {
				data: {
					name,
					kind: input.kind ?? "one_off",
					targetMode: input.targetMode ?? "fixed",
					targetAmount: input.targetAmount,
					targetMonths: input.targetMonths ?? "",
					targetDate: input.targetDate ?? null,
					color: "#27a644",
					icon: "piggy-bank",
					notes: null,
					accounts: input.accounts.map((link) => ({ allocatedAmount: "", ...link })),
				},
			});

			return { id: await created(response), name };
		},

		/** Pauses, completes, archives, restores, resumes or reopens a goal, as its menu does. */
		async goalEvent(goalId: string, event: GoalEvent) {
			const response = await request.post(`/api/goals/${goalId}/${event}`, {
				headers: sameOrigin,
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Follows a transaction as an active series, as the sheet's « Récurrence » button does. */
		async addRecurring(entryId: string): Promise<string> {
			return created(await request.post("/api/recurring", { data: { entryId } }));
		},

		/** Declares a monthly bill on `firstDueOn`, keyed on its name, as « Ajouter une facture » does. */
		async declareBill(input: {
			name: string;
			amount: string;
			/** Omitted, the bill is paid from any account. */
			accountId?: string;
			firstDueOn: string;
			kind?: "bill" | "income";
			frequency?: { preset: string };
		}): Promise<string> {
			return created(
				await request.post("/api/recurring/declare", {
					data: { kind: "bill", frequency: { preset: "monthly" }, accountId: null, ...input },
				}),
			);
		},

		/** Pauses or resumes a series, as its menu's « Mettre en pause » and « Reprendre » do. */
		async setRecurringStatus(id: string, status: "active" | "inactive"): Promise<void> {
			const response = await request.patch(`/api/recurring/${id}`, { data: { status } });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Edits a series, as « Modifier »'s dialog does. */
		async editBill(id: string, input: Record<string, string | boolean | null>): Promise<void> {
			const response = await request.patch(`/api/recurring/${id}`, { data: input });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** A series' current occurrence, as its drawer reads it. */
		async currentOccurrence(id: string): Promise<string> {
			const response = await request.get(`/api/recurring/${id}`);
			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);

			return currentBody.parse(await response.json()).data.record.currentOccurrence.id;
		},

		/** Records a payment toward an occurrence, as its sheet's « Ajouter un paiement » does. */
		async addPayment(
			occurrenceId: string,
			input: { entryId: string; amount?: string } | { amount: string; paidOn: string },
		): Promise<void> {
			const response = await request.post(`/api/recurring/occurrences/${occurrenceId}/payments`, {
				data: input,
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/** Runs recurring detection, as « Détecter » does. */
		async detectRecurring(): Promise<void> {
			const response = await request.post("/api/recurring/detect", { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/**
		 * Splits a transaction into lines, as « Diviser » does; the amounts are
		 * signed text, as typed. Returns the lines' ids, in the order given.
		 */
		async splitTransaction(
			transactionId: string,
			lines: { label: string; amount: string; categoryId?: string | null }[],
		): Promise<string[]> {
			const response = await request.post(`/api/transactions/${transactionId}/split`, {
				data: { lines: lines.map((line) => ({ categoryId: null, ...line })) },
			});

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);

			return splitBody.parse(await response.json()).data.children.map((child) => child.id);
		},

		/**
		 * Attaches a file to a transaction, as « Ajouter » in its sheet does with
		 * each file chosen. Returns the attachment's id.
		 */
		async attachFile(
			transactionId: string,
			file: { name: string; mimeType: string; buffer: Buffer },
		): Promise<string> {
			return created(
				await request.post(`/api/transactions/${transactionId}/attachments`, {
					headers: sameOrigin,
					multipart: { file },
				}),
			);
		},

		/** Links two transactions as a transfer, as a pick in « Rapprocher un virement » does. */
		async matchTransfer(transactionId: string, counterpartId: string): Promise<string> {
			return created(
				await request.post("/api/transfers", { data: { transactionId, counterpartId } }),
			);
		},

		/** Creates a transfer between two accounts, as « Virement » does. */
		async createTransfer(input: {
			fromAccountId: string;
			toAccountId: string;
			date: string;
			amount: string;
			sourceFee?: string;
		}): Promise<string> {
			return created(await request.post("/api/transfers/new", { data: input }));
		},

		/** Confirms the transfer the matcher proposed for `transactionId`, as « Confirmer la correspondance ». */
		async confirmTransfer(transactionId: string) {
			const response = await request.post(
				`/api/transfers/${await transferIdOf(transactionId)}/confirm`,
				{ headers: sameOrigin },
			);

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/**
		 * Undoes the transfer `transactionId` sits in, as « Dissocier » does,
		 * or as « Ne plus proposer » with `never`. Dissociated, a pair is
		 * proposed again by the next line any test adds; refused, it stays
		 * apart, and « Rapprocher un virement » still offers it.
		 */
		async unlinkTransfer(transactionId: string, options: { never?: boolean } = {}) {
			const id = await transferIdOf(transactionId);
			const response =
				options.never === true
					? await request.post(`/api/transfers/${id}/reject`, { headers: sameOrigin })
					: await request.delete(`/api/transfers/${id}`, { headers: sameOrigin });

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);
		},

		/**
		 * The dashboard's net worth, as the API computes it now: tests share one
		 * database, so they assert a change from it rather than a fixed amount.
		 */
		async netWorth(period: SurePeriod = DEFAULT_PERIOD) {
			const response = await request.get(`/api/reports/net-worth?period=${period}`);

			expect(response.ok(), `${response.url()} answered ${await response.text()}`).toBe(true);

			return netWorthBody.parse(await response.json()).data;
		},

		/** A group's total in minor units, zero when it holds no account. */
		async groupTotal(classification: "asset" | "liability"): Promise<number> {
			const response = await request.get("/api/accounts");

			expect(response.ok()).toBe(true);
			const { groups } = accountListBody.parse(await response.json()).data;

			return groups.find((group) => group.classification === classification)?.total ?? 0;
		},
	};
}

export type Api = ReturnType<typeof apiHelpers>;

/**
 * Accepts an invitation link through `request`, as its page does: the
 * account is created and `request` holds its session afterwards.
 */
export async function acceptInvitation(
	request: APIRequestContext,
	url: string,
	body: { name?: string; password: string },
) {
	const response = await request.post("/api/invitations/accept", {
		data: { token: url.split("/").at(-1), ...body },
	});

	expect(response.status(), `${response.url()} answered ${await response.text()}`).toBe(201);
}

/** The page-side function the Content-Security-Policy guard reports through. */
const CSP_VIOLATION_BINDING = "archantCspViolation";

export const test = base.extend<{
	api: Api;
	clientAddress: void;
	outsideRequestGuard: void;
	contentSecurityPolicyGuard: void;
}>({
	api: async ({ request }, use) => {
		await use(apiHelpers(request));
	},

	// Each test's browser plays a distinct client behind a reverse proxy: the
	// suite's API trusts loopback, so this `x-forwarded-for` names the client,
	// as a real proxy's would. Sharing one address, the suite would run
	// past Better Auth's 100 calls per sliding ten seconds on `/api/auth/*`
	// (every page load asks for the session), and one test's sign-ins would
	// count against another's limit of three.
	clientAddress: [
		async ({ context }, use) => {
			await context.setExtraHTTPHeaders({
				"x-forwarded-for": `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`,
			});
			await use();
		},
		{ auto: true },
	],

	// No test reaches the network (AD-16). A request to any other host is
	// aborted, then fails the test naming the URL, even if the page swallowed
	// the error.
	outsideRequestGuard: [
		async ({ context }, use) => {
			const outside: string[] = [];
			const openIdOrigin = await readFile(OPENID_ORIGIN_FILE, "utf8");

			await context.route(
				// The fake provider uses a separate host so it does not receive the app's cookies.
				(url) =>
					url.hostname !== "localhost" &&
					url.host !== `127.0.0.1:${PORT}` &&
					url.origin !== openIdOrigin,
				async (route) => {
					outside.push(route.request().url());
					await route.abort("blockedbyclient");
				},
			);
			await use();
			expect(outside, `Requests outside loopback: ${outside.join(", ")}`).toEqual([]);
		},
		{ auto: true },
	],

	// The suite's server sends the production Content-Security-Policy, so the
	// whole run proves the interface works under it. A blocked script, style
	// or request fires the standard `securitypolicyviolation` event, which
	// fails the test here naming the directive and what it blocked; Chromium's
	// console wording has changed before and cannot be relied on.
	contentSecurityPolicyGuard: [
		async ({ context }, use) => {
			const violations: string[] = [];

			await context.exposeBinding(CSP_VIOLATION_BINDING, (_source, violation: string) => {
				violations.push(violation);
			});
			await context.addInitScript((binding) => {
				document.addEventListener("securitypolicyviolation", (event) => {
					const report: unknown = Reflect.get(window, binding);

					if (typeof report === "function") {
						report(`${event.violatedDirective} blocked ${event.blockedURI}`);
					}
				});
			}, CSP_VIOLATION_BINDING);
			await use();
			expect(violations, `Content-Security-Policy violations: ${violations.join("\n")}`).toEqual(
				[],
			);
		},
		{ auto: true },
	],
});
