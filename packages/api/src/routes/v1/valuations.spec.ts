import { beforeAll, describe, expect, it } from "vitest";

import { publicValuationListSchema, publicValuationSchema } from "../../schemas/v1/valuations.ts";
import { apiKey, callApi, foreignAccount, publicErrorSchema } from "../../testing/api-key.ts";
import {
	balanceOf,
	balanceOnDay,
	openAccount,
	request,
	temp,
	useSignedInApp,
} from "../../testing/app.ts";
import { insertBankBalance } from "../../testing/ledger.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

const call = async (method: string, path: string, body?: unknown) =>
	callApi(key, method, `/valuations${path}`, body);

const create = async (valuation: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
	call("POST", "", { valuation: { date: "2026-09-15", ...valuation }, ...rest });

async function recorded(valuation: Record<string, unknown>) {
	const { status, body } = await create(valuation);
	expect(status).toBe(201);

	return publicValuationSchema.parse(body);
}

const list = async (query: string) => {
	const { status, body } = await call("GET", `?${query}`);
	expect(status).toBe(200);

	return publicValuationListSchema.parse(body);
};

const messageOf = (body: unknown) => publicErrorSchema.parse(body).message;

/** An account shared with the key's owner, and its opening anchor. */
async function sharedAnchor() {
	const account = await foreignAccount("read_write");
	const [anchor] = (await list(`account_id=${account.id}`)).valuations;

	return { account, id: anchor?.id ?? "" };
}

describe("POST /api/v1/valuations", () => {
	it("records a balance the account then follows, in Sure's fields", async () => {
		const account = await openAccount({ name: "Crowdfunding", openingBalance: "100,00" });

		const { status, body } = await create({
			account_id: account.id,
			amount: "1234.5",
			notes: "Relevé",
		});

		expect(status).toBe(201);
		const { id } = publicValuationSchema.parse(body);
		expect(body).toEqual({
			id,
			date: "2026-09-15",
			amount: "1\u00A0234,50\u00A0€",
			currency: "EUR",
			notes: "Relevé",
			kind: "reconciliation",
			account: { id: account.id, name: "Crowdfunding", account_type: "depository" },
			created_at: "2026-09-21T10:00:00Z",
			updated_at: "2026-09-21T10:00:00Z",
		});
		await expect(balanceOf(account.id)).resolves.toBe(123_450);
		await expect(balanceOnDay(account.id, "2026-09-14")).resolves.toBe(10_000);
		await expect(call("GET", `/${id}`)).resolves.toEqual({ status: 200, body });
	});

	it("replaces a balance on its date, 200 only with upsert", async () => {
		const account = await openAccount();
		const { id } = await recorded({ account_id: account.id, amount: 10, notes: "Gardée" });

		await expect(create({ account_id: account.id, amount: 20 })).resolves.toMatchObject({
			status: 201,
			body: { id, amount: "20,00\u00A0€", notes: "Gardée" },
		});
		await expect(
			create({ account_id: account.id, amount: 30, notes: null }, { upsert: true }),
		).resolves.toMatchObject({ status: 200, body: { id, notes: null } });
		await expect(
			create({ account_id: account.id, amount: 40, upsert: "true" }),
		).resolves.toMatchObject({ status: 200 });
		await expect(
			create({ account_id: account.id, amount: 40, upsert: true }, { upsert: false }),
		).resolves.toMatchObject({ status: 201 });
		await expect(
			call("POST", "?upsert=true", {
				valuation: { account_id: account.id, amount: 50, date: "2026-09-15" },
			}),
		).resolves.toMatchObject({ status: 200 });
		await expect(
			create({ account_id: account.id, amount: 1, date: "2026-09-16" }, { upsert: true }),
		).resolves.toMatchObject({ status: 201 });
		expect((await list(`account_id=${account.id}`)).valuations).toHaveLength(3);
	});

	it("takes a date after today, up to a year ahead", async () => {
		const account = await openAccount();

		await expect(
			recorded({ account_id: account.id, amount: 1, date: "2026-10-01" }),
		).resolves.toMatchObject({ date: "2026-10-01" });
	});

	it.each([
		[{ account_id: null }, "Account ID is required", undefined],
		[{ amount: "" }, "Amount is required", undefined],
		[{ date: null }, "Date is required", undefined],
		[{ upsert: "maybe" }, "upsert must be true or false", undefined],
		[{ amount: "1 000" }, "Valuation could not be created", "Amount is not a number"],
		[
			{ amount: "1.005" },
			"Valuation could not be created",
			"Amount is not a valid amount in the account's currency",
		],
		[{ date: "2028-01-01" }, "Valuation could not be created", "Date is more than a year ahead"],
	])("refuses %j and records nothing", async (sent, message, detail) => {
		const account = await openAccount();

		await expect(create({ account_id: account.id, amount: 1, ...sent })).resolves.toEqual({
			status: 422,
			body: { error: "validation_failed", message, errors: [detail ?? message] },
		});
		expect((await list(`account_id=${account.id}`)).valuations).toHaveLength(1);
	});

	it.each([undefined, "read_only", "read_write"] as const)(
		"knows no account shared as %s, as Sure",
		async (permission) => {
			const account = await foreignAccount(permission);

			await expect(create({ account_id: account.id, amount: 1 })).resolves.toEqual({
				status: 404,
				body: { error: "not_found", message: "Account or valuation entry not found" },
			});
		},
	);
});

describe("GET /api/v1/valuations", () => {
	it("lists anchors and deactivated accounts, newest first, by account and dates", async () => {
		const account = await openAccount();
		await recorded({ account_id: account.id, amount: 1, date: "2026-09-10" });
		await recorded({ account_id: account.id, amount: 2, date: "2026-09-12" });
		await request("PATCH", `/api/accounts/${account.id}`, { active: false });
		const here = `account_id=${account.id}`;

		expect((await list(here)).valuations.map(({ date, kind }) => [date, kind])).toEqual([
			["2026-09-12", "reconciliation"],
			["2026-09-10", "reconciliation"],
			["2026-09-01", "opening_anchor"],
		]);
		expect(
			(await list(`${here}&start_date=2026-09-02&end_date=2026-09-10`)).valuations.map(
				({ date }) => date,
			),
		).toEqual(["2026-09-10"]);
		await expect(list(`${here}&per_page=2&page=7`)).resolves.toMatchObject({
			valuations: [{ kind: "opening_anchor" }],
			pagination: { page: 2, per_page: 2, total_count: 3, total_pages: 2 },
		});
	});

	it("refuses a filter it cannot read, and hides what its owner cannot see", async () => {
		const hidden = await foreignAccount();

		expect(messageOf((await call("GET", "?account_id=x")).body)).toBe(
			"account_id must be a valid UUID",
		);
		expect((await list(`account_id=${hidden.id}`)).valuations).toEqual([]);
		await expect(call("GET", `/${crypto.randomUUID()}`)).resolves.toEqual({
			status: 404,
			body: { error: "not_found", message: "Valuation not found" },
		});
	});
});

describe("PATCH /api/v1/valuations/:id", () => {
	it.each(["PATCH", "PUT"])("moves a balance with %s, or changes its notes", async (method) => {
		const account = await openAccount();
		const { id } = await recorded({ account_id: account.id, amount: 10 });
		const update = async (valuation: Record<string, unknown>) =>
			call(method, `/${id}`, { valuation });

		await expect(update({ notes: "Vérifié" })).resolves.toMatchObject({
			status: 200,
			body: { notes: "Vérifié", amount: "10,00\u00A0€" },
		});
		await expect(update({ amount: "20", date: "2026-10-02" })).resolves.toMatchObject({
			status: 200,
			body: { id, date: "2026-10-02", amount: "20,00\u00A0€", notes: "Vérifié" },
		});
		await expect(update({ kind: "ignored" })).resolves.toMatchObject({ status: 200 });
		expect((await call(method, `/${id}`, { notes: "Sans clé" })).status).toBe(400);
	});

	it.each([{ amount: 1 }, { date: "2026-09-16" }])(
		"refuses %j without the other value",
		async (valuation) => {
			const account = await openAccount();
			const before = await recorded({ account_id: account.id, amount: 10 });

			await expect(call("PATCH", `/${before.id}`, { valuation })).resolves.toEqual({
				status: 422,
				body: {
					error: "validation_failed",
					message: "Both amount and date are required when updating reconciliation",
					errors: ["Amount and date must both be provided"],
				},
			});
			expect((await call("GET", `/${before.id}`)).body).toEqual(before);
		},
	);

	it.each([
		[{ amount: 1, date: "2026-09-16" }, "Date has already been taken"],
		[{ amount: 1, date: "2028-01-01" }, "Date is more than a year ahead"],
		[{ amount: "x", date: "2026-09-15" }, "Amount is not a number"],
	])("refuses %j", async (valuation, detail) => {
		const account = await openAccount();
		await recorded({ account_id: account.id, amount: 5, date: "2026-09-16" });
		const { id } = await recorded({ account_id: account.id, amount: 10 });

		await expect(call("PATCH", `/${id}`, { valuation })).resolves.toMatchObject({
			status: 422,
			body: { message: "Valuation could not be updated", errors: [detail] },
		});
	});

	it("changes the opening balance at its date, and keeps the date", async () => {
		const account = await openAccount({ openingBalance: "100,00" });
		const [anchor] = (await list(`account_id=${account.id}`)).valuations;
		const update = async (valuation: Record<string, unknown>) =>
			call("PATCH", `/${anchor?.id ?? ""}`, { valuation });

		await expect(update({ notes: "Départ" })).resolves.toMatchObject({
			body: { notes: "Départ", amount: "100,00\u00A0€" },
		});
		await expect(update({ amount: 80, date: "2026-09-01" })).resolves.toMatchObject({
			body: { id: anchor?.id, kind: "opening_anchor", notes: "Départ" },
		});
		await expect(balanceOf(account.id)).resolves.toBe(8000);
		await expect(update({ amount: 80, date: "2026-09-02" })).resolves.toMatchObject({
			status: 422,
			body: { errors: ["Date of the opening balance cannot change"] },
		});
	});

	it("leaves the bank's balance to the bank, and takes notes on it", async () => {
		const account = await openAccount();
		await insertBankBalance(temp.db, account.id);
		const [anchor] = (await list(`account_id=${account.id}`)).valuations;
		const refused = { status: 422, body: { errors: ["The bank's balance cannot be changed"] } };
		const update = async (valuation: Record<string, unknown>) =>
			call("PATCH", `/${anchor?.id ?? ""}`, { valuation });

		await expect(update({ notes: " Vu " })).resolves.toMatchObject({
			status: 200,
			body: { notes: "Vu", kind: "current_anchor" },
		});
		await expect(update({ notes: "a".repeat(2001) })).resolves.toMatchObject({
			status: 422,
			body: { errors: ["Notes is too long"] },
		});
		await expect(update({ amount: 1, date: "2026-09-20" })).resolves.toMatchObject(refused);
		await expect(
			create({ account_id: account.id, amount: 1, date: "2026-09-20" }),
		).resolves.toMatchObject(refused);
		expect((await list(`account_id=${account.id}`)).valuations).toHaveLength(2);

		const other = await recorded({ account_id: account.id, amount: 1, date: "2026-09-19" });
		await expect(
			call("PATCH", `/${other.id}`, { valuation: { amount: 1, date: "2026-09-20" } }),
		).resolves.toMatchObject(refused);
		expect((await call("GET", `/${other.id}`)).body).toEqual(other);
	});

	it("answers 403 on a balance its owner only reads", async () => {
		const { id } = await sharedAnchor();

		await expect(call("PATCH", `/${id}`, { valuation: { notes: "x" } })).resolves.toEqual({
			status: 403,
			body: {
				error: "forbidden",
				message: "You do not have permission to change this valuation",
			},
		});
	});
});
