import { z } from "zod";

import {
	ATTACHMENT_CONTENT_TYPES,
	MAX_ATTACHMENTS_PER_TRANSACTION,
} from "@archant/data/attachments";

/** Sure's `metadata`, field by field. */
export const publicAttachmentListSchema = z.object({
	attachments: z.array(
		z.object({
			id: z.string(),
			filename: z.string(),
			content_type: z.enum(ATTACHMENT_CONTENT_TYPES),
			byte_size: z.number().int(),
		}),
	),
});

/** What a request sends, for the description: a form, not JSON. */
export const publicAttachmentUploadSchema = z.object({
	"attachments[]": z
		.array(z.file())
		.describe(
			`Images or PDF files of 10 MB at most, ${MAX_ATTACHMENTS_PER_TRANSACTION} per transaction, 25 MB per request.`,
		),
});
