import type { publicCategorySchema } from "../../schemas/v1/categories.ts";
import type { PublicCategory } from "../../services/public-classification.ts";
import type { PublicApiDeps } from "./api.ts";
import type { z } from "zod";

import { Hono } from "hono";

import { suggestedIcon } from "../../domain/category-icon.ts";
import { iso8601 } from "../../domain/dates.ts";
import { validationError } from "../../lib/zod-error.ts";
import { createCategorySchema } from "../../schemas/categories.ts";
import { createCategory } from "../../services/categories.ts";
import { getPublicCategory, listPublicCategories } from "../../services/public-classification.ts";
import { PublicApiError, notFound, reachedOr, savedOrAs } from "./errors.ts";
import {
	idFilter,
	idOf,
	pageRequest,
	paginationOf,
	pathId,
	permitted,
	presence,
	queryValue,
	readBoolean,
	requiredObject,
} from "./parameters.ts";

/** Sure's `_category` view. */
const categoryOf = (category: PublicCategory): z.input<typeof publicCategorySchema> => ({
	id: category.id,
	name: category.name,
	color: category.color,
	icon: category.icon,
	parent: category.parent,
	subcategories_count: category.childCount,
	created_at: iso8601(category.createdAt),
	updated_at: iso8601(category.updatedAt),
});

const FIELDS = ["name", "color", "icon", "parent_id"] as const;

const FIELD_NAMES = { name: "Name", color: "Color", icon: "Icon", parentId: "Parent" };

/** This controller names its refusals otherwise than the others, and lists no `errors`. */
const unprocessable = (message: string) => new PublicApiError(422, "unprocessable_entity", message);

export function publicCategoriesRoutes(deps: PublicApiDeps) {
	return new Hono()
		.get("/", async (c) => {
			const { items, page } = await listPublicCategories(
				deps,
				{
					rootsOnly: readBoolean("roots_only", queryValue(c, "roots_only")) ?? false,
					parentId: idFilter(c, "parent_id"),
				},
				pageRequest(c),
			);

			return c.json({ categories: items.map(categoryOf), pagination: paginationOf(page) }, 200);
		})
		.get("/:id", async (c) => {
			const found = await reachedOr(notFound("Category"), async () =>
				getPublicCategory(deps, pathId(c)),
			);

			return c.json(categoryOf(found), 200);
		})
		.post("/", async (c) => {
			const given = permitted(await requiredObject(c, "category", FIELDS), FIELDS);
			const parentId = idOf(given.parent_id);

			if (parentId !== undefined) {
				await reachedOr(unprocessable("Parent must be a category in your family"), async () =>
					getPublicCategory(deps, parentId),
				);
			}

			const name = given.name ?? "";
			const created = await savedOrAs(
				FIELD_NAMES,
				(problems) => unprocessable(problems.join(", ")),
				async () => {
					const input = createCategorySchema.safeParse({
						name,
						color: given.color ?? undefined,
						icon: presence(given.icon) ?? suggestedIcon(name),
						parentId: parentId ?? null,
					});

					if (!input.success) {
						throw validationError(input.error);
					}

					return createCategory(deps, input.data);
				},
			);

			return c.json(categoryOf(await getPublicCategory(deps, created.id)), 201);
		});
}
