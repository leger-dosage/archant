import type { ApiKeyScope } from "../api-key-scopes.ts";

import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { API_KEY_SCOPES } from "../api-key-scopes.ts";
import { users } from "./auth.ts";
import { inList } from "./check.ts";

/**
 * A key a script sends to `/api/v1`, as Sure's `ApiKey` (AD-27). Only its
 * SHA-256 is stored, where Sure can show the key again: a copy of the
 * database cannot be turned into a working key. Active while `revoked_at` is
 * null; a revoked one stays as a record.
 */
export const apiKeys = sqliteTable(
	"api_keys",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		scope: text("scope").$type<ApiKeyScope>().notNull(),
		// Hex SHA-256 of the key. A slow hash protects guessable passwords; 32
		// random bytes are not guessable.
		keyHash: text("key_hash").notNull().unique(),
		lastUsedAt: integer("last_used_at"),
		revokedAt: integer("revoked_at"),
		createdAt: integer("created_at").notNull(),
	},
	(table) => [
		check("api_keys_scope_check", sql`${table.scope} in ${inList(API_KEY_SCOPES)}`),
		// Sure's `name_unique_among_active_keys`.
		uniqueIndex("api_keys_active_name_unique")
			.on(table.userId, table.name)
			.where(sql`${table.revokedAt} is null`),
		index("api_keys_user_id").on(table.userId),
	],
);
