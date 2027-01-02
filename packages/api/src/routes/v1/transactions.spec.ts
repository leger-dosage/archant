import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { accountShares } from "@archant/data/schema/sharing";

import {
	publicTransactionListSchema,
	publicTransactionSchema,
} from "../../schemas/v1/transactions.ts";
import { ingest } from "../../services/ledger/ingest.ts";
import { apiKey, callApi, foreignAccount, publicErrorSchema } from "../../testing/api-key.ts";
import {
	balanceOf,
	createCategory,
	createMerchant,
	createTag,
	openAccount,
	request,
	temp,
	useSignedInApp,
} from "../../testing/app.ts";
import { buildTestApp } from "../../testing/auth.ts";
import { insertBankKey } from "../../testing/ledger.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

const call = async (method: string, path: string, body?: unknown) =>
	callApi(key, method, `/transactions${path}`, body);

const create = async (transaction: Record<string, unknown>) =>
	call("POST", "", { transaction: { date: "2026-09-10", name: "Café", ...transaction } });

/** A transaction recorded through the API. */
async function recorded(transaction: Record<string, unknown>) {
	const { status, body } = await create(transaction);
	expect(status).toBe(201);

	return publicTransactionSchema.parse(body);
}

const shown = async (id: string) =>
	publicTransactionSchema.parse((await call("GET", `/${id}`)).body);

const list = async (query = "") => {
	const { status, body } = await call("GET", `?per_page=100&${query}`);
	expect(status).toBe(200);

	return publicTransactionListSchema.parse(body);
};

const names = async (query: string) => (await list(query)).transactions.map(({ name }) => name);

const messageOf = (body: unknown) => publicErrorSchema.parse(body).message;

/** What an update is refused with, or its status. */
async function refusalOf(id: string, transaction: Record<string, unknown>) {
	const { status, body } = await call("PATCH", `/${id}`, { transaction });

	return status === 422 ? messageOf(body) : status;
}

let amount = 500;

/** A split and its two lines, at an amount of its own: the matcher would pair it otherwise. */
async function split(accountId: string) {
	amount += 1;
	const parent = await recorded({ account_id: accountId, name: "Hyper", amount: amount + 10 });
	const answer = await request("POST", `/api/transactions/${parent.id}/split`, {
		lines: [
			{ label: "Fruits", amount: `-${amount},00`, categoryId: null },
			{ label: "Savon", amount: "-10,00", categoryId: null },
		],
	});
	expect(answer.status).toBe(201);
	const lines = (await list(`account_id=${accountId}&exclude_split_parents=true`)).transactions;
	const line = lines.find(({ name }) => name === "Fruits");

	return { parentId: parent.id, lineId: line?.id ?? "" };
}

/** Two sides of one movement, confirmed unless told otherwise. */
async function transfer({ confirm = true } = {}) {
	// An amount of its own: the matcher would pair it with another test's line.
	amount += 1;
	const from = await openAccount({ name: "Courant" });
	const to = await openAccount({ name: "Épargne" });
	const out = await recorded({ account_id: from.id, name: "Vers épargne", amount });
	const into = await recorded({ account_id: to.id, name: "Reçu", amount: -amount });
	const { transfer: found } = await shown(out.id);
	expect(found).not.toBeNull();

	if (confirm) {
		expect((await request("POST", `/api/transfers/${found?.id ?? ""}/confirm`)).status).toBe(200);
	}

	return { from, to, out, into, size: amount };
}

