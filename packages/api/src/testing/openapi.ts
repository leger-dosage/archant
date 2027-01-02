import { z } from "zod";

import {
	publicAccountListSchema,
	publicAccountSchema,
	publicAccountUpdateSchema,
} from "../schemas/v1/accounts.ts";
import {
	publicTransactionCreateSchema,
	publicTransactionDeletedSchema,
	publicTransactionListSchema,
	publicTransactionSchema,
	publicTransactionUpdateSchema,
} from "../schemas/v1/transactions.ts";
import {
	publicValuationCreateSchema,
	publicValuationListSchema,
	publicValuationSchema,
	publicValuationUpdateSchema,
} from "../schemas/v1/valuations.ts";

const errorSchema = z.object({
	error: z.string().describe("A stable code, such as validation_failed."),
	message: z.string(),
	errors: z.array(z.string()).optional(),
});

const schemaOf = (schema: z.ZodType) => {
	const { $schema: _, ...described } = z.toJSONSchema(schema, { io: "output" });

	return described;
};

const json = (schema: z.ZodType, description: string) => ({
	description,
	content: { "application/json": { schema: schemaOf(schema) } },
});

const body = (schema: z.ZodType) => ({
	required: true,
	content: { "application/json": { schema: schemaOf(schema) } },
});

const query = (name: string, schema: z.ZodType, description: string) => ({
	name,
	in: "query",
	description,
	schema: schemaOf(schema),
});

const ID = { name: "id", in: "path", required: true, schema: { type: "string" } };

const PAGE = [
	query("page", z.number().int(), "1 by default; past the end, the last page is answered."),
	query("per_page", z.number().int(), "25 by default, 100 at most."),
];

const INCLUDE_DISABLED = query(
	"include_disabled",
	z.boolean(),
	"Deactivated accounts too; left out by default.",
);

/** The answers every route shares: the key's check, and its owner's permissions. */
const refusals = (...statuses: (400 | 403 | 404 | 422)[]) => {
	const descriptions = {
		400: "The body is not JSON, or lacks its resource's key.",
		403: "The key is read-only, or its owner may not change this resource.",
		404: "Nothing the key's owner can read has this id.",
		422: "A value is refused; errors says which.",
	};

	return {
		"401": json(errorSchema, "The key is missing, unknown or revoked."),
		...Object.fromEntries(
			statuses.map((status) => [String(status), json(errorSchema, descriptions[status])]),
		),
	};
};

const accountUpdate = {
	tags: ["Accounts"],
	summary: "Update an account's name, institution or exclusion from reports",
	parameters: [ID],
	requestBody: body(publicAccountUpdateSchema),
	responses: {
		"200": json(publicAccountSchema, "The account as updated."),
		...refusals(400, 403, 404, 422),
	},
};

const ids = (name: string, description: string) =>
	query(`${name}[]`, z.array(z.uuid()), `${description} Any of several, repeated.`);

const DATES = [
	query("start_date", z.iso.date(), "Included."),
	query("end_date", z.iso.date(), "Included."),
];

const TRANSACTION_FILTERS = [
	query("account_id", z.uuid(), "An account; deactivated ones are listed."),
	ids("account_ids", "Accounts."),
	query("category_id", z.uuid(), "A category, without its subcategories."),
	ids("category_ids", "Categories."),
	query("merchant_id", z.uuid(), "A merchant."),
	ids("merchant_ids", "Merchants."),
	ids("tag_ids", "Tags."),
	...DATES,
	query("min_amount", z.number(), "Included, positive for money out, as amount_decimal."),
	query("max_amount", z.number(), "Included, positive for money out, as amount_decimal."),
	query("type", z.enum(["income", "expense"]), "By the amount's sign, transfers included."),
	query("search", z.string(), "In the name, the notes and the merchant's name."),
	query("excluded", z.boolean(), "Only those left out of reports, or only the others."),
	query(
		"exclude_split_parents",
		z.boolean(),
		"Leaves split transactions out and keeps their lines: use it to sum amounts.",
	),
];

