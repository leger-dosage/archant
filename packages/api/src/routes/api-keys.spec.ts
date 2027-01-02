import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { apiKeys } from "@archant/data/schema/api-keys";
import { rateLimits, users } from "@archant/data/schema/auth";

import { createApiKey } from "../services/api-keys.ts";
import { apiKey, callApi } from "../testing/api-key.ts";
import {
	errorBody,
	logLines,
	clearLogLines,
	request,
	temp,
	useSignedInApp,
} from "../testing/app.ts";
import { addTestUser, buildTestApp, createTestAuth, withSession } from "../testing/auth.ts";

useSignedInApp();

beforeEach(async () => {
	await temp.db.delete(apiKeys);
	await temp.db.delete(rateLimits);
});

const summary = z.strictObject({
	id: z.string(),
	name: z.string(),
	scope: z.string(),
	createdAt: z.number(),
	lastUsedAt: z.number().nullable(),
});
const createdBody = z.object({ data: summary.extend({ key: z.string() }) });
const listBody = z.object({ data: z.array(summary) });

const create = async (name: string, scope = "read_write") =>
	request("POST", "/api/api-keys", { name, scope });

const list = async () => listBody.parse((await request("GET", "/api/api-keys")).body).data;

/** A second administrator, without a session. */
async function otherAdmin() {
	const id = crypto.randomUUID();
	const now = new Date();
	await temp.db.insert(users).values({
		id,
		name: "Dominique",
		email: `${id}@example.test`,
		role: "admin",
		createdAt: now,
		updatedAt: now,
	});

	return id;
}

describe("POST /api/api-keys", () => {
	it("answers the key once, stores its hash alone and logs neither", async () => {
		clearLogLines();
		const response = await create("  Financement participatif  ", "read");
		const { data } = createdBody.parse(response.body);

		expect(response.status).toBe(201);
		expect(data).toMatchObject({
			name: "Financement participatif",
			scope: "read",
			lastUsedAt: null,
		});
		expect(data.key).toMatch(/^[0-9a-f]{64}$/u);
		const { key: _, ...listed } = data;
		await expect(list()).resolves.toEqual([listed]);
		const stored = JSON.stringify(await temp.db.select().from(apiKeys));
		expect(stored).not.toContain(data.key);
		expect(logLines.join("\n")).not.toContain(data.key);
	});

	it("refuses the name of an active key, free again once it is revoked", async () => {
		const { data } = createdBody.parse((await create("Script")).body);
		const taken = await create("Script");

		expect(taken.status).toBe(400);
		expect(errorBody.parse(taken.body).error).toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "name", code: "name_taken" }],
		});

		await request("DELETE", `/api/api-keys/${data.id}`);
		expect((await create("Script")).status).toBe(201);
	});

	it.each([
		{ name: " ", scope: "read" },
		{ name: "a".repeat(81), scope: "read" },
		{ name: "Script", scope: "admin" },
	])("refuses $name as $scope", async (body) => {
		expect((await request("POST", "/api/api-keys", body)).status).toBe(400);
	});

	it("creates nothing for an administrator demoted meanwhile", async () => {
		const id = await otherAdmin();
		await temp.db.update(users).set({ role: "member" }).where(eq(users.id, id));

		await expect(createApiKey(temp, id, { name: "Script", scope: "read" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(temp.db.select().from(apiKeys)).resolves.toEqual([]);
	});
});

describe("DELETE /api/api-keys/:id", () => {
	it("stops the key at once", async () => {
		const { id, key } = await apiKey();
		expect((await callApi(key, "GET", "/accounts")).status).toBe(200);

		expect((await request("DELETE", `/api/api-keys/${id}`)).status).toBe(200);

		expect((await callApi(key, "GET", "/accounts")).status).toBe(401);
		await expect(list()).resolves.toEqual([]);
		expect((await request("DELETE", `/api/api-keys/${id}`)).status).toBe(404);
	});

	it("leaves another administrator's key alone, and out of the list", async () => {
		const { id, key } = await apiKey("read", await otherAdmin());

		await expect(list()).resolves.toEqual([]);
		expect((await request("DELETE", `/api/api-keys/${id}`)).status).toBe(404);
		expect((await callApi(key, "GET", "/accounts")).status).toBe(200);
	});
});

describe("key management", () => {
	it("is refused to a member, a guest, a visitor and a key", async () => {
		const auth = createTestAuth(temp.db);
		const app = buildTestApp(temp.db, undefined, auth);
		const visitor = buildTestApp(temp.db, undefined, auth);
		const { key } = await apiKey();
		const member = withSession(app, await addTestUser(app, auth, "member"));
		const guest = withSession(app, await addTestUser(app, auth));

		expect((await member.request("/api/api-keys")).status).toBe(403);
		expect((await guest.request("/api/api-keys")).status).toBe(403);
		expect((await visitor.request("/api/api-keys")).status).toBe(401);
		expect((await visitor.request("/api/api-keys", { headers: { "x-api-key": key } })).status).toBe(
			401,
		);
	});
});

describe("a key's last use", () => {
	it("is written at most once a minute", async () => {
		const { id, key } = await apiKey();
		const lastUse = async () =>
			(
				await temp.db
					.select({ at: apiKeys.lastUsedAt })
					.from(apiKeys)
					.where(eq(apiKeys.id, id))
					.get()
			)?.at;
		const first = Date.now();

		await callApi(key, "GET", "/accounts");
		vi.setSystemTime(first + 59_000);
		await callApi(key, "GET", "/accounts");
		await expect(lastUse()).resolves.toBe(first);

		vi.setSystemTime(first + 60_000);
		await callApi(key, "GET", "/accounts");
		await expect(lastUse()).resolves.toBe(first + 60_000);
	});
});