describe("POST /api/v1/transactions", () => {
	it("answers Sure's fields, and moves the balance", async () => {
		const account = await openAccount({ name: "Joint", openingBalance: "1 000,00" });
		const category = await createCategory("Sorties API");
		const merchant = await createMerchant("Café du coin");
		const tag = await createTag("Vacances API");

		const { status, body } = await create({
			account_id: account.id,
			amount: "1234.50",
			nature: "expense",
			notes: "Terrasse",
			category_id: category.id,
			merchant_id: merchant.id.toUpperCase(),
			tag_ids: [tag.id, tag.id.toUpperCase(), ""],
			external_id: 42,
		});

		expect(status).toBe(201);
		const { id } = publicTransactionSchema.parse(body);
		expect(body).toEqual({
			id,
			entry_id: id,
			date: "2026-09-10",
			amount: "1\u00A0234,50\u00A0€",
			amount_cents: 123_450,
			signed_amount_cents: -123_450,
			amount_decimal: "1234.5",
			currency: "EUR",
			name: "Café",
			notes: "Terrasse",
			external_id: "42",
			source: "api",
			user_modified: true,
			classification: "expense",
			kind: "standard",
			investment_activity_label: null,
			provider_type: null,
			security_id: null,
			exchange_rate: null,
			amount_currency: "EUR",
			excluded: false,
			split_parent: false,
			account: { id: account.id, name: "Joint", account_type: "depository" },
			category: {
				id: category.id,
				name: "Sorties API",
				color: category.color,
				icon: category.icon,
			},
			merchant: { id: merchant.id, name: "Café du coin", logo_url: null },
			tags: [{ id: tag.id, name: "Vacances API", color: tag.color }],
			transfer: null,
			created_at: "2026-09-21T10:00:00Z",
			updated_at: "2026-09-21T10:00:00Z",
		});
		await expect(balanceOf(account.id)).resolves.toBe(-23_450);
		await expect(call("GET", `/${id.toUpperCase()}`)).resolves.toEqual({ status: 200, body });
	});

	it.each([
		[{ amount: 12.5 }, -1250],
		[{ amount: "-12.50" }, 1250],
		[{ amount: 12.5, nature: "income" }, 1250],
		[{ amount: "-12.5", nature: "INFLOW" }, 1250],
		[{ amount: "-12.5", nature: "outflow" }, -1250],
		[{ amount: 0 }, 0],
		[{ amount: ".5" }, -50],
	])("reads %j as %i cents", async (sent, cents) => {
		const account = await openAccount();

		await expect(recorded({ account_id: account.id, ...sent })).resolves.toMatchObject({
			signed_amount_cents: cents,
			classification: cents > 0 ? "income" : "expense",
		});
	});

	it("takes description for a name, and the account's currency in any case", async () => {
		const account = await openAccount();

		await expect(
			recorded({
				account_id: account.id,
				amount: 1,
				name: null,
				description: "Décrit",
				currency: "eur",
				user_modified: true,
			}),
		).resolves.toMatchObject({ name: "Décrit", external_id: null, source: null });
	});

	it("records a retry once, whatever it sends the second time", async () => {
		const account = await openAccount();
		const other = await openAccount();
		const sent = { account_id: account.id, amount: 10, external_id: "loyer-09" };
		const first = await recorded(sent);

		const retried = await create({ ...sent, amount: "illisible", nature: "?" });

		expect(retried).toEqual({ status: 200, body: first });
		expect((await recorded({ ...sent, source: "banque:a" })).source).toBe("banque:a");
		expect((await recorded({ ...sent, account_id: other.id })).id).not.toBe(first.id);
		expect((await list(`account_id=${account.id}`)).pagination.total_count).toBe(2);
	});

	it("records once two creations that arrive together", async () => {
		const account = await openAccount();
		const sent = { account_id: account.id, amount: 10, external_id: "ensemble" };

		// One server, as in production: it is what puts the two in turn.
		const app = buildTestApp(temp.db);
		const transaction = { date: "2026-09-10", name: "Café", ...sent };
		const send = async () => callApi(key, "POST", "/transactions", { transaction }, app);

		const answers = await Promise.all([send(), send()]);

		expect(answers.map(({ status }) => status)).toEqual([201, 200]);
		expect(new Set(answers.map(({ body }) => publicTransactionSchema.parse(body).id)).size).toBe(1);
	});

	it("records every line of a burst", async () => {
		const account = await openAccount({ openingBalance: "0,00" });
		// A key never used: its first use is written as the lines arrive.
		const { key: fresh } = await apiKey();
		const app = buildTestApp(temp.db);

		const answers = await Promise.all(
			Array.from({ length: 10 }, async (_, index) =>
				callApi(
					fresh,
					"POST",
					"/transactions",
					{
						transaction: {
							account_id: account.id,
							date: "2026-09-10",
							name: `Ligne ${index}`,
							amount: -1,
						},
					},
					app,
				),
			),
		);

		expect(answers.map(({ status }) => status)).toEqual(Array.from({ length: 10 }, () => 201));
		await expect(balanceOf(account.id)).resolves.toBe(1000);
	});

	const unknown = "00000000-0000-4000-8000-000000000000";

	it.each([
		[{ account_id: " " }, "Account ID is required", undefined],
		[{ source: "x" }, "Source requires external_id", undefined],
		[
			{ external_id: "a".repeat(201) },
			"external_id and source must be at most 200 and 50 characters",
			undefined,
		],
		[{ nature: "gain" }, "nature must be one of: income, expense, inflow, outflow", undefined],
		[{ tag_ids: "a" }, "tag_ids must be an array of tag ids", undefined],
		[{ tag_ids: [1] }, "tag_ids must be an array of tag ids", undefined],
		[{ tag_ids: [unknown] }, "Unknown tag id", undefined],
		[{ tag_ids: ["a"] }, "Unknown tag id", undefined],
		[{ category_id: unknown }, "Unknown category id", undefined],
		[{ merchant_id: "a" }, "Unknown merchant id", undefined],
		[{ user_modified: "maybe" }, "user_modified must be true or false", undefined],
		[{ amount: null }, "Transaction could not be created", "Amount can't be blank"],
		[{ amount: "12,50" }, "Transaction could not be created", "Amount is not a number"],
		[
			{ amount: "12.505" },
			"Transaction could not be created",
			"Amount is not a valid amount in the account's currency",
		],
		[{ name: "" }, "Transaction could not be created", "Name can't be blank"],
		[
			{ date: "10/09/2026" },
			"Transaction could not be created",
			"Date must be a date in YYYY-MM-DD format",
		],
		[{ date: "2028-01-01" }, "Transaction could not be created", "Date is more than a year ahead"],
		[
			{ currency: "USD" },
			"Transaction could not be created",
			"Currency must be the account's, EUR",
		],
	])("refuses %j and records nothing", async (sent, message, detail) => {
		const account = await openAccount();

		const { status, body } = await create({ account_id: account.id, amount: 1, ...sent });

		expect(status).toBe(422);
		expect(body).toEqual({
			error: "validation_failed",
			message,
			errors: [detail ?? message],
		});
		expect((await list(`account_id=${account.id}`)).transactions).toEqual([]);
	});

	it("asks for the account before anything else, and refuses what is not JSON", async () => {
		const raw = await buildTestApp(temp.db).request("/api/v1/transactions", {
			method: "POST",
			headers: { "x-api-key": key, "content-type": "application/json" },
			body: "{",
		});

		expect(messageOf((await call("POST", "", {})).body)).toBe("Account ID is required");
		expect(raw.status).toBe(400);
	});

	it("takes a form, as Sure", async () => {
		const account = await openAccount();
		const tagId = (await createTag("Formulaire API")).id;
		const body = new URLSearchParams([
			["transaction[account_id]", account.id],
			["transaction[amount]", "3.20"],
			["transaction[date]", "2026-09-10"],
			["transaction[name]", "Pain"],
			["transaction[tag_ids][]", tagId],
		]);

		const response = await buildTestApp(temp.db).request("/api/v1/transactions", {
			method: "POST",
			headers: { "x-api-key": key },
			body,
		});

		expect(response.status).toBe(201);
		expect(publicTransactionSchema.parse(await response.json())).toMatchObject({
			signed_amount_cents: -320,
			tags: [{ id: tagId }],
		});
	});

	it("tells an account its owner cannot write to from one they cannot see", async () => {
		const readable = await foreignAccount("read_write");
		const hidden = await foreignAccount();

		await expect(create({ account_id: readable.id, amount: 1 })).resolves.toEqual({
			status: 403,
			body: { error: "forbidden", message: "You do not have write access to this account" },
		});
		await expect(create({ account_id: hidden.id, amount: 1 })).resolves.toEqual({
			status: 404,
			body: { error: "record_not_found", message: "The requested resource was not found" },
		});
	});

	it("knows a line again once it became a trade", async () => {
		const account = await openAccount({ name: "PEA", type: "investment", subtype: "pea" });
		const sent = { account_id: account.id, amount: 100, external_id: "achat" };
		const { id } = await recorded(sent);
		const converted = await request("POST", `/api/transactions/${id}/trade`, {
			side: "buy",
			security: { source: "manual", name: "Titre" },
			quantity: "2",
			price: "50",
		});
		expect(converted.status).toBe(201);

		await expect(create(sent)).resolves.toMatchObject({ status: 200, body: { id } });
	});
});