const transactionUpdate = {
	tags: ["Transactions"],
	summary: "Update a transaction; a field left out keeps its value",
	parameters: [ID],
	requestBody: body(publicTransactionUpdateSchema),
	responses: {
		"200": json(publicTransactionSchema, "The transaction as updated."),
		...refusals(400, 403, 404, 422),
	},
};

const valuationUpdate = {
	tags: ["Valuations"],
	summary: "Update a recorded balance, or its notes",
	parameters: [ID],
	requestBody: body(publicValuationUpdateSchema),
	responses: {
		"200": json(publicValuationSchema, "The balance as updated."),
		...refusals(400, 403, 404, 422),
	},
};

/** `/api/v1` as OpenAPI 3.1, whose schemas are the JSON Schema Zod writes. */
export const openApiDocument = {
	openapi: "3.1.0",
	info: {
		title: "Archant API",
		version: "v1",
		description:
			"Archant's public API, which follows Sure's. Generated from the server's schemas by packages/api/src/routes/v1/openapi.spec.ts.",
	},
	servers: [{ url: "/api/v1" }],
	security: [{ apiKey: [] }],
	components: {
		securitySchemes: {
			apiKey: {
				type: "apiKey",
				name: "X-Api-Key",
				in: "header",
				description: "An API key, created in « Réglages › Clés API ».",
			},
		},
	},
	paths: {
		"/accounts": {
			get: {
				tags: ["Accounts"],
				summary: "List accounts by name",
				parameters: [...PAGE, INCLUDE_DISABLED],
				responses: {
					"200": json(publicAccountListSchema, "A page of accounts."),
					...refusals(422),
				},
			},
		},
		"/accounts/{id}": {
			get: {
				tags: ["Accounts"],
				summary: "Show an account",
				parameters: [ID, INCLUDE_DISABLED],
				responses: {
					"200": json(publicAccountSchema, "The account."),
					...refusals(404, 422),
				},
			},
			patch: accountUpdate,
			put: accountUpdate,
		},
		"/transactions": {
			get: {
				tags: ["Transactions"],
				summary: "List transactions, newest first",
				parameters: [...PAGE, ...TRANSACTION_FILTERS],
				responses: {
					"200": json(publicTransactionListSchema, "A page of transactions."),
					...refusals(422),
				},
			},
			post: {
				tags: ["Transactions"],
				summary: "Record a transaction, once per external_id",
				requestBody: body(publicTransactionCreateSchema),
				responses: {
					"200": json(
						publicTransactionSchema,
						"external_id was already used: that transaction, unchanged.",
					),
					"201": json(publicTransactionSchema, "The transaction recorded."),
					...refusals(400, 403, 404, 422),
				},
			},
		},
		"/transactions/{id}": {
			get: {
				tags: ["Transactions"],
				summary: "Show a transaction",
				parameters: [ID],
				responses: {
					"200": json(publicTransactionSchema, "The transaction."),
					...refusals(404),
				},
			},
			patch: transactionUpdate,
			put: transactionUpdate,
			delete: {
				tags: ["Transactions"],
				summary: "Delete a transaction, a split with its lines",
				parameters: [ID],
				responses: {
					"200": json(publicTransactionDeletedSchema, "It is deleted."),
					...refusals(403, 404, 422),
				},
			},
		},
		"/valuations": {
			get: {
				tags: ["Valuations"],
				summary: "List recorded balances, newest first",
				parameters: [...PAGE, query("account_id", z.uuid(), "An account."), ...DATES],
				responses: {
					"200": json(publicValuationListSchema, "A page of balances."),
					...refusals(422),
				},
			},
			post: {
				tags: ["Valuations"],
				summary: "Record an account's balance on a date, replacing one already there",
				requestBody: body(publicValuationCreateSchema),
				responses: {
					"200": json(publicValuationSchema, "With upsert, the balance replaced."),
					"201": json(publicValuationSchema, "The balance recorded."),
					...refusals(400, 403, 404, 422),
				},
			},
		},
		"/valuations/{id}": {
			get: {
				tags: ["Valuations"],
				summary: "Show a recorded balance",
				parameters: [ID],
				responses: {
					"200": json(publicValuationSchema, "The balance."),
					...refusals(404),
				},
			},
			patch: valuationUpdate,
			put: valuationUpdate,
		},
	},
};
