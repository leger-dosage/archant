import { z } from "zod";

/** Sure's `tag_json`, field by field. */
export const publicTagSchema = z.object({
	id: z.string(),
	name: z.string(),
	color: z.string().describe('Such as "#e99537".'),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
});

export const publicTagListSchema = z.array(publicTagSchema);

const color = z.string().optional();

/** What a creation sends, for the description; the route reads it as Sure. */
export const publicTagCreateSchema = z.object({
	tag: z.object({
		name: z.string(),
		color: color.describe('Such as "#e99537"; one of ten at random by default.'),
	}),
});

export const publicTagUpdateSchema = z.object({
	tag: z.object({ name: z.string().optional(), color }),
});
