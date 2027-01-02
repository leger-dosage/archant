import type { Logger } from "../../lib/logger.ts";
import type { AccountActor } from "../../services/account-access.ts";
import type { BankConnectionDeps } from "../../services/bank-connections.ts";
import type { Context, MiddlewareHandler } from "hono";
import type { AsyncLocalStorage } from "node:async_hooks";

import { Hono } from "hono";
import { createMiddleware } from "hono/factory";

import { authenticateApiKey } from "../../services/api-keys.ts";
import { publicAccountsRoutes } from "./accounts.ts";
import { PublicApiError, publicErrorOf } from "./errors.ts";
import { publicTransactionsRoutes } from "./transactions.ts";
import { publicValuationsRoutes } from "./valuations.ts";

export type PublicApiDeps = BankConnectionDeps & { logger: Logger };

const READING_METHODS = new Set(["GET", "HEAD"]);

export function publicApiErrorResponse(logger: Logger, error: unknown, c: Context) {
	const known = publicErrorOf(error);

	if (known !== null) {
		return c.json(known.body, known.status);
	}

	// As the interface's handler: a database error's message holds amounts.
	logger.error(
		{
			error: error instanceof Error ? error.name : "unknown",
			method: c.req.method,
			path: c.req.path,
		},
		"request failed",
	);

	return c.json({ error: "internal_server_error", message: "An unexpected error occurred" }, 500);
}

/**
 * The one check in front of `/api/v1` (AD-27), unknown paths included, so an
 * answer reveals nothing without a key. The method decides the scope, not the
 * route: a write added later is refused to a read-only key without anyone
 * thinking of it. What the key's owner may do to an account is then theirs,
 * through the same services as the interface.
 */
function requireApiKey(deps: PublicApiDeps, requestActor: AsyncLocalStorage<AccountActor>) {
	return createMiddleware(async (c, next) => {
		const key = c.req.header("x-api-key");
		const caller = key === undefined ? null : await authenticateApiKey(deps, key);

		if (caller === null) {
			throw new PublicApiError(401, "unauthorized", "API key is invalid, revoked, or missing");
		}

		if (caller.scope === "read" && !READING_METHODS.has(c.req.method)) {
			throw new PublicApiError(403, "insufficient_scope", "This action requires the 'write' scope");
		}

		// `authenticateApiKey` answers an administrator's key only.
		await requestActor.run({ id: caller.userId, role: "admin" }, next);
	});
}

/**
 * One request at a time, a script often sending its lines all at once. SQLite
 * has one writer, and waiting for it blocks the thread: a second write begun
 * during a first would keep that one from ever finishing, then fail after
 * five seconds. Every request, since the key's check writes its last use.
 */
function oneAtATime(): MiddlewareHandler {
	let last: Promise<unknown> = Promise.resolve();

	return async (c, next) => {
		// Read before taking a turn, and kept by Hono: a slow client holds up no other.
		await c.req.arrayBuffer();
		const previous = last;
		const serve = async () => {
			await previous;
			await next();
		};
		const turn = serve();
		last = turn.catch(() => undefined);
		await turn;
	};
}

/** Sure's public REST API: its paths, fields and errors, outside Archant's envelope and `AppType`. */
export function publicApi(
	deps: PublicApiDeps,
	requestActor: AsyncLocalStorage<AccountActor>,
	inHouseholdTimeZone: MiddlewareHandler,
) {
	return new Hono()
		.onError((error, c) => publicApiErrorResponse(deps.logger, error, c))
		.use("*", oneAtATime())
		.use("*", requireApiKey(deps, requestActor))
		.use("*", inHouseholdTimeZone)
		.route("/accounts", publicAccountsRoutes(deps))
		.route("/transactions", publicTransactionsRoutes(deps))
		.route("/valuations", publicValuationsRoutes(deps))
		.all("*", () => {
			throw new PublicApiError(404, "not_found", "The requested resource was not found");
		});
}
