import { eq } from "drizzle-orm";
import { z } from "zod";

import type { ApiKeyScope } from "@archant/data/api-key-scopes";
import { users } from "@archant/data/schema/auth";

import { createApiKey } from "../services/api-keys.ts";
import { temp } from "./app.ts";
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
export async function callApi(key: string, method: string, path: string, body?: unknown) {
	const response = await buildTestApp(temp.db).request(`/api/v1${path}`, {
		method,
		headers: { "x-api-key": key, "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

	return { status: response.status, body: z.unknown().parse(await response.json()) };
}
