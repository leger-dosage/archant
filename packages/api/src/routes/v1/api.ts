import type { Logger } from "../../lib/logger.ts";
import type { AccountActor } from "../../services/account-access.ts";
import type { BankConnectionDeps } from "../../services/bank-connections.ts";
import type { Context, MiddlewareHandler } from "hono";
import type { AsyncLocalStorage } from "node:async_hooks";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";

import type { ApiKeyScope } from "@archant/data/api-key-scopes";

import { MAX_ATTACHMENTS_BODY_BYTES, MAX_BODY_BYTES } from "../../lib/body-limit.ts";
import { MAX_CSV_BYTES } from "../../schemas/csv-imports.ts";
import { authenticateApiKey, scopeOfWorkingKey } from "../../services/api-keys.ts";
import { publicAccountsRoutes } from "./accounts.ts";
import { publicAttachmentsRoutes } from "./attachments.ts";
import { publicCategoriesRoutes } from "./categories.ts";
import { PublicApiError, badRequest, publicErrorOf } from "./errors.ts";
import { publicMerchantsRoutes } from "./merchants.ts";
import { publicSplitsRoutes } from "./splits.ts";
import { publicTagsRoutes } from "./tags.ts";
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

const unauthorized = () =>
	new PublicApiError(401, "unauthorized", "API key is invalid, revoked, or missing");

/**
 * The method decides the scope, not the route: a write added later is refused
 * to a read-only key without anyone thinking of it.
 */
function requireScope(scope: ApiKeyScope, method: string): void {
	if (scope === "read" && !READING_METHODS.has(method)) {
		throw new PublicApiError(403, "insufficient_scope", "This action requires the 'write' scope");
	}
}

/**
 * Refuses a request its key does not allow before its body is read and before
 * it takes a turn, so nobody without one fills the memory or the queue. It
 * reads alone: `requireApiKey` checks again within the turn, where a key
 * revoked meanwhile is refused.
 */
function refuseUnknownKey(deps: PublicApiDeps): MiddlewareHandler {
	return async (c, next) => {
		const key = c.req.header("x-api-key");

		const scope = key === undefined ? null : await scopeOfWorkingKey(deps, key);

		if (scope === null) {
			throw unauthorized();
		}

		requireScope(scope, c.req.method);

		await next();
	};
}

/** The two writes that send files, as `multipart/form-data`; any other body holds 64 KB. */
const UPLOADS = [
	// The file's own 10 MB are checked once the form is read.
	{ path: /\/merchants$/u, maxSize: MAX_CSV_BYTES + MAX_BODY_BYTES, size: "10 MB" },
	{
		path: /\/transactions\/[^/]+\/attachments$/u,
		maxSize: MAX_ATTACHMENTS_BODY_BYTES,
		size: "25 MB",
	},
];

const MULTIPART = /^multipart\/form-data\b/iu;

const limitOf = ({ maxSize, size }: { maxSize: number; size: string }) =>
	bodyLimit({
		maxSize,
		onError: () => {
			throw new PublicApiError(
				413,
				"payload_too_large",
				`The request body is larger than ${size}.`,
			);
		},
	});

/**
 * Reads the whole body, which Hono keeps, before the request takes its turn: a
 * slow client holds up no other. One that leaves halfway is its own mistake,
 * not a failure to log.
 */
function readBody(): MiddlewareHandler {
	const common = limitOf({ maxSize: MAX_BODY_BYTES, size: "64 KB" });
	const uploads = UPLOADS.map((upload) => ({ path: upload.path, limit: limitOf(upload) }));

	return async (c, next) => {
		const upload =
			c.req.method === "POST" && MULTIPART.test(c.req.header("content-type") ?? "")
				? uploads.find(({ path }) => path.test(c.req.path))
				: undefined;
		const limit = upload?.limit ?? common;
		let read = false;

		try {
			return await limit(c, async () => {
				await c.req.arrayBuffer();
				read = true;
				await next();
			});
		} catch (error) {
			throw read || error instanceof PublicApiError ? error : badRequest();
		}
	};
}

/**
 * The one check in front of `/api/v1` (AD-27), unknown paths included, so an
 * answer reveals nothing without a key. What the key's owner may do to an account is then theirs,
 * through the same services as the interface.
 */
function requireApiKey(deps: PublicApiDeps, requestActor: AsyncLocalStorage<AccountActor>) {
	return createMiddleware(async (c, next) => {
		const key = c.req.header("x-api-key");
		const caller = key === undefined ? null : await authenticateApiKey(deps, key);

		if (caller === null) {
			throw unauthorized();
		}

		requireScope(caller.scope, c.req.method);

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

	return async (_c, next) => {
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
		.use("*", async (c, next) => {
			await next();
			// A shared cache keeps apart the answers of `Authorization`, not of `X-Api-Key`.
			c.header("Cache-Control", "private, no-store");
		})
		.use("*", refuseUnknownKey(deps))
		.use("*", readBody())
		.use("*", oneAtATime())
		.use("*", requireApiKey(deps, requestActor))
		.use("*", inHouseholdTimeZone)
		.route("/accounts", publicAccountsRoutes(deps))
		.route("/transactions", publicTransactionsRoutes(deps))
		.route("/transactions", publicSplitsRoutes(deps))
		.route("/transactions", publicAttachmentsRoutes(deps))
		.route("/valuations", publicValuationsRoutes(deps))
		.route("/categories", publicCategoriesRoutes(deps))
		.route("/merchants", publicMerchantsRoutes(deps))
		.route("/tags", publicTagsRoutes(deps))
		.all("*", () => {
			throw new PublicApiError(404, "not_found", "The requested resource was not found");
		});
}
