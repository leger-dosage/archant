import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { apiKeys as apiKeysTable } from "@archant/data/schema/api-keys";
import { users } from "@archant/data/schema/auth";

import { publicAccountListSchema, publicAccountSchema } from "../../schemas/v1/accounts.ts";
import * as apiKeys from "../../services/api-keys.ts";
import * as publicAccounts from "../../services/public-accounts.ts";
import { apiKey, callApi, foreignAccount, publicErrorSchema } from "../../testing/api-key.ts";
import {
	clearLogLines,
	logLines,
	openAccount,
	request,
	temp,
	useSignedInApp,
} from "../../testing/app.ts";
import { buildTestApp, TEST_ORIGIN } from "../../testing/auth.ts";

useSignedInApp();

let key: string;
let reading: string;

beforeAll(async () => {
	({ key } = await apiKey());
	({ key: reading } = await apiKey("read"));
});

const list = async (query = "") => {
	const { status, body } = await callApi(key, "GET", `/accounts${query}`);
	expect(status).toBe(200);

	return publicAccountListSchema.parse(body);
};

/** A request whose body is `body`, sent in pieces. */
const streamed = async (apiKeySent: string, body: ReadableStream) =>
	buildTestApp(temp.db).request(
		new Request("http://localhost/api/v1/accounts/x", {
			method: "PATCH",
			headers: { "x-api-key": apiKeySent, "content-type": "application/json" },
			body,
			duplex: "half",
		}),
	);

/** A creation, which reads its body before it looks anything up. */
const sendForm = async (contentType: string, body: string) =>
	buildTestApp(temp.db).request("/api/v1/transactions", {
		method: "POST",
		headers: { "x-api-key": key, "content-type": contentType },
		body,
	});

