import { z } from "zod";

import { CATEGORY_ICONS } from "@archant/data/category-presets";

import { paginationSchema } from "./pagination.ts";

/** Sure's `_category` view, field by field. */
export const publicCategorySchema = z.object({
	id: z.string(),
	name: z.string(),
	color: z.string().describe('Such as "#e99537"; a subcategory has its parent\'s.'),
	icon: z.string().describe("The name of a Lucide icon."),
	parent: z.object({ id: z.string(), name: z.string() }).nullable(),
	subcategories_count: z.number().int(),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
});

export const publicCategoryListSchema = z.object({
	categories: z.array(publicCategorySchema),
	pagination: paginationSchema,
});

/** What a creation sends, for the description; the route reads it as Sure. */
export const publicCategoryCreateSchema = z.object({
	category: z.object({
		name: z.string(),
		color: z
			.string()
			.optional()
			.describe(
				'Such as "#e99537"; one of ten at random by default, the parent\'s under a parent.',
			),
		icon: z.enum(CATEGORY_ICONS).optional().describe("Suggested from an English name by default."),
		parent_id: z.string().nullable().optional().describe("A top-level category."),
	}),
});
