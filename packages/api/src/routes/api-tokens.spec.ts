import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { apiKeys } from "@archant/data/schema/auth";

import { createLogger } from "../lib/logger.ts";
import { firstAdmin } from "../services/account-access.ts";
import { setMemberRole } from "../services/members.ts";
import { buildApp, logLines, own, ownDatabase, useSignedInApp, valid } from "../testing/app.ts";
import {
	addTestUser,
	buildTestApp,
	cookieOf,
	createTestAuth,
	signIn,
	withSession,
} from "../testing/auth.ts";

useSignedInApp();

const createdToken = z.object({
	data: z.object({
		id: z.string(),
		name: z.string(),
		createdAt: z.number(),
		lastUsedAt: z.number().nullable(),
		secret: z.string(),
		authority: z.literal("administrator"),
	}),
});

const tokenList = z.object({
	data: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			createdAt: z.number(),
			lastUsedAt: z.number().nullable(),
		}),
	),
});

function database() {
	if (own === undefined) {
		throw new Error("The spec did not create its own database.");
	}

	return own.db;
}

async function createToken(name = "Bank connector") {
	const app = buildApp(database());
	const response = await app.request("/api/api-tokens", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name }),
	});

	return { app, response, body: createdToken.parse(await response.json()) };
}

describe("administrator API tokens", () => {
	it("returns a high-entropy secret once, tracks use and authenticates ordinary API routes", async () => {
		await ownDatabase();
		const { app, response, body } = await createToken();
		const token = body.data;

		expect(response.status).toBe(201);
		expect(token.secret).toMatch(/^archant_[A-Za-z]{64}$/u);
		expect(token.authority).toBe("administrator");

		const machine = buildTestApp(database());
		const machineHeaders = {
			authorization: `Bearer ${token.secret}`,
			"content-type": "application/json",
		};
		const accounts = await machine.request("/api/accounts", { headers: machineHeaders });
		expect(accounts.status).toBe(200);

		const crossOriginWrite = await machine.request("/api/accounts", {
			method: "POST",
			headers: { ...machineHeaders, origin: "https://attacker.example" },
			body: JSON.stringify(valid),
		});
		expect(crossOriginWrite.status).toBe(403);
		const cliWrite = await machine.request("/api/accounts", {
			method: "POST",
			headers: machineHeaders,
			body: JSON.stringify(valid),
		});
		expect(cliWrite.status).toBe(201);

		const listed = await app.request("/api/api-tokens");
		const metadata = tokenList.parse(await listed.json()).data;
		expect(metadata).toHaveLength(1);
		expect(metadata[0]?.id).toBe(token.id);
		expect(metadata[0]?.name).toBe(token.name);
		expect(metadata[0]?.createdAt).toBe(token.createdAt);
		expect(metadata[0]?.lastUsedAt).toBeTypeOf("number");
		expect(JSON.stringify(metadata)).not.toContain(token.secret);
		expect(JSON.stringify(await database().select().from(apiKeys))).not.toContain(token.secret);
		expect(logLines.join("\n")).not.toContain(token.secret);
	});

	it("does not fall back to a valid cookie when a Bearer credential is invalid or malformed", async () => {
		await ownDatabase();
		const app = buildApp(database());

		const responses = await Promise.all(
			["Bearer invalid-token", "Bearer", "Basic credentials"].map(async (authorization) => {
				const response = await app.request("/api/accounts", { headers: { authorization } });
				const body = z
					.object({ error: z.object({ code: z.string() }) })
					.parse(await response.json());

				return { status: response.status, code: body.error.code };
			}),
		);
		expect(responses).toEqual([
			{ status: 401, code: "UNAUTHORIZED" },
			{ status: 401, code: "UNAUTHORIZED" },
			{ status: 401, code: "UNAUTHORIZED" },
		]);
	});

	it("requires an administrator session to manage keys and refuses token-only management", async () => {
		await ownDatabase();
		const anonymous = buildTestApp(database());

		expect((await anonymous.request("/api/api-tokens")).status).toBe(401);

		const { body } = await createToken();
		const response = await anonymous.request("/api/api-tokens", {
			headers: { authorization: `Bearer ${body.data.secret}` },
		});
		expect(response.status).toBe(403);

		const auth = createTestAuth(database());
		const appWithAuth = buildTestApp(database(), createLogger("silent"), auth);
		const guest = await addTestUser(appWithAuth, auth, "guest");
		const member = await addTestUser(appWithAuth, auth, "member");
		expect((await withSession(appWithAuth, guest).request("/api/api-tokens")).status).toBe(403);
		expect((await withSession(appWithAuth, member).request("/api/api-tokens")).status).toBe(403);
	});

	it("revokes a key and refuses it on the next request", async () => {
		await ownDatabase();
		const { app, body } = await createToken();
		const machine = buildTestApp(database());
		const headers = { authorization: `Bearer ${body.data.secret}` };

		expect((await machine.request("/api/accounts", { headers })).status).toBe(200);
		const revoked = await app.request(`/api/api-tokens/${body.data.id}`, { method: "DELETE" });
		expect(revoked.status).toBe(200);
		expect((await machine.request("/api/accounts", { headers })).status).toBe(401);
		expect((await database().select().from(apiKeys)).length).toBe(0);
	});

	it("deletes keys on demotion and does not restore them on promotion", async () => {
		await ownDatabase();
		const auth = createTestAuth(database());
		const credentials = { email: "second-admin@example.test", password: "correct horse battery" };
		const { user: admin } = await auth.api.createUser({
			body: { ...credentials, name: "Second admin", data: { role: "admin" } },
		});
		const adminApp = buildTestApp(database(), createLogger("silent"), auth);
		const signedIn = await signIn(adminApp, credentials);
		const sessionApp = withSession(adminApp, cookieOf(signedIn));
		const created = createdToken.parse(
			await (
				await sessionApp.request("/api/api-tokens", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ name: "Connector" }),
				})
			).json(),
		).data;
		const ownerId = await firstAdmin(database(), admin.id);
		expect(ownerId).not.toBeNull();

		const deps = { db: database(), logger: createLogger("silent") };
		const machine = buildTestApp(database());
		const headers = { authorization: `Bearer ${created.secret}` };
		expect((await machine.request("/api/accounts", { headers })).status).toBe(200);

		await setMemberRole(deps, ownerId ?? "", admin.id, "member");
		expect((await machine.request("/api/accounts", { headers })).status).toBe(401);
		expect(
			await database().select().from(apiKeys).where(eq(apiKeys.referenceId, admin.id)),
		).toHaveLength(0);
		await setMemberRole(deps, ownerId ?? "", admin.id, "admin");
		expect((await machine.request("/api/accounts", { headers })).status).toBe(401);
	});

	it("deletes keys when an administrator is removed", async () => {
		await ownDatabase();
		const auth = createTestAuth(database());
		const credentials = { email: "removed-admin@example.test", password: "correct horse battery" };
		const { user } = await auth.api.createUser({
			body: { ...credentials, name: "Removed admin", data: { role: "admin" } },
		});
		const adminApp = buildTestApp(database(), createLogger("silent"), auth);
		const sessionApp = withSession(adminApp, cookieOf(await signIn(adminApp, credentials)));
		const tokenResponse = await sessionApp.request("/api/api-tokens", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Connector" }),
		});
		const token = createdToken.parse(await tokenResponse.json()).data;
		const remover = buildApp(database());

		const removed = await remover.request(`/api/members/${user.id}`, { method: "DELETE" });
		expect(removed.status).toBe(200);
		expect(
			await database().select().from(apiKeys).where(eq(apiKeys.referenceId, user.id)),
		).toHaveLength(0);
		expect(
			(
				await buildTestApp(database()).request("/api/accounts", {
					headers: { authorization: `Bearer ${token.secret}` },
				})
			).status,
		).toBe(401);
	});

	it("keeps token credentials out of Better Auth, sync, setup and MCP authentication", async () => {
		await ownDatabase();
		const { body } = await createToken();
		const machine = buildTestApp(database());
		const headers = { authorization: `Bearer ${body.data.secret}` };

		const betterAuth = await machine.request("/api/auth/get-session", { headers });
		expect(betterAuth.status).toBe(200);
		expect(await betterAuth.json()).toBeNull();
		expect(
			(
				await machine.request("/api/setup", {
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify({ token: body.data.secret }),
				})
			).status,
		).toBe(403);
		expect((await machine.request("/api/sync", { method: "POST", headers })).status).not.toBe(200);
		const mcp = await machine.request("/api/mcp", {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect([401, 403]).toContain(mcp.status);

		const pluginEndpoint = await machine.request("/api/auth/api-key/list", { headers });
		expect(pluginEndpoint.status).not.toBe(200);
	});
});
