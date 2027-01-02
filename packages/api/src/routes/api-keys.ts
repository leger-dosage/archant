import type { ServiceDeps } from "../services/deps.ts";
import type { SessionEnv } from "./middleware/auth.ts";

import { Hono } from "hono";

import { validated } from "../lib/validated.ts";
import { createApiKeySchema } from "../schemas/api-keys.ts";
import { createApiKey, listApiKeys, revokeApiKey } from "../services/api-keys.ts";
import { requireRole, signedInUser } from "./middleware/roles.ts";

/**
 * « Réglages › Clés API »: the signed-in administrator's own keys. A session
 * only: a key opens `/api/v1` and nothing else, so none can create another.
 */
export function apiKeysRoutes(deps: Pick<ServiceDeps, "db">) {
	return new Hono<SessionEnv>()
		.use(requireRole("admin"))
		.get("/", async (c) => c.json({ data: await listApiKeys(deps, signedInUser(c).id) }, 200))
		.post("/", validated("json", createApiKeySchema), async (c) =>
			c.json({ data: await createApiKey(deps, signedInUser(c).id, c.req.valid("json")) }, 201),
		)
		.delete("/:id", async (c) => {
			await revokeApiKey(deps, signedInUser(c).id, c.req.param("id"));

			return c.json({ data: null }, 200);
		});
}
