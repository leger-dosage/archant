import type { CreateApiKeyInput } from "../schemas/api-keys.ts";
import type { ServiceDeps } from "./deps.ts";

import { and, desc, eq, isNull } from "drizzle-orm";
import { createHash, randomBytes } from "node:crypto";

import type { ApiKeyScope } from "@archant/data/api-key-scopes";
import { apiKeys } from "@archant/data/schema/api-keys";
import { users } from "@archant/data/schema/auth";

import { AppError } from "../lib/errors.ts";

type ApiKeyDeps = Pick<ServiceDeps, "db">;

export type ApiKeySummary = {
	id: string;
	name: string;
	scope: ApiKeyScope;
	createdAt: number;
	/** To the minute; `null` before the first request. */
	lastUsedAt: number | null;
};

export type CreatedApiKey = ApiKeySummary & {
	/** Answered once, never stored or logged. */
	key: string;
};

/** Who a request with a key acts as, and what the key allows. */
export type ApiKeyCaller = { userId: string; scope: ApiKeyScope };

const columns = {
	id: apiKeys.id,
	name: apiKeys.name,
	scope: apiKeys.scope,
	createdAt: apiKeys.createdAt,
	lastUsedAt: apiKeys.lastUsedAt,
};

// Fast on purpose: a slow hash protects a guessable password, and a key is 32
// random bytes, checked on every request.
const hashApiKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** SQLite has one writer: a script paging through history must not take the lock for each page. */
const LAST_USE_PRECISION_MS = 60_000;

/** `userId`'s active keys, the newest first as in Sure; another administrator's stay theirs. */
export async function listApiKeys(deps: ApiKeyDeps, userId: string): Promise<ApiKeySummary[]> {
	return deps.db
		.select(columns)
		.from(apiKeys)
		.where(and(eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
		.orderBy(desc(apiKeys.createdAt), desc(apiKeys.id));
}

/** Creates a key and answers it once. Its name is taken while another active key holds it. */
export async function createApiKey(
	deps: ApiKeyDeps,
	userId: string,
	input: CreateApiKeyInput,
): Promise<CreatedApiKey> {
	// Sure's `generate_secure_key`.
	const key = randomBytes(32).toString("hex");

	const created = await deps.db.transaction(
		async (tx) => {
			// A request that passed the role guard before a demotion must not
			// leave a key behind it: the demotion has revoked the others already.
			const owner = await tx
				.select({ id: users.id })
				.from(users)
				.where(and(eq(users.id, userId), eq(users.role, "admin")))
				.get();

			if (owner === undefined) {
				throw new AppError("FORBIDDEN", "Your role does not allow this.");
			}

			const [row] = await tx
				.insert(apiKeys)
				.values({
					id: crypto.randomUUID(),
					userId,
					name: input.name,
					scope: input.scope,
					keyHash: hashApiKey(key),
					createdAt: Date.now(),
				})
				// Only the active-name index can conflict: ids and keys are random.
				.onConflictDoNothing()
				.returning(columns);

			return row;
		},
		{ behavior: "immediate" },
	);

	if (created === undefined) {
		throw new AppError("VALIDATION_ERROR", "The request is invalid.", [
			{ path: "name", code: "name_taken" },
		]);
	}

	return { ...created, key };
}

/** Revokes `userId`'s key at once; another administrator's answers as unknown. */
export async function revokeApiKey(deps: ApiKeyDeps, userId: string, id: string): Promise<void> {
	const revoked = await deps.db
		.update(apiKeys)
		.set({ revokedAt: Date.now() })
		.where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
		.returning({ id: apiKeys.id });

	if (revoked.length === 0) {
		throw new AppError("NOT_FOUND", "No active API key has this id.");
	}
}

/**
 * The row of `key`, `undefined` when it is unknown or revoked, or when its
 * owner is no longer an administrator. Like `grantedScopes` for an assistant,
 * it reads the role itself, since the request has no session (AD-21).
 */
async function workingKey(deps: ApiKeyDeps, key: string) {
	return deps.db
		.select({
			id: apiKeys.id,
			userId: apiKeys.userId,
			scope: apiKeys.scope,
			lastUsedAt: apiKeys.lastUsedAt,
		})
		.from(apiKeys)
		.innerJoin(users, eq(users.id, apiKeys.userId))
		.where(
			and(eq(apiKeys.keyHash, hashApiKey(key)), isNull(apiKeys.revokedAt), eq(users.role, "admin")),
		)
		.get();
}

/** What `key` may do, `null` when it does not work; reads alone, so it may run beside a write. */
export const scopeOfWorkingKey = async (
	deps: ApiKeyDeps,
	key: string,
): Promise<ApiKeyScope | null> => (await workingKey(deps, key))?.scope ?? null;

/** Who `key` acts as, `null` when it does not work; notes its use. */
export async function authenticateApiKey(
	deps: ApiKeyDeps,
	key: string,
): Promise<ApiKeyCaller | null> {
	const found = await workingKey(deps, key);

	if (found === undefined) {
		return null;
	}

	const now = Date.now();

	if (found.lastUsedAt === null || now - found.lastUsedAt >= LAST_USE_PRECISION_MS) {
		await deps.db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, found.id));
	}

	return { userId: found.userId, scope: found.scope };
}
