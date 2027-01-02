import { beforeAll, describe, expect, it, vi } from "vitest";

import { AppError } from "../../lib/errors.ts";
import { publicSplitSchema } from "../../schemas/v1/splits.ts";
import { publicTransactionSchema } from "../../schemas/v1/transactions.ts";
import * as publicSplits from "../../services/public-splits.ts";
import { apiKey, callApi, foreignAccount, insertLine } from "../../testing/api-key.ts";
import {
	balanceOf,
	createCategory,
	createMerchant,
	createTag,
	openAccount,
	request,
	uniqueCategory,
	useSignedInApp,
} from "../../testing/app.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

const call = async (method: string, id: string, splits?: unknown) =>
	callApi(
		key,
		method,
		`/transactions/${id}/split`,
		splits === undefined ? undefined : { split: { splits } },
	);

let size = 900;

/** An expense at an amount of its own: the matcher would pair it with another test's. */
async function recorded(overrides: Record<string, unknown> = {}) {
	size += 1;
	const account = await openAccount();
	const { status, body } = await callApi(key, "POST", "/transactions", {
		transaction: {
			account_id: account.id,
			date: "2026-09-10",
			name: "Hyper",
			amount: size,
			...overrides,
		},
	});
	expect(status, JSON.stringify(body)).toBe(201);

	return { ...publicTransactionSchema.parse(body), accountId: account.id, size };
}

const halves = (total: number) => [{ amount: total - 10.5, name: "Fruits" }, { amount: "10.50" }];

async function split() {
	const parent = await recorded();
	const { status, body } = await call("POST", parent.id, halves(parent.size));
	expect(status, JSON.stringify(body)).toBe(201);

	return { parent, answer: publicSplitSchema.parse(body) };
}

const shown = async (id: string) =>
	publicTransactionSchema.parse((await callApi(key, "GET", `/transactions/${id}`)).body);

const refused = (message: string, errors = [message]) => ({
	status: 422,
	body: { error: "validation_failed", message, errors },
});

const reason = (text: string) => refused("Transaction cannot be split", [text]);

const notSplit = { status: 404, body: { error: "not_found", message: "Transaction is not split" } };

describe("POST /api/v1/transactions/:id/split", () => {
	it("splits a transaction, each line with its own values or its parent's", async () => {
		const [shop, market] = [
			await createMerchant(uniqueCategory("Hyper")),
			await createMerchant(uniqueCategory("Marché")),
		];
		const category = await createCategory(uniqueCategory("Fruits"));
		const tag = await createTag(uniqueCategory("Bio"));
		const parent = await recorded({ merchant_id: shop.id });
		const before = await balanceOf(parent.accountId);

		const { status, body } = await call("POST", parent.id, [
			{
				name: " Fruits ",
				amount: parent.size - 10.5,
				category_id: category.id.toUpperCase(),
				merchant_id: market.id,
				tag_ids: [tag.id, "", tag.id],
				notes: "Au poids",
				excluded: true,
			},
			{ amount: "10.50", name: 3, notes: " ", category_id: null },
		]);

		expect(status).toBe(201);
		expect(body).toMatchObject({
			transaction_id: parent.id,
			amount: parent.amount,
			amount_decimal: parent.amount_decimal,
			amount_cents: parent.amount_cents,
			currency: "EUR",
			children: [
				{
					name: "Fruits",
					signed_amount_cents: -(parent.size * 100 - 1050),
					category: { id: category.id },
					merchant: { id: market.id },
					tags: [{ id: tag.id }],
					notes: "Au poids",
					excluded: true,
				},
				{
					name: "Hyper",
					amount_decimal: "10.5",
					category: null,
					merchant: { id: shop.id },
					tags: [],
					notes: null,
					excluded: false,
				},
			],
		});
		await expect(balanceOf(parent.accountId)).resolves.toEqual(before);
		await expect(call("GET", parent.id)).resolves.toEqual({ status: 200, body });
		const { children } = publicSplitSchema.parse(body);
		await expect(call("GET", children[1]?.id ?? "")).resolves.toEqual({ status: 200, body });
	});

	it("takes money in with a negative amount, as the transactions", async () => {
		const parent = await recorded({ amount: -80 });

		const { body } = await call("POST", parent.id, { 0: { amount: -90 }, 1: { amount: 10 } });

		expect(publicSplitSchema.parse(body)).toMatchObject({
			amount_decimal: "-80.0",
			children: [{ signed_amount_cents: 9000 }, { signed_amount_cents: -1000 }],
		});
	});

	it("takes the lines without the `split` key, as Rails wraps them", async () => {
		const parent = await recorded();

		await expect(
			callApi(key, "POST", `/transactions/${parent.id}/split`, { splits: halves(parent.size) }),
		).resolves.toMatchObject({ status: 201 });
	});

	it("refuses lines it cannot read, and changes nothing", async () => {
		const { id, size: total } = await recorded();
		const unknown = crypto.randomUUID();
		const line = (value: Record<string, unknown>) => [{ amount: total, ...value }];
		const cases: [unknown, string][] = [
			[undefined, "splits must be a non-empty array"],
			[[], "splits must be a non-empty array"],
			[Array.from({ length: 51 }, () => ({ amount: 0 })), "splits must hold at most 50 lines"],
			[["12"], "each split must be an object"],
			[[{}], "each split requires a numeric amount"],
			[line({ amount: "douze" }), "each split requires a numeric amount"],
			[line({ amount: "1.005" }), "split amount is out of range, or has more decimals than EUR"],
			[
				line({ amount: total - 1 }),
				`Split amounts must sum to parent amount (expected ${total}.0, got ${total - 1}.0)`,
			],
			// A reference is refused before the sum.
			[line({ category_id: unknown, amount: 1 }), `Unknown category: ${unknown}`],
			[line({ merchant_id: unknown }), `Unknown merchant: ${unknown}`],
			[line({ tag_ids: [unknown] }), `Unknown tag: ${unknown}`],
			[line({ category_id: 3 }), "category_id must be an id"],
			[line({ tag_ids: "a" }), "tag_ids must be an array of tag ids"],
			[
				line({ tag_ids: Array.from({ length: 21 }, () => crypto.randomUUID()) }),
				"tag_ids must hold at most 20 tags",
			],
			[line({ notes: 3 }), "notes must be a string"],
			[line({ notes: "a".repeat(2001) }), "Notes is too long (maximum is 2000 characters)"],
			[line({ name: "a".repeat(201) }), "Name is too long (maximum is 200 characters)"],
			[line({ excluded: "peut-être" }), "excluded must be true or false"],
		];

		for (const [splits, message] of cases) {
			// oxlint-disable-next-line no-await-in-loop
			await expect(call("POST", id, splits)).resolves.toEqual(refused(message));
		}

		await expect(shown(id)).resolves.toMatchObject({ split_parent: false, excluded: false });
	});

	it("says why a transaction cannot be split", async () => {
		const { parent, answer } = await split();
		await expect(call("POST", answer.children[0]?.id ?? "", halves(parent.size))).resolves.toEqual(
			reason("Transaction is already split"),
		);

		const excluded = await recorded();
		await request("PATCH", `/api/transactions/${excluded.id}`, { excluded: true });
		await expect(call("POST", excluded.id, halves(excluded.size))).resolves.toEqual(
			reason("Transaction is excluded"),
		);

		const [pending = ""] = await insertLine((await openAccount()).id, { pending: true });
		await expect(call("POST", pending, [{ amount: 10 }])).resolves.toEqual(
			reason("Transaction is pending"),
		);

		const out = await recorded();
		await recorded({ amount: -out.size });
		await expect(call("POST", out.id, halves(out.size))).resolves.toEqual(
			reason("Transaction is part of a transfer"),
		);

		const changed = await recorded();
		const write = vi
			.spyOn(publicSplits, "createPublicSplit")
			.mockRejectedValueOnce(new AppError("NOT_SPLITTABLE", "No."));
		await expect(call("POST", changed.id, halves(changed.size))).resolves.toEqual(
			reason("Transaction is not splittable"),
		);
		write.mockRestore();
	});
});

