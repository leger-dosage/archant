import type { ApiTokenDeps } from "../services/api-tokens.ts";
import type { SessionEnv } from "./middleware/auth.ts";

import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";

import { AppError } from "../lib/errors.ts";
import { validated } from "../lib/validated.ts";
import { apiTokenIdSchema, createApiTokenSchema } from "../schemas/api-tokens.ts";
import { createApiToken, listApiTokens, revokeApiToken } from "../services/api-tokens.ts";
import { requireRole, signedInUser } from "./middleware/roles.ts";

const apiTokenParamSchema = z.object({ id: apiTokenIdSchema });

/** Better Auth's admin-only credential manager accepts sessions, never machine credentials. */
const administratorSession = createMiddleware<SessionEnv>(async (c, next) => {
	if (c.get("authType") !== "session") {
		throw new AppError(
			"FORBIDDEN",
			"API tokens can only be managed from an administrator session.",
		);
	}

	await next();
});

export function apiTokensRoutes(deps: ApiTokenDeps) {
	return new Hono<SessionEnv>()
		.use(administratorSession)
		.use(requireRole("admin"))
		.get("/", async (c) => c.json({ data: await listApiTokens(deps, signedInUser(c).id) }, 200))
		.post("/", validated("json", createApiTokenSchema), async (c) =>
			c.json(
				{ data: await createApiToken(deps, signedInUser(c).id, c.req.valid("json").name) },
				201,
			),
		)
		.delete("/:id", validated("param", apiTokenParamSchema), async (c) => {
			await revokeApiToken(deps, signedInUser(c).id, c.req.valid("param").id);

			return c.json({ data: null }, 200);
		});
}
