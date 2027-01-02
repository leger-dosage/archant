import type { publicMerchantSchema } from "../../schemas/v1/merchants.ts";
import type { PublicApiDeps } from "./api.ts";
import type { z } from "zod";

import { Hono } from "hono";

import type { Merchant } from "@archant/data/types";

import { decodeText } from "../../connectors/decode.ts";
import { MAX_CSV_BYTES, maxRowsOf } from "../../schemas/csv-imports.ts";
import { columnOf, headerLookup, readCsv } from "../../services/csv-import-format.ts";
import { createMerchants } from "../../services/merchants.ts";
import { getPublicMerchant, listPublicMerchants } from "../../services/public-classification.ts";
import { PublicApiError, reachedOr } from "./errors.ts";
import { pathId, presence, sentFiles } from "./parameters.ts";

/** Sure's `merchant_json`, whose times keep their milliseconds. */
const merchantOf = (merchant: Merchant): z.input<typeof publicMerchantSchema> => ({
	id: merchant.id,
	name: merchant.name,
	logo_url: null,
	type: "FamilyMerchant",
	created_at: new Date(merchant.createdAt).toISOString(),
	updated_at: new Date(merchant.updatedAt).toISOString(),
});

/** Sure's `Import::ALLOWED_CSV_MIME_TYPES`. */
const CSV_TYPES = new Set([
	"text/csv",
	"text/plain",
	"application/vnd.ms-excel",
	"application/csv",
]);

const MAX_ROWS = maxRowsOf("merchants");

const refusedFile = (error: string, message: string) => new PublicApiError(422, error, message);

const cell = (cells: readonly string[], index: number | undefined) =>
	index === undefined ? undefined : presence(cells[index]);

/** The file's rows, one without a name left out, in Sure's order of refusals. */
async function rowsOf(file: File | string | undefined) {
	if (file === undefined || typeof file === "string") {
		throw refusedFile("missing_file", "Please provide a CSV file.");
	}

	if (file.size > MAX_CSV_BYTES) {
		throw refusedFile("file_too_large", "File is too large. Maximum size is 10MB.");
	}

	if (!CSV_TYPES.has(file.type.split(";")[0]?.trim().toLowerCase() ?? "")) {
		throw refusedFile("invalid_file_type", "Invalid file type. Please upload a CSV file.");
	}

	const table = readCsv(decodeText(new Uint8Array(await file.arrayBuffer())), ",", {
		maxRows: MAX_ROWS,
	});

	if (table === null) {
		throw refusedFile(
			"invalid_csv",
			"CSV could not be parsed: a quote is misplaced or never closed",
		);
	}

	const headers = headerLookup(table.headers);
	const column = (...names: string[]) =>
		names.map((name) => columnOf(headers, name)).find((found) => found !== undefined);
	const name = column("name");
	const color = column("color");
	const website = column("website_url", "website");

	if (name === undefined) {
		throw refusedFile("missing_column", "CSV must include a 'name' column.");
	}

	if (table.truncated) {
		throw refusedFile("too_many_rows", `CSV must hold at most ${MAX_ROWS} rows.`);
	}

	return table.rows.flatMap(({ cells }) => {
		const named = cell(cells, name);

		return named === undefined
			? []
			: [{ name: named, color: cell(cells, color), websiteUrl: cell(cells, website) }];
	});
}

export function publicMerchantsRoutes(deps: PublicApiDeps) {
	return (
		new Hono()
			.get("/", async (c) => c.json((await listPublicMerchants(deps)).map(merchantOf), 200))
			.get("/:id", async (c) => {
				const found = await reachedOr(new PublicApiError(404, "Merchant not found"), async () =>
					getPublicMerchant(deps, pathId(c)),
				);

				return c.json(merchantOf(found), 200);
			})
			// Archant stores no logo, which Sure answers without a body.
			.get("/:id/logo", (c) => c.body(null, 404))
			.post("/", async (c) => {
				const rows = await rowsOf((await sentFiles(c, "file")).at(-1));
				const { created, skipped } = await createMerchants(deps, rows);

				return c.json(
					{ imported: created.length, skipped, merchants: created.map(merchantOf) },
					201,
				);
			})
	);
}
