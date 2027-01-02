import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { MAX_ATTACHMENT_BYTES } from "@archant/data/attachments";

import { MAX_ATTACHMENTS_BODY_BYTES } from "../../lib/body-limit.ts";
import { publicAttachmentListSchema } from "../../schemas/v1/attachments.ts";
import { apiKey, callApi, foreignAccount, insertLine, sendForm } from "../../testing/api-key.ts";
import {
	expense,
	openAccount,
	postTransaction,
	request,
	useSignedInApp,
} from "../../testing/app.ts";

useSignedInApp();

let key: string;

beforeAll(async () => {
	({ key } = await apiKey());
});

type Content = string | Uint8Array<ArrayBuffer>;

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG of its own, `size` bytes long. */
function png(seed: number, size = 16) {
	const bytes = new Uint8Array(size);
	bytes.set(PNG);
	bytes[size - 1] = seed;

	return bytes;
}

const created = z.object({ data: z.object({ id: z.string() }) });

async function transaction() {
	const { body } = await postTransaction((await openAccount()).id, expense);

	return created.parse(body).data.id;
}

async function send(id: string, files: (Content | null)[], field = "attachments[]") {
	const form = new FormData();

	for (const [index, file] of files.entries()) {
		form.append(field, file === null ? "text" : new File([file], `ticket-${index}.png`));
	}

	return sendForm(key, `/transactions/${id}/attachments`, form);
}

async function attached(id: string, files: Content[]) {
	const { status, body } = await send(id, files);
	expect(status, JSON.stringify(body)).toBe(200);

	return publicAttachmentListSchema.parse(body).attachments;
}

const listed = async (id: string) => {
	const { body } = await request("GET", `/api/transactions/${id}/attachments`);

	return z
		.object({ data: z.array(z.object({ id: z.string() })) })
		.parse(body)
		.data.map(({ id: attachmentId }) => attachmentId);
};

/** A transaction of another administrator's account. */
async function sharedLine(permission: "read_only" | "read_write") {
	const account = await foreignAccount(permission);
	const [id = ""] = await insertLine(account.id);

	return id;
}

const refused = (message: string) => ({
	status: 422,
	body: { error: "validation_failed", message, errors: [message] },
});

describe("/api/v1/transactions/:id/attachments", () => {
	it("attaches several files, which the interface lists", async () => {
		const id = await transaction();

		const items = await attached(id, [png(1), "%PDF-1.7\n"]);

		expect(items).toMatchObject([
			{ filename: "ticket-0.png", content_type: "image/png", byte_size: 16 },
			{ content_type: "application/pdf" },
		]);
		await expect(listed(id)).resolves.toEqual(items.map((item) => item.id));
	});

	it("answers the attachment already there for a file sent again", async () => {
		const id = await transaction();
		const [first] = await attached(id, [png(1), png(1)]);

		vi.setSystemTime(new Date("2026-09-21T10:00:01Z"));
		const again = await attached(id, [png(2), png(1)]);

		expect(again).toHaveLength(2);
		expect(again[1]).toEqual(first);
		await expect(listed(id)).resolves.toEqual([first?.id, again[0]?.id]);
	});

	it.each([
		["file 2 is empty", [png(1), ""]],
		["file 2 has unsupported format", [png(1), "<html>"]],
		["file 1 is too large (maximum 10MB)", [png(1, MAX_ATTACHMENT_BYTES + 1)]],
		["Cannot exceed 10 attachments per transaction", Array.from({ length: 11 }, (_, n) => png(n))],
		["Send at most 20 files per request", Array.from({ length: 21 }, () => png(1))],
		["No files selected for upload", []],
		["No files selected for upload", [png(1), null]],
	])("refuses them all: %s", async (message, files) => {
		const id = await transaction();

		await expect(send(id, files)).resolves.toEqual(refused(message));
		await expect(listed(id)).resolves.toEqual([]);
	});

	it("takes more than the other routes, up to 25 MB", async () => {
		const id = await transaction();

		await expect(attached(id, [png(1, MAX_ATTACHMENT_BYTES)])).resolves.toHaveLength(1);
		await expect(send(id, [png(1, MAX_ATTACHMENTS_BODY_BYTES)])).resolves.toMatchObject({
			status: 413,
			body: { message: "The request body is larger than 25 MB." },
		});
	});

	it("keeps the common limit for a body that carries no file, and refuses a read-only key unread", async () => {
		const id = await transaction();
		const reader = await apiKey("read");
		const long = { text: "a".repeat(70_000) };

		await expect(
			callApi(key, "POST", `/transactions/${id}/attachments`, long),
		).resolves.toMatchObject({ status: 413 });
		await expect(
			callApi(reader.key, "POST", `/transactions/${id}/attachments`, long),
		).resolves.toMatchObject({ status: 403, body: { error: "insufficient_scope" } });
	});

	it("deletes one, and answers 404 for another transaction's", async () => {
		const [id, other] = [await transaction(), await transaction()];
		const [item] = await attached(id, [png(1)]);
		const remove = async (from: string) =>
			callApi(key, "DELETE", `/transactions/${from}/attachments/${item?.id}`);

		await expect(remove(other)).resolves.toEqual({
			status: 404,
			body: { error: "not_found", message: "Attachment not found" },
		});
		await expect(remove(id)).resolves.toEqual({ status: 204, body: null });
		await expect(listed(id)).resolves.toEqual([]);
		expect((await remove("nope")).status).toBe(404);
	});
});

describe("permissions", () => {
	it("lets an annotator add a file, and not delete it; a reader, neither", async () => {
		const annotated = await sharedLine("read_write");
		const [item] = await attached(annotated, [png(1)]);
		await expect(
			callApi(key, "DELETE", `/transactions/${annotated}/attachments/${item?.id}`),
		).resolves.toEqual({
			status: 403,
			body: {
				error: "forbidden",
				message: "You do not have permission to delete this attachment",
			},
		});

		await expect(send(await sharedLine("read_only"), [png(1)])).resolves.toMatchObject({
			status: 403,
		});
	});
});
