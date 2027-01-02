import type { publicTagSchema } from "../../schemas/v1/tags.ts";
import type { PublicApiDeps } from "./api.ts";
import type { Context } from "hono";
import type { z } from "zod";

import { Hono } from "hono";

import type { Tag } from "@archant/data/types";

import { validationError } from "../../lib/zod-error.ts";
import { tagSchema } from "../../schemas/tags.ts";
import { getPublicTag, listPublicTags } from "../../services/public-classification.ts";
import { createTag, deleteTag, updateTag } from "../../services/tags.ts";
import { PublicApiError, reachedOr, savedOrAs } from "./errors.ts";
import { pathId, permitted, requiredObject } from "./parameters.ts";

/** Sure's `tag_json`, whose times keep their milliseconds. */
const tagOf = ({
	id,
	name,
	color,
	createdAt,
	updatedAt,
}: Tag): z.input<typeof publicTagSchema> => ({
	id,
	name,
	color,
	created_at: new Date(createdAt).toISOString(),
	updated_at: new Date(updatedAt).toISOString(),
});

const FIELDS = ["name", "color"] as const;

const FIELD_NAMES = { name: "Name", color: "Color" };

// This controller writes its sentence in `error`, without a `message`.
const unknownTag = () => new PublicApiError(404, "Tag not found");

const refusal = (problems: string[]) => new PublicApiError(422, problems.join(", "));

/** The fields sent, a null colour read as none. */
async function sentTag(c: Context) {
	const { name, color } = permitted(await requiredObject(c, "tag", FIELDS), FIELDS);

	return { name: name === null ? "" : name, color: color ?? undefined };
}

export function publicTagsRoutes(deps: PublicApiDeps) {
	const reached = async (c: Context) =>
		reachedOr(unknownTag(), async () => getPublicTag(deps, pathId(c)));

	return new Hono()
		.get("/", async (c) => c.json((await listPublicTags(deps)).map(tagOf), 200))
		.get("/:id", async (c) => c.json(tagOf(await reached(c)), 200))
		.post("/", async (c) => {
			const { name = "", color } = await sentTag(c);
			const created = await savedOrAs(FIELD_NAMES, refusal, async () => {
				const input = tagSchema.safeParse({ name, color });

				if (!input.success) {
					throw validationError(input.error);
				}

				return createTag(deps, input.data);
			});

			return c.json(tagOf(await getPublicTag(deps, created.id)), 201);
		})
		.on(["PATCH", "PUT"], "/:id", async (c) => {
			const { id } = await reached(c);
			const given = await sentTag(c);

			await savedOrAs(FIELD_NAMES, refusal, async () => {
				const input = tagSchema.partial().safeParse(given);

				if (!input.success) {
					throw validationError(input.error);
				}

				return updateTag(deps, id, input.data);
			});

			return c.json(tagOf(await getPublicTag(deps, id)), 200);
		})
		.delete("/:id", async (c) => {
			const { id } = await reached(c);
			await deleteTag(deps, id);

			return c.body(null, 204);
		});
}
