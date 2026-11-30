import type { Auth } from "./auth.ts";
import type { ServiceDeps } from "./deps.ts";

import { and, desc, eq } from "drizzle-orm";

import { apiKeys, users } from "@archant/data/schema/auth";

import { AppError } from "../lib/errors.ts";

export type ApiTokenDeps = Pick<ServiceDeps, "db"> & { auth: Auth };

export type ApiTokenSummary = {
	id: string;
	name: string;
	createdAt: number;
	lastUsedAt: number | null;
};

export type CreatedApiToken = ApiTokenSummary & {
	secret: string;
	authority: "administrator";
};

/** Reads the current owner role from the household database on every Bearer request. */
export async function resolveApiTokenOwner(deps: Pick<ServiceDeps, "db">, ownerId: string) {
	const row = await deps.db
		.select({ id: users.id, email: users.email, role: users.role })
		.from(users)
		.where(eq(users.id, ownerId))
		.get();

	return row ?? null;
}

/** Metadata only: the hashed credential and all plugin fields stay server-side. */
export async function listApiTokens(
	deps: ApiTokenDeps,
	ownerId: string,
): Promise<ApiTokenSummary[]> {
	const rows = await deps.db
		.select({
			id: apiKeys.id,
			name: apiKeys.name,
			createdAt: apiKeys.createdAt,
			lastRequest: apiKeys.lastRequest,
		})
		.from(apiKeys)
		.where(eq(apiKeys.referenceId, ownerId))
		.orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));

	return rows.map((row) => ({
		id: row.id,
		name: row.name ?? "",
		createdAt: row.createdAt.getTime(),
		lastUsedAt: row.lastRequest?.getTime() ?? null,
	}));
}

/** Better Auth generates the high-entropy key and stores only its SHA-256 hash. */
export async function createApiToken(
	deps: ApiTokenDeps,
	ownerId: string,
	name: string,
): Promise<CreatedApiToken> {
	const created = await deps.auth.api.createApiKey({ body: { userId: ownerId, name } });

	return {
		id: created.id,
		name: created.name ?? name,
		createdAt: new Date(created.createdAt).getTime(),
		lastUsedAt: created.lastRequest === null ? null : new Date(created.lastRequest).getTime(),
		secret: created.key,
		authority: "administrator",
	};
}

/** A key's owner is part of the lookup, so one administrator cannot revoke another's key. */
export async function revokeApiToken(
	deps: ApiTokenDeps,
	ownerId: string,
	tokenId: string,
): Promise<void> {
	const revoked = await deps.db
		.delete(apiKeys)
		.where(and(eq(apiKeys.id, tokenId), eq(apiKeys.referenceId, ownerId)))
		.returning({ id: apiKeys.id });

	if (revoked.length === 0) {
		throw new AppError("NOT_FOUND", "No API token has this id.");
	}
}
