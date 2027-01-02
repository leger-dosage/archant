import { z } from "zod";

import { ACCOUNT_TYPE_IDS, CLASSIFICATIONS } from "@archant/data/account-types";

import { paginationSchema } from "./pagination.ts";

/** Sure's `_account` view, field by field. */
export const publicAccountSchema = z.object({
	id: z.string(),
	name: z.string(),
	balance: z
		.string()
		.describe('Today\'s balance as text, such as "1 234,50 €". Compute with balance_cents.'),
	balance_cents: z
		.number()
		.int()
		.describe(
			"Today's balance in the currency's minor unit, such as 123450 for 1 234,50 €. Positive for what a liability owes.",
		),
	cash_balance: z.string().describe("The part not invested, as text."),
	cash_balance_cents: z.number().int().describe("The part not invested, in the minor unit."),
	currency: z.string().describe("ISO 4217 code."),
	classification: z.enum(CLASSIFICATIONS),
	account_type: z.enum(ACCOUNT_TYPE_IDS),
	subtype: z.string().nullable(),
	status: z.enum(["active", "disabled"]),
	exclude_from_reports: z.boolean(),
	institution_name: z.string().nullable(),
	institution_domain: z.string().nullable(),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
});

export const publicAccountListSchema = z.object({
	accounts: z.array(publicAccountSchema),
	pagination: paginationSchema,
});

/** What an update may send, for the description; the route reads it field by field, as Sure. */
export const publicAccountUpdateSchema = z.object({
	account: z.object({
		name: z.string().optional(),
		institution_name: z.string().nullable().optional(),
		institution_domain: z.string().nullable().optional(),
		exclude_from_reports: z.boolean().optional(),
	}),
});