describe("GET /api/v1/transactions", () => {
	it("filters by everything Sure filters by", async () => {
		const account = await openAccount({ name: "Filtres" });
		const other = await openAccount({ name: "Ailleurs" });
		const food = (await createCategory("Courses API")).id;
		const fun = (await createCategory("Loisirs API")).id;
		const merchantId = (await createMerchant("Boulanger Martin")).id;
		const tagId = (await createTag("Filtre API")).id;
		const on = { account_id: account.id };
		await recorded({ ...on, name: "Pain", amount: 2, date: "2026-09-01", merchant_id: merchantId });
		await recorded({ ...on, name: "Livre", amount: 20, date: "2026-09-02", category_id: fun });
		await recorded({ ...on, name: "Paie", amount: -2000, date: "2026-09-03", tag_ids: [tagId] });
		const plain = await recorded({
			...on,
			name: "Marché",
			amount: 30,
			date: "2026-09-04",
			category_id: food,
		});
		await recorded({ account_id: other.id, name: "Autre", amount: 2 });
		await request("PATCH", `/api/transactions/${plain.id}`, { excluded: true });
		const here = `account_id=${account.id}`;

		await expect(names(here)).resolves.toEqual(["Marché", "Paie", "Livre", "Pain"]);
		await expect(
			names(`account_ids[]=${other.id}&account_ids[]=${crypto.randomUUID()}`),
		).resolves.toEqual(["Autre"]);
		await expect(names(`${here}&account_ids=${other.id}`)).resolves.toEqual([]);
		await expect(names(`category_id=${food.toUpperCase()}`)).resolves.toEqual(["Marché"]);
		await expect(names(`category_ids[]=${food}&category_ids[]=${fun}`)).resolves.toEqual([
			"Marché",
			"Livre",
		]);
		await expect(names(`merchant_id=${merchantId}`)).resolves.toEqual(["Pain"]);
		await expect(names(`merchant_ids[]=${merchantId}`)).resolves.toEqual(["Pain"]);
		await expect(names(`tag_ids=${tagId}`)).resolves.toEqual(["Paie"]);
		await expect(names(`${here}&start_date=2026-09-02&end_date=2026-09-03`)).resolves.toEqual([
			"Paie",
			"Livre",
		]);
		await expect(names(`${here}&min_amount=2&max_amount=20.00`)).resolves.toEqual([
			"Livre",
			"Pain",
		]);
		await expect(names(`${here}&min_amount=30`)).resolves.toEqual(["Marché"]);
		await expect(names(`${here}&max_amount=-0.01`)).resolves.toEqual(["Paie"]);
		await expect(names(`${here}&type=Income`)).resolves.toEqual(["Paie"]);
		await expect(names(`${here}&type=expense`)).resolves.toEqual(["Marché", "Livre", "Pain"]);
		await expect(names(`${here}&search=martin`)).resolves.toEqual(["Pain"]);
		await expect(names(`${here}&excluded=true`)).resolves.toEqual(["Marché"]);
		await expect(names(`${here}&excluded=0`)).resolves.toEqual(["Paie", "Livre", "Pain"]);
		await expect(names(`${here}&search=&type&min_amount`)).resolves.toHaveLength(4);
	});

	it.each([
		["account_id=x", "account_id must be a valid UUID"],
		["account_id[]=x", "account_id must be a valid UUID"],
		["category_id=", "category_id must be a valid UUID"],
		["tag_ids[]=x", "tag_ids must be a list of valid UUIDs"],
		["start_date=20260901", "start_date must be a date in YYYY-MM-DD format"],
		["end_date=2026-02-30", "end_date must be a date in YYYY-MM-DD format"],
		["min_amount=1,5", "min_amount must be a number of at most 20 digits"],
		["max_amount=123456789012345678901", "max_amount must be a number of at most 20 digits"],
		["type=transfer", "type must be one of: income, expense"],
		["excluded=maybe", "excluded must be true or false"],
		["budget_id=x", "budget_id is not supported"],
	])("refuses the filter %s", async (query, message) => {
		await expect(call("GET", `?${query}`)).resolves.toEqual({
			status: 422,
			body: { error: "validation_failed", message, errors: [message] },
		});
	});

	it("lists a deactivated account's, and not a hidden one's", async () => {
		const account = await openAccount();
		const { id } = await recorded({ account_id: account.id, amount: 1 });
		await request("PATCH", `/api/accounts/${account.id}`, { active: false });
		const hidden = await foreignAccount();

		expect((await list(`account_id=${account.id}`)).transactions.map((row) => row.id)).toEqual([
			id,
		]);
		expect((await list(`account_id=${hidden.id}`)).transactions).toEqual([]);
	});

	it("lists a split's parent beside its lines unless told not to", async () => {
		const account = await openAccount();
		const { parentId } = await split(account.id);

		const all = (await list(`account_id=${account.id}`)).transactions;
		const parents = all.filter((row) => row.split_parent);
		expect(all).toHaveLength(3);
		expect(parents.map((row) => [row.id, row.excluded])).toEqual([[parentId, true]]);
		await expect(
			names(`account_id=${account.id}&exclude_split_parents=1`).then((found) => found.toSorted()),
		).resolves.toEqual(["Fruits", "Savon"]);
	});

	it("pages, the last page answered past the end", async () => {
		const account = await openAccount();
		await recorded({ account_id: account.id, name: "Ancien", amount: 1, date: "2026-09-01" });
		await recorded({ account_id: account.id, name: "Récent", amount: 1, date: "2026-09-02" });

		const { body } = await call("GET", `?account_id=${account.id}&per_page=1&page=9`);

		expect(publicTransactionListSchema.parse(body)).toMatchObject({
			transactions: [{ name: "Ancien" }],
			pagination: { page: 2, per_page: 1, total_count: 2, total_pages: 2 },
		});
	});

	it("shows a transfer's other account, and its kind once confirmed", async () => {
		const proposed = await transfer({ confirm: false });
		await expect(shown(proposed.out.id)).resolves.toMatchObject({ kind: "standard" });

		const { to, from, out, into, size } = await transfer();
		await expect(shown(out.id)).resolves.toMatchObject({
			kind: "funds_movement",
			transfer: {
				amount: `${size},00\u00A0€`,
				currency: "EUR",
				other_account: { id: to.id, name: "Épargne", account_type: "depository" },
			},
		});
		await expect(shown(into.id)).resolves.toMatchObject({
			kind: "funds_movement",
			transfer: { amount: `${size},00\u00A0€`, other_account: { id: from.id } },
		});
	});

	it("says a line is in a transfer, not with which account, when that one is hidden", async () => {
		const { out, to, size } = await transfer();
		await temp.db.delete(accountShares).where(eq(accountShares.accountId, to.id));
		await temp.db.update(accounts).set({ ownerId: null }).where(eq(accounts.id, to.id));

		await expect(shown(out.id)).resolves.toMatchObject({
			kind: "funds_movement",
			transfer: { amount: `${size},00\u00A0€`, currency: "EUR", other_account: null },
		});
	});

	it("knows a bank's line by the pair it answers", async () => {
		const account = await openAccount();
		const { id } = await recorded({ account_id: account.id, amount: 1 });
		await insertBankKey(temp.db, { entryId: id, accountId: account.id, reference: "REF-1" });

		await expect(shown(id)).resolves.toMatchObject({
			external_id: "REF-1",
			source: "enable_banking",
		});
		await expect(
			create({
				account_id: account.id,
				amount: 2,
				external_id: "REF-1",
				source: "enable_banking",
			}),
		).resolves.toMatchObject({ status: 200, body: { id, amount_cents: 100 } });
	});

	it("reads the same queries for one row and for a full page", async () => {
		const account = await openAccount();
		const lines = Array.from({ length: 12 }, (_, index) => index);
		await lines.reduce<Promise<unknown>>(async (previous, index) => {
			await previous;
			return recorded({ account_id: account.id, name: `L${index}`, amount: 1 });
		}, Promise.resolve());
		const queriesFor = async (perPage: number) => {
			const execute = vi.spyOn(temp.db.$client, "execute");
			await call("GET", `?account_id=${account.id}&per_page=${perPage}`);
			const { length } = execute.mock.calls;
			execute.mockRestore();

			return length;
		};

		const one = await queriesFor(1);
		expect(one).toBeGreaterThan(0);
		await expect(queriesFor(12)).resolves.toBe(one);
	});
});

