import { z } from "zod";

import { MAX_SPLIT_LINES, MAX_TAGS_PER_TRANSACTION } from "../transactions.ts";
import { publicTransactionSchema } from "./transactions.ts";

/** Sure's `splits/show` view, field by field. */
export const publicSplitSchema = z.object({
	transaction_id: z.string().describe("The split transaction, whichever line was named."),
	amount: z.string().describe("The transaction's amount as text, positive for money out."),
	amount_decimal: z
		.string()
		.describe('What the lines sum to, positive for money out, such as "12.5".'),
	amount_cents: z.number().int().describe("Without its sign, in the minor unit."),
	currency: z.string().describe("ISO 4217 code."),
	children: z.array(publicTransactionSchema).describe("The lines, in the order they were sent."),
});

/** What a creation and a replacement send, for the description; the route reads it as Sure. */
export const publicSplitWriteSchema = z.object({
	split: z.object({
		splits: z
			.array(
				z.object({
					amount: z
						.union([z.string(), z.number()])
						.describe("In the sign of the transaction's amount_decimal, positive for money out."),
					name: z.string().optional().describe("The transaction's by default."),
					category_id: z.string().nullable().optional(),
					merchant_id: z.string().nullable().optional().describe("The transaction's by default."),
					tag_ids: z.array(z.string()).max(MAX_TAGS_PER_TRANSACTION).optional(),
					notes: z.string().nullable().optional(),
					excluded: z.boolean().optional().describe("Left out of budgets and reports."),
				}),
			)
			.min(1)
			.max(MAX_SPLIT_LINES)
			.describe("Every line: a replacement deletes the former ones, with what they carried."),
	}),
});
