import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { publicTagListSchema, publicTagSchema } from "../../schemas/v1/tags.ts";
import { publicTransactionSchema } from "../../schemas/v1/transactions.ts";
import { apiKey, callApi } from "../../testing/api-key.ts";
import { openAccount, useSignedInApp } from "../../testing/app.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

const call = async (method: string, path: string, body?: unknown) =>
	callApi(key, method, `/tags${path}`, body);

const unique = (name: string) => `${name} ${crypto.randomUUID().slice(0, 8)}`;

async function created(tag: Record<string, unknown>) {
	const { status, body } = await call("POST", "", { tag });
	expect(status, JSON.stringify(body)).toBe(201);

	return publicTagSchema.parse(body);
}

describe("/api/v1/tags", () => {
	it("creates a tag without a colour, lists and shows it", async () => {
		const tag = await created({ name: unique("Vacances") });

		expect(tag.color).toMatch(/^#[0-9a-f]{6}$/u);
		// Sure's view leaves Rails' milliseconds here.
		expect(tag.created_at).toMatch(/\.\d{3}Z$/u);
		const { body } = await call("GET", "");
		expect(publicTagListSchema.parse(body)).toContainEqual(tag);
		await expect(call("GET", `/${tag.id}`)).resolves.toEqual({ status: 200, body: tag });
	});

	it("updates the fields sent, and keeps the others", async () => {
		const tag = await created({ name: unique("Travaux"), color: "#123456" });
		const name = unique("Chantier");

		await expect(call("PATCH", `/${tag.id}`, { tag: { name } })).resolves.toMatchObject({
			status: 200,
			body: { name, color: "#123456" },
		});
		await expect(call("PUT", `/${tag.id}`, { tag: { color: "#ABCDEF" } })).resolves.toMatchObject({
			status: 200,
			body: { name, color: "#abcdef" },
		});
	});

	it("deletes a tag, and leaves the transactions that carried it", async () => {
		const tag = await created({ name: unique("Passager") });
		const account = await openAccount();
		const transaction = { account_id: account.id, date: "2026-09-01", name: "Gare", amount: 1 };
		const recorded = await callApi(key, "POST", "/transactions", {
			transaction: { ...transaction, tag_ids: [tag.id] },
		});
		const { id, tags } = publicTransactionSchema.parse(recorded.body);
		expect(tags).toHaveLength(1);

		await expect(call("DELETE", `/${tag.id}`)).resolves.toEqual({ status: 204, body: null });

		await expect(callApi(key, "GET", `/transactions/${id}`)).resolves.toMatchObject({
			status: 200,
			body: { tags: [] },
		});
		expect((await call("GET", `/${tag.id}`)).status).toBe(404);
	});

	it("answers a refusal as Sure's controller, in `error` alone", async () => {
		const tag = await created({ name: unique("Pris") });
		const other = await created({ name: unique("Autre") });

		await expect(call("POST", "", { tag: { name: tag.name.toUpperCase() } })).resolves.toEqual({
			status: 422,
			body: { error: "Name has already been taken" },
		});
		await expect(call("POST", "", { tag: { color: "red" } })).resolves.toEqual({
			status: 422,
			body: { error: "Name can't be blank, Color is invalid" },
		});
		await expect(call("PATCH", `/${other.id}`, { tag: { name: tag.name } })).resolves.toMatchObject(
			{ status: 422 },
		);
		await expect(call("PATCH", `/${other.id}`, { tag: { name: null } })).resolves.toEqual({
			status: 422,
			body: { error: "Name can't be blank" },
		});
		await expect(call("DELETE", "/nope")).resolves.toEqual({
			status: 404,
			body: { error: "Tag not found" },
		});
		const { status, body } = await call("POST", "", {});
		expect(status).toBe(400);
		expect(z.object({ error: z.string() }).parse(body).error).toBe("bad_request");
	});
});
