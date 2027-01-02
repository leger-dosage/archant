import { z } from "zod";

import {
	publicAccountListSchema,
	publicAccountSchema,
	publicAccountUpdateSchema,
} from "../schemas/v1/accounts.ts";
import {
	publicAttachmentListSchema,
	publicAttachmentUploadSchema,
} from "../schemas/v1/attachments.ts";
import {
	publicCategoryCreateSchema,
	publicCategoryListSchema,
	publicCategorySchema,
} from "../schemas/v1/categories.ts";
import {
	publicMerchantImportSchema,
	publicMerchantImportedSchema,
	publicMerchantListSchema,
	publicMerchantSchema,
} from "../schemas/v1/merchants.ts";
import { publicSplitSchema, publicSplitWriteSchema } from "../schemas/v1/splits.ts";
import {
	publicTagCreateSchema,
	publicTagListSchema,
	publicTagSchema,
	publicTagUpdateSchema,
} from "../schemas/v1/tags.ts";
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
	error: z
		.string()
		.describe(
			"A stable code, such as validation_failed. For tags, and a merchant not found, a sentence instead.",
		),
	message: z.string().optional().describe("Absent when error is a sentence."),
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

/** A body that carries files. */
const form = (schema: z.ZodType) => ({
	required: true,
	content: { "multipart/form-data": { schema: schemaOf(schema) } },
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

const ATTACHMENT_ID = {
	name: "attachmentId",
	in: "path",
	required: true,
	schema: { type: "string" },
};

const NO_CONTENT = { description: "It is deleted." };

const INCLUDE_DISABLED = query(
	"include_disabled",
	z.boolean(),
	"Deactivated accounts too; left out by default.",
);

/** The answers every route shares: the key's check, and its owner's permissions. */
const refusals = (...statuses: (400 | 403 | 404 | 422)[]) => {
	const descriptions = {
		400: "The body cannot be read, or lacks its resource's key.",
		403: "The key is read-only, or its owner may not change this resource.",
		404: "Nothing the key's owner can read has this id.",
		422: "A value is refused; message says why, and errors lists each problem where Sure does.",
	};

	return {
		"401": json(errorSchema, "The key is missing, unknown or revoked."),
		// A route that reads a body is one that can answer 400.
		...(statuses.includes(400)
			? { "413": json(errorSchema, "The body is larger than the route takes.") }
			: {}),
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

const splitUpdate = {
	tags: ["Splits"],
	summary: "Replace every line of a split, named by the transaction or one of its lines",
	parameters: [ID],
	requestBody: body(publicSplitWriteSchema),
	responses: {
		"200": json(publicSplitSchema, "The split as replaced."),
		...refusals(400, 403, 404, 422),
	},
};

const tagUpdate = {
	tags: ["Tags"],
	summary: "Rename or recolour a tag",
	parameters: [ID],
	requestBody: body(publicTagUpdateSchema),
	responses: {
		"200": json(publicTagSchema, "The tag as updated."),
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
		"/transactions/{id}/split": {
			get: {
				tags: ["Splits"],
				summary: "Show a split, named by the transaction or one of its lines",
				parameters: [ID],
				responses: {
					"200": json(publicSplitSchema, "The split."),
					...refusals(404),
				},
			},
			post: {
				tags: ["Splits"],
				summary: "Split a transaction into lines that sum to it",
				parameters: [ID],
				requestBody: body(publicSplitWriteSchema),
				responses: {
					"201": json(publicSplitSchema, "The split."),
					...refusals(400, 403, 404, 422),
				},
			},
			patch: splitUpdate,
			put: splitUpdate,
			delete: {
				tags: ["Splits"],
				summary: "Delete a split's lines; the transaction counts again",
				parameters: [ID],
				responses: { "204": NO_CONTENT, ...refusals(403, 404, 422) },
			},
		},
		"/transactions/{id}/attachments": {
			post: {
				tags: ["Attachments"],
				summary: "Attach files, all or none; one already attached is not added again",
				parameters: [ID],
				requestBody: form(publicAttachmentUploadSchema),
				responses: {
					"200": json(publicAttachmentListSchema, "The attachment of each distinct file sent."),
					...refusals(400, 403, 404, 422),
				},
			},
		},
		"/transactions/{id}/attachments/{attachmentId}": {
			delete: {
				tags: ["Attachments"],
				summary: "Delete an attachment",
				parameters: [ID, ATTACHMENT_ID],
				responses: { "204": NO_CONTENT, ...refusals(403, 404) },
			},
		},
		"/categories": {
			get: {
				tags: ["Categories"],
				summary: "List categories by name",
				parameters: [
					...PAGE,
					query("roots_only", z.boolean(), "Only the top-level ones."),
					query("parent_id", z.uuid(), "Only this category's subcategories."),
				],
				responses: {
					"200": json(publicCategoryListSchema, "A page of categories."),
					...refusals(422),
				},
			},
			post: {
				tags: ["Categories"],
				summary: "Create a category",
				requestBody: body(publicCategoryCreateSchema),
				responses: {
					"201": json(publicCategorySchema, "The category created."),
					...refusals(400, 403, 422),
				},
			},
		},
		"/categories/{id}": {
			get: {
				tags: ["Categories"],
				summary: "Show a category",
				parameters: [ID],
				responses: {
					"200": json(publicCategorySchema, "The category."),
					...refusals(404),
				},
			},
		},
		"/merchants": {
			get: {
				tags: ["Merchants"],
				summary: "List every merchant by name",
				responses: {
					"200": json(publicMerchantListSchema, "The merchants, without pages."),
					...refusals(),
				},
			},
			post: {
				tags: ["Merchants"],
				summary: "Create the merchants of a CSV file",
				requestBody: form(publicMerchantImportSchema),
				responses: {
					"201": json(publicMerchantImportedSchema, "What the file added."),
					...refusals(400, 403, 422),
				},
			},
		},
		"/merchants/{id}": {
			get: {
				tags: ["Merchants"],
				summary: "Show a merchant",
				parameters: [ID],
				responses: {
					"200": json(publicMerchantSchema, "The merchant."),
					...refusals(404),
				},
			},
		},
		"/merchants/{id}/logo": {
			get: {
				tags: ["Merchants"],
				summary: "Sure's logo of a merchant; Archant stores none",
				parameters: [ID],
				responses: {
					...refusals(),
					"404": { description: "Always, without a body." },
				},
			},
		},
		"/tags": {
			get: {
				tags: ["Tags"],
				summary: "List every tag by name",
				responses: {
					"200": json(publicTagListSchema, "The tags, without pages."),
					...refusals(),
				},
			},
			post: {
				tags: ["Tags"],
				summary: "Create a tag",
				requestBody: body(publicTagCreateSchema),
				responses: {
					"201": json(publicTagSchema, "The tag created."),
					...refusals(400, 403, 422),
				},
			},
		},
		"/tags/{id}": {
			get: {
				tags: ["Tags"],
				summary: "Show a tag",
				parameters: [ID],
				responses: {
					"200": json(publicTagSchema, "The tag."),
					...refusals(404),
				},
			},
			patch: tagUpdate,
			put: tagUpdate,
			delete: {
				tags: ["Tags"],
				summary: "Delete a tag; the transactions that carry it lose it",
				parameters: [ID],
				responses: { "204": NO_CONTENT, ...refusals(403, 404) },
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
