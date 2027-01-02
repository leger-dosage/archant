import { z } from "zod";

/** Sure's `merchant_json`, field by field. */
export const publicMerchantSchema = z.object({
	id: z.string(),
	name: z.string(),
	logo_url: z.null().describe("Always null: Archant stores no logo."),
	type: z.literal("FamilyMerchant"),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
});

export const publicMerchantListSchema = z.array(publicMerchantSchema);

/** What a creation sends, for the description: a form, not JSON. */
export const publicMerchantImportSchema = z.object({
	file: z
		.file()
		.describe(
			"A CSV file separated by commas, sent as text/csv, with a name column and optional color and website_url columns. 10 MB and 10,000 rows at most.",
		),
});

export const publicMerchantImportedSchema = z.object({
	imported: z.number().int(),
	skipped: z.number().int().describe("Rows whose name exists already, or with a refused value."),
	merchants: z.array(publicMerchantSchema).describe("Those created."),
});