describe("PATCH /api/v1/transactions/:id", () => {
	it.each(["PATCH", "PUT"])("changes with %s only what is sent", async (method) => {
		const account = await openAccount();
		const categoryId = (await createCategory(`Partiel ${method}`)).id;
		const tagId = (await createTag(`Partiel ${method}`)).id;
		const { id } = await recorded({
			account_id: account.id,
			amount: 10,
			notes: "Gardée",
			tag_ids: [tagId],
		});

		await expect(
			call(method, `/${id}`, { transaction: { category_id: categoryId } }),
		).resolves.toMatchObject({
			status: 200,
			body: {
				category: { id: categoryId },
				notes: "Gardée",
				signed_amount_cents: -1000,
				tags: [{ id: tagId }],
			},
		});
		await expect(
			call(method, `/${id}`, {
				transaction: {
					name: null,
					date: null,
					notes: null,
					category_id: "",
					merchant_id: null,
					tag_ids: [],
				},
			}),
		).resolves.toMatchObject({
			status: 200,
			body: {
				name: "Café",
				date: "2026-09-10",
				notes: "Gardée",
				category: { id: categoryId },
				tags: [],
			},
		});
		await expect(
			call(method, `/${id}`, {
				transaction: {
					amount: 8,
					date: "2026-09-12",
					name: "Thé",
					notes: "",
					account_id: "ignored",
				},
			}),
		).resolves.toMatchObject({
			status: 200,
			body: {
				name: "Thé",
				date: "2026-09-12",
				notes: null,
				signed_amount_cents: -800,
				account: { id: account.id },
			},
		});
	});

	it("dates a classification, as any other change", async () => {
		const account = await openAccount();
		const { id } = await recorded({ account_id: account.id, amount: 1 });
		const categoryId = (await createCategory("Datée")).id;
		vi.setSystemTime(new Date("2026-09-22T08:30:00Z"));

		await expect(
			call("PATCH", `/${id}`, { transaction: { category_id: categoryId } }),
		).resolves.toMatchObject({
			body: { created_at: "2026-09-21T10:00:00Z", updated_at: "2026-09-22T08:30:00Z" },
		});
	});

	it("turns the stored amount round with nature alone", async () => {
		const account = await openAccount({ openingBalance: "100,00" });
		const { id } = await recorded({ account_id: account.id, amount: "12.30" });

		await expect(
			call("PATCH", `/${id}`, { transaction: { nature: "income" } }),
		).resolves.toMatchObject({
			body: { signed_amount_cents: 1230 },
		});
		await expect(balanceOf(account.id)).resolves.toBe(11_230);
	});

	it.each([
		[{ name: " " }, "Name can't be blank"],
		[{ date: "" }, "Date must be a date in YYYY-MM-DD format"],
		[{ amount: "abc" }, "Amount is not a number"],
		[{ notes: "a".repeat(2001) }, "Notes is too long"],
	])("refuses %j and changes nothing", async (sent, detail) => {
		const account = await openAccount();
		const before = await recorded({ account_id: account.id, amount: 1 });

		await expect(call("PATCH", `/${before.id}`, { transaction: sent })).resolves.toEqual({
			status: 422,
			body: {
				error: "validation_failed",
				message: "Transaction could not be updated",
				errors: [detail],
			},
		});
		await expect(shown(before.id)).resolves.toEqual(before);
	});

	it.each([undefined, {}, { name: "Sans clé" }, { transaction: {} }, { transaction: "x" }])(
		"answers 400 to the body %j",
		async (body) => {
			const account = await openAccount();
			const { id } = await recorded({ account_id: account.id, amount: 1 });

			expect((await call("PATCH", `/${id}`, body)).status).toBe(400);
		},
	);

	it("lets a member who annotates an account classify, and nothing more", async () => {
		const account = await foreignAccount("read_write");
		const categoryId = (await createCategory("Annotée")).id;
		const [id = ""] = await insertLine(account.id);

		await expect(
			call("PATCH", `/${id}`, { transaction: { category_id: categoryId, amount: 5 } }),
		).resolves.toEqual({
			status: 403,
			body: {
				error: "forbidden",
				message: "You do not have permission to change this transaction",
			},
		});
		await expect(shown(id)).resolves.toMatchObject({ category: null });
		await expect(
			call("PATCH", `/${id}`, {
				transaction: { category_id: categoryId, notes: "Vu", account_id: "ignored" },
			}),
		).resolves.toMatchObject({ status: 200, body: { category: { id: categoryId }, notes: "Vu" } });
	});

	it("protects a split's lines, and its parent's money", async () => {
		const account = await openAccount();
		const { parentId, lineId } = await split(account.id);
		await expect(refusalOf(lineId, { notes: "x" })).resolves.toBe(
			"Split child transactions cannot be edited directly. Use the split editor.",
		);
		await expect(refusalOf(parentId, { nature: "income" })).resolves.toBe(
			"Split parent amount, date, and type cannot be changed directly. Use the split editor.",
		);
		await expect(refusalOf(parentId, { notes: "Ticket" })).resolves.toBe(200);
	});

	it.each([true, false])("keeps a transfer's amount, confirmed: %s", async (confirm) => {
		const { out, size } = await transfer({ confirm });

		const refused = await call("PATCH", `/${out.id}`, { transaction: { nature: "income" } });
		expect([refused.status, messageOf(refused.body)]).toEqual([
			422,
			"A transfer's amount and nature cannot be changed through one of its transactions",
		]);
		await expect(
			call("PATCH", `/${out.id}`, { transaction: { amount: size, name: "Renommé" } }),
		).resolves.toMatchObject({ status: 200, body: { name: "Renommé", transfer: {} } });
	});
});

