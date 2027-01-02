import { z } from "zod";

import { paginationSchema } from "./pagination.ts";
import { namedAccountSchema } from "./transactions.ts";

/** Sure's `_valuation` view, field by field. */
export const publicValuationSchema = z.object({
	id: z.string(),
	date: z.iso.date(),
	amount: z
		.string()
		.describe(
			'The balance as text, such as "1 234,50 €", positive for what a liability owes. Sure gives no minor units here.',
		),
	currency: z.string().describe("ISO 4217 code."),
	notes: z.string().nullable(),
	kind: z
		.enum(["opening_anchor", "reconciliation", "current_anchor"])
		.describe("opening_anchor starts the account; current_anchor is the bank's balance."),
	account: namedAccountSchema,
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
});

export const publicValuationListSchema = z.object({
	valuations: z.array(publicValuationSchema),
	pagination: paginationSchema,
});

const amount = z
	.union([z.string(), z.number()])
	.describe('The balance at the end of the day, with a decimal point, such as "1234.50".');

/** What a creation sends, for the description; the route reads it as Sure. */
export const publicValuationCreateSchema = z.object({
	valuation: z.object({
		account_id: z.string(),
		date: z.iso.date().describe("Up to a year ahead."),
		amount,
		notes: z.string().nullable().optional(),
	}),
	upsert: z
		.boolean()
		.optional()
		.describe("True answers 200 rather than 201 when a balance on that date was replaced."),
});

/** What an update sends: the amount and the date together, the notes, or both. */
export const publicValuationUpdateSchema = z.object({
	valuation: z.object({
		date: z.iso.date().optional(),
		amount: amount.optional(),
		notes: z.string().nullable().optional(),
	}),
});
