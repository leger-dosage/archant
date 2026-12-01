import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import type { DBTransactionAdapter } from "@better-auth/core/db/adapter";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";

import { getCurrentAdapter } from "@better-auth/core/context";
import { createAuthMiddleware } from "better-auth/api";
import { and, eq, notExists } from "drizzle-orm";

import type { Database } from "@archant/data/client";
import { oauthAccessTokens, oauthConsents, oauthRefreshTokens } from "@archant/data/schema/oauth";

/** The id `mcp()` registers `@better-auth/oauth-provider` under. */
const OAUTH_PROVIDER = "oauth-provider";

/**
 * Disconnects every assistant of `userId`, as a password change does in Sure
 * (`User#revoke_oauth_access`): consents, access tokens and refresh tokens. A
 * refresh token held with `offline_access` outlives the sessions Better Auth
 * ends, and an access token is a JWT nothing recalls; without its consent
 * `/api/mcp` refuses it. Called inside the transaction that writes the
 * password, through Better Auth's adapter, so a refused change keeps them.
 */
export async function revokeAssistantGrants<Options extends BetterAuthOptions>(
	context: { adapter: DBTransactionAdapter<Options>; hasPlugin: (id: string) => boolean },
	userId: string,
): Promise<void> {
	if (!context.hasPlugin(OAUTH_PROVIDER)) {
		return;
	}

	const adapter = await getCurrentAdapter(context.adapter);
	const where = [{ field: "userId", value: userId }];

	// One after the other: the writes share the password's transaction.
	await adapter.deleteMany({ model: "oauthConsent", where });
	await adapter.deleteMany({ model: "oauthAccessToken", where });
	await adapter.deleteMany({ model: "oauthRefreshToken", where });
}

/**
 * Deletes, after each token request, every token whose assistant no longer
 * holds its user's consent. Better Auth's refresh grant marks the old token
 * then stores the next one in two writes outside any transaction, and its
 * code grant reads no consent; one that checked its credential just before a
 * password change would otherwise store a token after the change deleted the
 * others. That token is useless while the consent is gone, and would work
 * again once the owner reconnects the same assistant. Sure closes the same
 * race with a lock on `/oauth/token` (`Oauth::TokensController`); SQLite has
 * no row lock, and a write after the change's commit is always followed by
 * this sweep. Nothing legitimate holds a token without a consent: Better Auth
 * writes the consent before the code, and every disconnection deletes both.
 */
export function assistantTokenSweep(db: Database) {
	const consented = (clientId: AnySQLiteColumn, userId: AnySQLiteColumn) =>
		db
			.select({ id: oauthConsents.id })
			.from(oauthConsents)
			.where(and(eq(oauthConsents.clientId, clientId), eq(oauthConsents.userId, userId)));

	return {
		id: "assistant-token-sweep",
		hooks: {
			after: [
				{
					matcher: (ctx) => ctx.path === "/oauth2/token",
					handler: createAuthMiddleware(async () => {
						await db.transaction(async (tx) => {
							await tx
								.delete(oauthRefreshTokens)
								.where(
									notExists(consented(oauthRefreshTokens.clientId, oauthRefreshTokens.userId)),
								);
							await tx
								.delete(oauthAccessTokens)
								.where(notExists(consented(oauthAccessTokens.clientId, oauthAccessTokens.userId)));
						});
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
}
