import type { publicAttachmentListSchema } from "../../schemas/v1/attachments.ts";
import type { PublicApiDeps } from "./api.ts";
import type { Context } from "hono";
import type { z } from "zod";

import { Hono } from "hono";

import { MAX_ATTACHMENTS_PER_TRANSACTION } from "@archant/data/attachments";

import { AppError } from "../../lib/errors.ts";
import { requireAccount } from "../../services/account-access.ts";
import { removeAttachment, uploadAttachments } from "../../services/attachments.ts";
import { getPublicTransaction } from "../../services/public-transactions.ts";
import { forbidden, invalid, notFound, reachedOr } from "./errors.ts";
import { pathId, sentFiles } from "./parameters.ts";

/** Sure's `MAX_UPLOAD_PARTS`: every file may be sent twice. */
const MAX_FILES = 2 * MAX_ATTACHMENTS_PER_TRANSACTION;

/** Sure's sentence for a refused file, by the code `uploadAttachments` names it with. */
const PROBLEMS: Record<string, (position: string) => string> = {
	attachment_empty: (position) => `file ${position} is empty`,
	attachment_too_large: (position) => `file ${position} is too large (maximum 10MB)`,
	attachment_type: (position) => `file ${position} has unsupported format`,
	attachment_limit: () =>
		`Cannot exceed ${MAX_ATTACHMENTS_PER_TRANSACTION} attachments per transaction`,
};

async function uploaded<Saved>(write: () => Promise<Saved>): Promise<Saved> {
	try {
		return await write();
	} catch (error) {
		const [field] = error instanceof AppError ? (error.fields ?? []) : [];
		const sentence = field === undefined ? undefined : PROBLEMS[field.code]?.(field.path);

		throw sentence === undefined ? error : invalid(sentence);
	}
}

export function publicAttachmentsRoutes(deps: PublicApiDeps) {
	const reached = async (c: Context, access: "annotate" | "edit", refusal: string) => {
		const unknown = notFound("Transaction");
		const found = await reachedOr(unknown, async () => getPublicTransaction(deps, pathId(c)));
		await reachedOr(
			unknown,
			async () => requireAccount(deps, found.accountId, access),
			forbidden(refusal),
		);

		return found.id;
	};

	return new Hono()
		.post("/:id/attachments", async (c) => {
			const id = await reached(c, "annotate", "You do not have write access to this account");
			const sent = await sentFiles(c, "attachments");
			const files = sent.filter((file) => typeof file !== "string");

			if (sent.length === 0 || files.length < sent.length) {
				throw invalid("No files selected for upload");
			}

			if (files.length > MAX_FILES) {
				throw invalid(`Send at most ${MAX_FILES} files per request`);
			}

			const contents = await Promise.all(
				files.map(async (file) => ({
					name: file.name,
					bytes: new Uint8Array(await file.arrayBuffer()),
				})),
			);
			const items = await uploaded(async () => uploadAttachments(deps, id, contents));
			const body: z.input<typeof publicAttachmentListSchema> = {
				attachments: items.map((item) => ({
					id: item.id,
					filename: item.filename,
					content_type: item.contentType,
					byte_size: item.byteSize,
				})),
			};

			return c.json(body, 200);
		})
		.delete("/:id/attachments/:attachmentId", async (c) => {
			// Sure lets an annotator add a file, and only an editor delete one.
			const id = await reached(c, "edit", "You do not have permission to delete this attachment");
			await reachedOr(notFound("Attachment"), async () =>
				removeAttachment(deps, id, pathId(c, "attachmentId")),
			);

			return c.body(null, 204);
		});
}
