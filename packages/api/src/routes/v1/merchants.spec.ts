import { beforeAll, describe, expect, it } from "vitest";

import { MAX_CSV_BYTES } from "../../schemas/csv-imports.ts";
import {
	publicMerchantImportedSchema,
	publicMerchantListSchema,
} from "../../schemas/v1/merchants.ts";
import { apiKey, callApi, sendForm } from "../../testing/api-key.ts";
import { createMerchant, request, useSignedInApp } from "../../testing/app.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

const unique = (name: string) => `${name} ${crypto.randomUUID().slice(0, 8)}`;

async function send(content: string | Uint8Array<ArrayBuffer>, type = "text/csv") {
	const form = new FormData();
	form.append("file", new File([content], "marchands.csv", { type }));

	return sendForm(key, "/merchants", form);
}

async function imported(content: string) {
	const { status, body } = await send(content);
	expect(status, JSON.stringify(body)).toBe(201);

	return publicMerchantImportedSchema.parse(body);
}

const all = async () =>
	publicMerchantListSchema.parse((await callApi(key, "GET", "/merchants")).body);

describe("/api/v1/merchants", () => {
	it("creates a file's merchants, skips the known ones, lists and shows them", async () => {
		const known = unique("Boulangerie");
		await createMerchant(known);
		const [first, second] = [unique("Café, du port"), unique("Librairie")];

		const answer = await imported(
			`Color,NAME*,Website URL\n#123456,"${first}",cafe.test\n,${second},\n,${known.toUpperCase()},\n,${second},\n#123456,,\n`,
		);

		expect(answer).toMatchObject({
			imported: 2,
			skipped: 2,
			merchants: [{ name: first, logo_url: null, type: "FamilyMerchant" }, { name: second }],
		});
		const [merchant] = answer.merchants;
		expect(await all()).toContainEqual(merchant);
		await expect(callApi(key, "GET", `/merchants/${merchant?.id}`)).resolves.toEqual({
			status: 200,
			body: merchant,
		});
		const { body } = await request("GET", "/api/merchants");
		expect(JSON.stringify(body)).toContain("cafe.test");
	});

	it("skips a row with a refused value, and creates the others", async () => {
		const kept = unique("Gardé");

		await expect(
			imported(`name,color\n${unique("Refusé")},rouge\n${"a".repeat(61)},\n${kept},#abcdef\n`),
		).resolves.toMatchObject({ imported: 1, skipped: 2, merchants: [{ name: kept }] });
	});

	it("accepts a header alone, as Sure", async () => {
		await expect(imported("name\n")).resolves.toEqual({ imported: 0, skipped: 0, merchants: [] });
	});

	it.each([
		["missing_column", "nom\nA\n", "text/csv"],
		["missing_column", "", "text/csv"],
		["invalid_csv", 'name\n"A\n', "text/csv"],
		["invalid_file_type", "name\nA\n", "application/octet-stream"],
		["too_many_rows", `name\n${"A\n".repeat(10_001)}`, "text/csv"],
		["file_too_large", new Uint8Array(MAX_CSV_BYTES + 1), "text/csv"],
	])("refuses a file with %s", async (error, content, type) => {
		const before = await all();

		await expect(send(content, type)).resolves.toMatchObject({ status: 422, body: { error } });
		await expect(all()).resolves.toEqual(before);
	});

	it("refuses a request without a file, and one over its limit", async () => {
		const text = new FormData();
		text.append("file", "name\nA\n");

		await expect(sendForm(key, "/merchants", text)).resolves.toMatchObject({
			status: 422,
			body: { error: "missing_file" },
		});
		await expect(callApi(key, "POST", "/merchants", {})).resolves.toMatchObject({
			status: 422,
			body: { error: "missing_file" },
		});
		await expect(send(new Uint8Array(MAX_CSV_BYTES + 100_000))).resolves.toMatchObject({
			status: 413,
			body: { message: "The request body is larger than 10 MB." },
		});
	});

	it("names an unknown merchant as Sure, and no logo", async () => {
		const merchant = await createMerchant(unique("Sans logo"));

		await expect(callApi(key, "GET", "/merchants/nope")).resolves.toEqual({
			status: 404,
			body: { error: "Merchant not found" },
		});
		await expect(callApi(key, "GET", `/merchants/${merchant.id}/logo`)).resolves.toEqual({
			status: 404,
			body: null,
		});
	});
});
