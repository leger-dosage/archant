import { beforeAll, describe, expect, it } from "vitest";

import { publicCategoryListSchema, publicCategorySchema } from "../../schemas/v1/categories.ts";
import { apiKey, callApi } from "../../testing/api-key.ts";
import { uniqueCategory, useSignedInApp } from "../../testing/app.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

const call = async (method: string, path: string, body?: unknown) =>
	callApi(key, method, `/categories${path}`, body);

async function created(category: Record<string, unknown>) {
	const { status, body } = await call("POST", "", { category });
	expect(status, JSON.stringify(body)).toBe(201);

	return publicCategorySchema.parse(body);
}

const list = async (query = "") => {
	const { status, body } = await call("GET", `?per_page=100${query}`);
	expect(status).toBe(200);

	return publicCategoryListSchema.parse(body).categories;
};

const unprocessable = (message: string) => ({
	status: 422,
	body: { error: "unprocessable_entity", message },
});

describe("/api/v1/categories", () => {
	it("creates a category from a name alone, its icon read from it, and shows it", async () => {
		const name = uniqueCategory("Coffee");
		const category = await created({ name });

		expect(category).toMatchObject({
			name,
			icon: "coffee",
			parent: null,
			subcategories_count: 0,
		});
		expect(category.color).toMatch(/^#[0-9a-f]{6}$/u);
		expect(category.created_at).toMatch(/:\d\dZ$/u);
		await expect(call("GET", `/${category.id.toUpperCase()}`)).resolves.toEqual({
			status: 200,
			body: category,
		});
	});

	it("creates a subcategory in its parent's colour, and counts it", async () => {
		const parent = await created({ name: uniqueCategory("Maison"), color: "#123456" });
		const child = await created({
			name: uniqueCategory("Jardin"),
			color: "#abcdef",
			icon: "leaf",
			parent_id: parent.id,
		});

		expect(child).toMatchObject({
			color: "#123456",
			icon: "leaf",
			parent: { id: parent.id, name: parent.name },
		});
		await expect(call("GET", `/${parent.id}`)).resolves.toMatchObject({
			body: { subcategories_count: 1 },
		});
		expect((await list(`&parent_id=${parent.id}`)).map(({ id }) => id)).toEqual([child.id]);
		const roots = (await list("&roots_only=true")).map(({ id }) => id);
		expect(roots).toContain(parent.id);
		expect(roots).not.toContain(child.id);
	});

	it("lists by name as a French reader expects, page by page", async () => {
		const parent = await created({ name: uniqueCategory("Ordre") });
		const names = ["Fruits", "Épargne", "Eau"].map(uniqueCategory);
		await created({ name: names[0], parent_id: parent.id });
		await created({ name: names[1], parent_id: parent.id });
		await created({ name: names[2], parent_id: parent.id });

		expect((await list(`&parent_id=${parent.id}`)).map(({ name }) => name)).toEqual([
			names[2],
			names[1],
			names[0],
		]);
		await expect(call("GET", `?parent_id=${parent.id}&per_page=2&page=9`)).resolves.toMatchObject({
			body: {
				categories: [{ name: names[0] }],
				pagination: { page: 2, per_page: 2, total_count: 3, total_pages: 2 },
			},
		});
	});

	it("refuses what Sure refuses, in its words", async () => {
		const parent = await created({ name: uniqueCategory("Parent") });
		const child = await created({ name: uniqueCategory("Enfant"), parent_id: parent.id });
		const attempt = async (category: Record<string, unknown>) =>
			call("POST", "", { category: { name: uniqueCategory("Refus"), ...category } });

		await expect(attempt({ name: parent.name.toUpperCase() })).resolves.toEqual(
			unprocessable("Name has already been taken"),
		);
		await expect(attempt({ name: " ", color: "red" })).resolves.toEqual(
			unprocessable("Name can't be blank, Color is invalid"),
		);
		await expect(attempt({ icon: "shapes" })).resolves.toEqual(unprocessable("Icon is invalid"));
		await expect(attempt({ parent_id: crypto.randomUUID() })).resolves.toEqual(
			unprocessable("Parent must be a category in your family"),
		);
		await expect(attempt({ parent_id: child.id })).resolves.toEqual(
			unprocessable("Parent can't have more than 2 levels of subcategories"),
		);
		expect((await call("POST", "", {})).status).toBe(400);
		expect((await call("GET", "?roots_only=oui")).status).toBe(422);
		await expect(call("GET", "/nope")).resolves.toEqual({
			status: 404,
			body: { error: "not_found", message: "Category not found" },
		});
	});

	it("refuses a read-only key", async () => {
		const reader = await apiKey("read");

		expect((await callApi(reader.key, "GET", "/categories")).status).toBe(200);
		expect(
			(await callApi(reader.key, "POST", "/categories", { category: { name: "Non" } })).status,
		).toBe(403);
	});
});
