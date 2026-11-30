import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { apiKeys } from "@archant/data/schema/auth";

import { own, ownDatabase, useSignedInApp } from "../testing/app.ts";
import { createTestAuth } from "../testing/auth.ts";
import { createApiToken, listApiTokens, revokeApiToken } from "./api-tokens.ts";

useSignedInApp();

describe("API tokens", () => {
	it("stores a hash, lists metadata only and revokes the owner's key", async () => {
		await ownDatabase();
		if (own === undefined) {
			throw new Error("The spec did not create its own database.");
		}
		const { db } = own;
		const auth = createTestAuth(db);
		const { user } = await auth.api.createUser({
			body: {
				name: "Token owner",
				email: "token-owner@example.test",
				data: { role: "admin" },
			},
		});
		const deps = { db, auth };
		const created = await createApiToken(deps, user.id, "Statement importer");
		const stored = await db.select().from(apiKeys).where(eq(apiKeys.id, created.id)).get();

		expect(created.secret).toMatch(/^archant_[A-Za-z]{64}$/u);
		expect(stored?.key).not.toBe(created.secret);
		expect(stored?.referenceId).toBe(user.id);
		expect(await listApiTokens(deps, user.id)).toEqual([
			{
				id: created.id,
				name: "Statement importer",
				createdAt: created.createdAt,
				lastUsedAt: null,
			},
		]);

		await revokeApiToken(deps, user.id, created.id);
		expect(await listApiTokens(deps, user.id)).toEqual([]);
	});
});