describe("PATCH and DELETE /api/v1/transactions/:id/split", () => {
	it("replaces every line, from the parent or a line", async () => {
		const { parent, answer } = await split();
		const [line] = answer.children;

		const replaced = await call("PATCH", line?.id ?? "", [{ amount: parent.size, name: "Tout" }]);

		expect(replaced).toMatchObject({
			status: 200,
			body: { transaction_id: parent.id, children: [{ name: "Tout" }] },
		});
		expect((await call("GET", line?.id ?? "")).status).toBe(404);
		expect((await call("PUT", parent.id, halves(parent.size))).status).toBe(200);
		await expect(call("PATCH", parent.id, [{ amount: 1 }])).resolves.toMatchObject({
			status: 422,
		});
		await expect(call("GET", parent.id)).resolves.toMatchObject({
			body: { children: [{ name: "Fruits" }, { name: "Hyper" }] },
		});
	});

	it("removes a split, and the transaction counts again", async () => {
		const { parent, answer } = await split();

		await expect(call("DELETE", answer.children[1]?.id ?? "")).resolves.toEqual({
			status: 204,
			body: null,
		});
		await expect(shown(parent.id)).resolves.toMatchObject({ split_parent: false, excluded: false });
		await expect(call("GET", parent.id)).resolves.toEqual(notSplit);
		await expect(call("PATCH", parent.id, halves(parent.size))).resolves.toEqual(notSplit);
		await expect(call("DELETE", parent.id)).resolves.toEqual(notSplit);
		expect((await call("DELETE", "nope")).status).toBe(404);
	});

	it("refuses to change a split whose line is a transfer's side", async () => {
		const { parent, answer } = await split();
		const into = await recorded({ amount: -(parent.size - 10.5) });
		const { transfer } = await shown(into.id);
		const line = answer.children[0]?.id ?? "";
		expect((await shown(line)).transfer?.id).toBe(transfer?.id);
		const confirmed = await request("POST", `/api/transfers/${transfer?.id}/confirm`);
		expect(confirmed.status).toBe(200);
		const refusal = refused("Remove the transfer on a split part before changing the split");

		await expect(call("PATCH", parent.id, halves(parent.size))).resolves.toEqual(refusal);
		await expect(call("DELETE", parent.id)).resolves.toEqual(refusal);
	});
});

describe("permissions", () => {
	it.each(["read_only", "read_write"] as const)(
		"refuses every write on a %s share",
		async (grant) => {
			const account = await foreignAccount(grant);
			const [id = ""] = await insertLine(account.id);
			const forbidden = {
				status: 403,
				body: { error: "forbidden", message: "You do not have write access to this account" },
			};

			await expect(call("POST", id, [{ amount: 10 }])).resolves.toEqual(forbidden);
			await expect(call("PATCH", id, [{ amount: 10 }])).resolves.toEqual(forbidden);
			await expect(call("DELETE", id)).resolves.toEqual(forbidden);
			await expect(call("GET", id)).resolves.toEqual(notSplit);
		},
	);

	it("does not say a hidden transaction exists", async () => {
		const [id = ""] = await insertLine((await foreignAccount()).id);

		await expect(call("POST", id, [{ amount: 10 }])).resolves.toEqual({
			status: 404,
			body: { error: "not_found", message: "Transaction not found" },
		});
	});
});
