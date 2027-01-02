import type { NormalizedTransaction } from "../domain/statement.ts";

import { eq } from "drizzle-orm";
import { z } from "zod";

import type { ApiKeyScope } from "@archant/data/api-key-scopes";
import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { users } from "@archant/data/schema/auth";
import { accountShares } from "@archant/data/schema/sharing";

import { createApiKey } from "../services/api-keys.ts";
import { ingest } from "../services/ledger/ingest.ts";
import { openAccount, temp } from "./app.ts";
import { ADMIN, buildTestApp } from "./auth.ts";

/** A key of the administrator, or of `userId`. */
export async function apiKey(scope: ApiKeyScope = "read_write", userId?: string) {
	const owner =
		userId ??
		(await temp.db.select({ id: users.id }).from(users).where(eq(users.email, ADMIN.email)).get())
			?.id ??
		"";

	return createApiKey(temp, owner, { name: crypto.randomUUID(), scope });
}

/** A request to `/api/v1` as a script sends it: a key, no cookie and no origin. */
export async function callApi(
	key: string,
	method: string,
	path: string,
	body?: unknown,
	app = buildTestApp(temp.db),
) {
	const response = await app.request(`/api/v1${path}`, {
		method,
		headers: { "x-api-key": key, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

	return { status: response.status, body: await bodyOf(response) };
}

/** `null` for an answer without a body. */
async function bodyOf(response: Response): Promise<unknown> {
	const text = await response.text();

	return text === "" ? null : z.unknown().parse(JSON.parse(text));
}

/** A form to `/api/v1`, as a script uploads files. */
export async function sendForm(key: string, path: string, form: FormData) {
	const response = await buildTestApp(temp.db).request(`/api/v1${path}`, {
		method: "POST",
		headers: { "x-api-key": key },
		body: form,
	});

	return { status: response.status, body: await bodyOf(response) };
}

export const publicErrorSchema = z.strictObject({
	error: z.string(),
	message: z.string(),
	errors: z.array(z.string()).optional(),
});

/** An account of another administrator, shared with the one who holds the keys as `permission`. */
export async function foreignAccount(permission?: "read_only" | "read_write" | "full_control") {
	const account = await openAccount({ name: `Partagé ${crypto.randomUUID()}` });
	const ownerId = crypto.randomUUID();
	const now = new Date();
	const me = await temp.db
		.select({ id: accounts.ownerId })
		.from(accounts)
		.where(eq(accounts.id, account.id))
		.get();
	await temp.db.insert(users).values({
		id: ownerId,
		name: "Dominique",
		email: `${ownerId}@example.test`,
		role: "admin",
		createdAt: now,
		updatedAt: now,
	});
	await temp.db.delete(accountShares).where(eq(accountShares.accountId, account.id));
	await temp.db.update(accounts).set({ ownerId }).where(eq(accounts.id, account.id));

	if (permission !== undefined) {
		await temp.db
			.insert(accountShares)
			.values({ accountId: account.id, userId: me?.id ?? "", permission });
	}

	return account;
}

/** A line written past the API, on an account the key's owner may not write to. */
export async function insertLine(
	accountId: string,
	overrides: Partial<NormalizedTransaction> = {},
): Promise<string[]> {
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
					...overrides,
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
