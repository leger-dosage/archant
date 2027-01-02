import { z } from "zod";

import {
	publicAccountListSchema,
	publicAccountSchema,
	publicAccountUpdateSchema,
} from "../schemas/v1/accounts.ts";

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
	},
};
