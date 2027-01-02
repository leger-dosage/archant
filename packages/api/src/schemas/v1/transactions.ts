import { z } from "zod";

import { ACCOUNT_TYPE_IDS } from "@archant/data/account-types";

import { SURE_TRANSACTION_KINDS } from "../../domain/sure-kinds.ts";
import { SURE_NATURES } from "../../domain/sure-money.ts";
import { paginationSchema } from "./pagination.ts";

export const namedAccountSchema = z.object({
	id: z.string(),
	name: z.string(),
	account_type: z.enum(ACCOUNT_TYPE_IDS),
});

/** Sure's `_transaction` view, field by field. */
export const publicTransactionSchema = z.object({
	id: z.string(),
	entry_id: z.string().describe("The same as id."),
	date: z.iso.date(),
	amount: z
		.string()
		.describe(
			'The amount as text, positive for money out, such as "12,50 €". Compute with signed_amount_cents.',
		),
	amount_cents: z.number().int().describe("The amount without its sign, in the minor unit."),
	signed_amount_cents: z
		.number()
		.int()
		.describe("In the currency's minor unit, positive for money in, negative for money out."),
	amount_decimal: z.string().describe('Positive for money out, such as "12.5".'),
	currency: z.string().describe("ISO 4217 code, always the account's."),
	name: z.string(),
	notes: z.string().nullable(),
	external_id: z
		.string()
		.nullable()
		.describe("The identifier given at creation, or the bank's when it gives one."),
	source: z.string().nullable().describe('Who gave external_id, such as "api".'),
	user_modified: z.boolean().describe("Whether a person or a script set a field since."),
	classification: z.enum(["income", "expense"]),
	kind: z
		.enum(SURE_TRANSACTION_KINDS)
		.describe("How budgets and reports count it: a confirmed transfer's side is not standard."),
	investment_activity_label: z.string().nullable(),
	provider_type: z.null().describe("Always null: Archant does not store it."),
	security_id: z.null().describe("Always null: Archant does not store it."),
	exchange_rate: z.null().describe("Always null: a transaction is in its account's currency."),
	amount_currency: z.string().describe("The same as currency."),
	excluded: z.boolean().describe("Left out of budgets and reports."),
	split_parent: z
		.boolean()
		.describe("Its split lines carry its amount: leave it out of a sum that counts them."),
	account: namedAccountSchema,
	category: z
		.object({ id: z.string(), name: z.string(), color: z.string(), icon: z.string() })
		.nullable(),
	merchant: z
		.object({
			id: z.string(),
			name: z.string(),
			logo_url: z.null().describe("Always null: Archant stores no logo."),
		})
		.nullable(),
	tags: z.array(z.object({ id: z.string(), name: z.string(), color: z.string() })),
	transfer: z
		.object({
			id: z.string(),
			amount: z.string().describe("Without a sign, as text."),
			currency: z.string(),
			other_account: namedAccountSchema
				.nullable()
				.describe("Null when it is hidden from the key's owner."),
		})
		.nullable(),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
});

export const publicTransactionListSchema = z.object({
	transactions: z.array(publicTransactionSchema),
	pagination: paginationSchema,
});

const writable = {
	date: z.iso.date(),
	amount: z
		.union([z.string(), z.number()])
		.describe(
			'Positive for money out, unless nature says otherwise. A decimal point, such as "12.50".',
		),
	nature: z.enum(SURE_NATURES).describe("The direction; only the amount's magnitude then counts."),
	name: z.string(),
	description: z.string().describe("Read when name is absent."),
	notes: z.string().nullable(),
	category_id: z.string(),
	merchant_id: z.string(),
	tag_ids: z.array(z.string()),
	user_modified: z
		.boolean()
		.describe(
			"Accepted for Sure's clients: every field sent is already kept from syncs and rules.",
		),
};

/** What an update may send, for the description; the route reads it as Sure. */
export const publicTransactionUpdateSchema = z.object({
	transaction: z
		.object({
			...writable,
			notes: z.string().describe("An empty text clears them; null leaves them."),
			tag_ids: writable.tag_ids.describe("Replaces every tag; an empty list clears them."),
		})
		.partial(),
});

/** What a creation sends, for the description. */
export const publicTransactionCreateSchema = z.object({
	transaction: z
		.object({
			...writable,
			currency: z.string().describe("The account's, when given."),
			external_id: z
				.string()
				.describe(
					"Your own identifier. Sent again for the same account and source, it answers the transaction already recorded, unchanged; without one, a retry records a second transaction.",
				),
			source: z.string().describe('The namespace of external_id, "api" by default.'),
		})
		.partial()
		.extend({
			account_id: z.string(),
			date: writable.date,
			amount: writable.amount,
			name: writable.name,
		}),
});

export const publicTransactionDeletedSchema = z.object({ message: z.string() });