describe("the key's check", () => {
	it.each(["/accounts", "/accounts/x", "/nope", "/"])(
		"answers 401 on %s without a valid key, even with a session",
		async (path) => {
			const missing = await request("GET", `/api/v1${path}`);

			expect(missing.status).toBe(401);
			expect(publicErrorSchema.parse(missing.body).error).toBe("unauthorized");
			expect((await callApi("0".repeat(64), "GET", path)).status).toBe(401);
		},
	);

	it("lets no cache keep an answer", async () => {
		const response = await buildTestApp(temp.db).request("/api/v1/accounts", {
			headers: { "x-api-key": key },
		});

		expect(response.headers.get("cache-control")).toBe("private, no-store");
	});

	it("answers Sure's 404 on an unknown path with a key", async () => {
		const { status, body } = await callApi(key, "GET", "/nope");

		expect(status).toBe(404);
		expect(publicErrorSchema.parse(body).error).toBe("not_found");
	});

	it("opens nothing outside /api/v1", async () => {
		const response = await buildTestApp(temp.db).request("/api/accounts", {
			headers: { "x-api-key": key },
		});

		expect(response.status).toBe(401);
	});

	it.each(["POST", "PUT", "PATCH", "DELETE"])(
		"refuses %s to a read-only key, on any path",
		async (method) => {
			const { status, body } = await callApi(reading, method, "/nope");

			expect(status).toBe(403);
			expect(publicErrorSchema.parse(body).error).toBe("insufficient_scope");
		},
	);

	it("refuses a write from another origin in Sure's shape", async () => {
		const response = await buildTestApp(temp.db).request("/api/v1/accounts/x", {
			method: "PATCH",
			headers: { "x-api-key": key, origin: "https://elsewhere.example" },
		});

		expect(TEST_ORIGIN).not.toBe("https://elsewhere.example");
		expect(response.status).toBe(403);
		expect(publicErrorSchema.parse(await response.json()).error).toBe("forbidden");
	});

	it("hides an unexpected failure, and logs its name alone", async () => {
		const failing = vi
			.spyOn(publicAccounts, "listPublicAccounts")
			.mockRejectedValue(new Error("SQLITE_ERROR: params [123456]"));
		clearLogLines();

		const { status, body } = await callApi(key, "GET", "/accounts");
		failing.mockRestore();

		expect(status).toBe(500);
		expect(body).toEqual({
			error: "internal_server_error",
			message: "An unexpected error occurred",
		});
		expect(logLines.join()).not.toContain("SQLITE_ERROR");
	});

	it("refuses a body over 64 KB in Sure's shape", async () => {
		const { status, body } = await callApi(key, "PATCH", "/accounts/x", {
			account: { name: "a".repeat(70_000) },
		});

		expect(status).toBe(413);
		expect(publicErrorSchema.parse(body).error).toBe("payload_too_large");
	});

	it("refuses an unknown key without waiting for the body", async () => {
		const neverEnding = new ReadableStream({ pull: async () => new Promise(() => {}) });

		expect((await streamed("0".repeat(64), neverEnding)).status).toBe(401);
	});

	it("limits a body sent in pieces, without its length", async () => {
		const endless = new ReadableStream({
			pull: (controller) => controller.enqueue(new Uint8Array(16 * 1024)),
		});
		const response = await streamed(key, endless);

		expect(response.status).toBe(413);
		expect(publicErrorSchema.parse(await response.json()).error).toBe("payload_too_large");
	});

	it("logs no failure when the client leaves before the end of its body", async () => {
		clearLogLines();
		const cut = new ReadableStream({
			pull: (controller) => controller.error(new Error("aborted")),
		});

		expect((await streamed(key, cut)).status).toBe(400);
		expect(logLines.join()).not.toContain("request failed");
	});

	it("refuses a key revoked while the request waited", async () => {
		const other = await apiKey("read");
		const check = vi.spyOn(apiKeys, "scopeOfWorkingKey").mockImplementationOnce(async () => {
			await temp.db.update(apiKeysTable).set({ revokedAt: 1 }).where(eq(apiKeysTable.id, other.id));

			return "read";
		});

		expect((await callApi(other.key, "GET", "/accounts")).status).toBe(401);
		check.mockRestore();
	});

	it("answers 400 on a form it cannot read", async () => {
		const response = await sendForm("multipart/form-data; boundary=x", "no boundary");

		expect(response.status).toBe(400);
		expect(publicErrorSchema.parse(await response.json()).error).toBe("bad_request");
	});

	it("reads a form of thousands of fields at once", async () => {
		const fields = Array.from({ length: 5000 }, (_, index) => `t[${index.toString(36)}]=1`);
		const startedAt = performance.now();
		const response = await sendForm("application/x-www-form-urlencoded", fields.join("&"));

		expect(response.status).toBe(422);

		// Four seconds when each field copied the ones before it.
		expect(performance.now() - startedAt).toBeLessThan(1000);
	});

	it("stops when its owner is no longer an administrator", async () => {
		const id = crypto.randomUUID();
		await temp.db.insert(users).values({
			id,
			name: "Eden",
			email: `${id}@example.test`,
			role: "admin",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const other = await apiKey("read", id);
		expect((await callApi(other.key, "GET", "/accounts")).status).toBe(200);

		// The role alone, as if the demotion's revocation had been missed.
		await temp.db.update(users).set({ role: "member" }).where(eq(users.id, id));

		expect((await callApi(other.key, "GET", "/accounts")).status).toBe(401);
	});
});

describe("GET /api/v1/accounts", () => {
	it("answers Sure's fields, amounts as text and in minor units", async () => {
		const account = await openAccount({ name: "Compte joint", openingBalance: "1 234,50" });

		const found = (await list("?per_page=100")).accounts.find(({ id }) => id === account.id);

		expect(found).toEqual({
			id: account.id,
			name: "Compte joint",
			balance: "1\u00A0234,50\u00A0€",
			balance_cents: 123_450,
			cash_balance: "1\u00A0234,50\u00A0€",
			cash_balance_cents: 123_450,
			currency: "EUR",
			classification: "asset",
			account_type: "depository",
			subtype: account.subtype,
			status: "active",
			exclude_from_reports: false,
			institution_name: null,
			institution_domain: null,
			created_at: "2026-09-21T10:00:00Z",
			updated_at: "2026-09-21T10:00:00Z",
		});
	});

	it("leaves deactivated accounts out unless asked", async () => {
		const account = await openAccount({ name: "Ancien compte" });
		await request("PATCH", `/api/accounts/${account.id}`, { active: false });
		const statusIn = async (query: string) =>
			(await list(query)).accounts.find(({ id }) => id === account.id)?.status;

		await expect(statusIn("?per_page=100")).resolves.toBeUndefined();
		await expect(statusIn("?per_page=100&include_disabled=true")).resolves.toBe("disabled");
		expect((await callApi(key, "GET", `/accounts/${account.id}`)).status).toBe(404);
		expect((await callApi(key, "GET", `/accounts/${account.id}?include_disabled=1`)).status).toBe(
			200,
		);
	});

	it("pages by name, the last page answered past the end", async () => {
		await openAccount({ name: "AAA" });
		await openAccount({ name: "AAB" });
		const { total_count: total } = (await list()).pagination;

		const second = await list("?per_page=1&page=2");
		expect(second.accounts.map(({ name }) => name)).toEqual(["AAB"]);
		expect(second.pagination).toEqual({
			page: 2,
			per_page: 1,
			total_count: total,
			total_pages: total,
		});
		const past = await list("?per_page=1&page=999");
		expect(past.accounts).toHaveLength(1);
		expect(past.pagination.page).toBe(total);
	});

	it.each([
		["?per_page=500", 1, 100],
		["?per_page=0&page=-3", 1, 25],
		["?per_page=x&page=x", 1, 25],
	])("reads %s as page %i of %i", async (query, page, perPage) => {
		expect((await list(query)).pagination).toMatchObject({ page, per_page: perPage });
	});

	it.each([
		"include_disabled=maybe",
		"include_disabled=",
		"include_disabled=constructor",
		"include_disabled[]=true",
		"include_disabled%5B%5D=true",
		"include_disabled=true&include_disabled=maybe",
	])("refuses the filter %s, which it cannot read", async (query) => {
		const { status, body } = await callApi(key, "GET", `/accounts?${query}`);

		expect(status).toBe(422);
		expect(body).toEqual({
			error: "validation_failed",
			message: "include_disabled must be true or false",
			errors: ["include_disabled must be true or false"],
		});
	});

	it("reads a bare filter as absent", async () => {
		expect((await callApi(key, "GET", "/accounts?include_disabled")).status).toBe(200);
	});

	it("hides what the key's owner cannot read", async () => {
		const hidden = await foreignAccount();
		const unknown = await callApi(key, "GET", `/accounts/${crypto.randomUUID()}`);

		expect((await list("?per_page=100")).accounts.map(({ id }) => id)).not.toContain(hidden.id);
		await expect(callApi(key, "GET", `/accounts/${hidden.id}`)).resolves.toEqual(unknown);
		expect(unknown).toEqual({
			status: 404,
			body: { error: "not_found", message: "Account not found" },
		});
	});
});

describe("PATCH /api/v1/accounts/:id", () => {
	it.each(["PATCH", "PUT"])(
		"changes with %s what is sent, which the interface shows",
		async (method) => {
			const account = await openAccount({ name: "Avant" });

			const { status, body } = await callApi(key, method, `/accounts/${account.id}`, {
				account: {
					name: " Crowdfunding ",
					institution_name: "Plateforme Test",
					institution_domain: "plateforme.example",
					exclude_from_reports: "true",
					balance: "999",
				},
			});

			expect(status).toBe(200);
			expect(publicAccountSchema.parse(body)).toMatchObject({
				name: "Crowdfunding",
				institution_name: "Plateforme Test",
				institution_domain: "plateforme.example",
				exclude_from_reports: true,
				balance_cents: account.balance,
			});
			await expect(request("GET", `/api/accounts/${account.id}`)).resolves.toMatchObject({
				body: { data: { name: "Crowdfunding", excludedFromReports: true } },
			});

			const renamed = await callApi(key, method, `/accounts/${account.id}`, {
				account: { name: "Après", institution_name: null },
			});
			expect(renamed.body).toMatchObject({
				name: "Après",
				institution_name: null,
				institution_domain: "plateforme.example",
				exclude_from_reports: true,
			});
		},
	);

	it.each([
		[{ name: "  " }, "name"],
		[{ name: null }, "name"],
		[{ name: ["a"] }, "name"],
		[{ exclude_from_reports: "maybe" }, "exclude_from_reports"],
		[{ exclude_from_reports: null }, "exclude_from_reports"],
		[{ logo: "x" }, "logo"],
	])("refuses %j and changes nothing", async (fields, named) => {
		const account = await openAccount({ name: "Inchangé" });

		const { status, body } = await callApi(key, "PATCH", `/accounts/${account.id}`, {
			account: { institution_name: "Non écrit", ...fields },
		});

		expect(status).toBe(422);
		const error = publicErrorSchema.parse(body);
		expect(error.error).toBe("validation_failed");
		expect(error.errors?.join()).toContain(named);
		await expect(callApi(key, "GET", `/accounts/${account.id}`)).resolves.toMatchObject({
			body: { name: "Inchangé", institution_name: null },
		});
	});

	it("takes the fields without the account key, as Sure", async () => {
		const account = await openAccount();

		const { status, body } = await callApi(key, "PATCH", `/accounts/${account.id}`, {
			name: "Sans clé",
			institution_domain: "https://www.zkb.ch/",
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({ name: "Sans clé", institution_domain: "zkb.ch" });
	});

	it("takes a form, as Sure", async () => {
		const account = await openAccount();
		const send = async (body: URLSearchParams | FormData) =>
			(
				await buildTestApp(temp.db).request(`/api/v1/accounts/${account.id}`, {
					method: "PATCH",
					headers: { "x-api-key": key },
					body,
				})
			).status;
		const file = new FormData();
		file.set("account[logo]", new File(["x"], "logo.png"));

		await expect(send(new URLSearchParams({ "account[name]": "Formulaire" }))).resolves.toBe(200);
		await expect(send(new URLSearchParams({ name: "Sans clé" }))).resolves.toBe(400);
		await expect(send(file)).resolves.toBe(422);
		await expect(callApi(key, "GET", `/accounts/${account.id}`)).resolves.toMatchObject({
			body: { name: "Formulaire" },
		});
	});

	it.each([
		undefined,
		{},
		{ balance: 1 },
		{ account: {} },
		{ account: "x" },
		{ account: { balance: 1 } },
	])("answers 400 to the body %j", async (body) => {
		const account = await openAccount();
		const answer = await callApi(key, "PATCH", `/accounts/${account.id}`, body);

		expect(answer.status).toBe(400);
		expect(publicErrorSchema.parse(answer.body).error).toBe("bad_request");
	});

	it.each(["read_only", "read_write"] as const)(
		"answers 403 on an account shared as %s, and changes nothing",
		async (permission) => {
			const account = await foreignAccount(permission);

			const { status, body } = await callApi(key, "PATCH", `/accounts/${account.id}`, {
				account: { name: "Renommé" },
			});

			expect(status).toBe(403);
			expect(publicErrorSchema.parse(body).error).toBe("forbidden");
			await expect(callApi(key, "GET", `/accounts/${account.id}`)).resolves.toMatchObject({
				body: { name: account.name },
			});
		},
	);

	it("changes an account shared with full control, and answers 404 on a hidden one", async () => {
		const shared = await foreignAccount("full_control");
		const hidden = await foreignAccount();
		const body = { account: { name: "Renommé" } };

		await expect(callApi(key, "PATCH", `/accounts/${shared.id}`, body)).resolves.toMatchObject({
			status: 200,
		});
		await expect(callApi(key, "PATCH", `/accounts/${hidden.id}`, body)).resolves.toMatchObject({
			status: 404,
		});
	});
});