describe("DELETE /api/v1/transactions/:id", () => {
	it("deletes, and the balance follows", async () => {
		const account = await openAccount({ openingBalance: "100,00" });
		const { id } = await recorded({ account_id: account.id, amount: 10 });

		await expect(call("DELETE", `/${id}`)).resolves.toEqual({
			status: 200,
			body: { message: "Transaction deleted successfully" },
		});
		await expect(balanceOf(account.id)).resolves.toBe(10_000);
		await expect(call("DELETE", `/${id}`)).resolves.toEqual({
			status: 404,
			body: { error: "not_found", message: "Transaction not found" },
		});
	});

	it("keeps a split's line, and a split one of whose lines is in a transfer", async () => {
		const account = await openAccount();
		const { parentId, lineId } = await split(account.id);
		const line = await shown(lineId);
		const to = await openAccount();
		await recorded({ account_id: to.id, amount: line.signed_amount_cents / 100 });
		const { transfer: found } = await shown(lineId);
		expect((await request("POST", `/api/transfers/${found?.id ?? ""}/confirm`)).status).toBe(200);

		expect(messageOf((await call("DELETE", `/${lineId}`)).body)).toBe(
			"Split child transactions cannot be deleted individually.",
		);
		expect(messageOf((await call("DELETE", `/${parentId}`)).body)).toBe(
			"A part of this split is linked as a transfer. Remove that transfer before you delete the transaction.",
		);
	});

	it("needs more than the right to annotate", async () => {
		const account = await foreignAccount("read_write");
		const [id = ""] = await insertLine(account.id);

		await expect(call("DELETE", `/${id}`)).resolves.toEqual({
			status: 403,
			body: {
				error: "forbidden",
				message: "You do not have permission to delete this transaction",
			},
		});
	});
});

/** A line on an account the key's owner cannot write to. */
async function insertLine(accountId: string): Promise<string[]> {
	const { created } = await ingest(
		{ db: temp.db, timeZone: "Europe/Paris" },
		accountId,
		{
			transactions: [
				{
					date: "2026-09-10",
					amount: toMinorUnits(-1000),
					label: "Partagée",
					notes: null,
					externalId: null,
					reference: null,
					currency: "EUR",
					pending: false,
				},
			],
			balance: null,
			rejected: [],
		},
		{ manual: true },
		{ origin: "user" },
	);

	return created;
}
