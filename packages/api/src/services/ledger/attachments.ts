import type { ServiceDeps } from "../deps.ts";
import type { Origin, Transaction } from "./shared.ts";
import type { SQLWrapper } from "drizzle-orm";

import { and, asc, eq, inArray } from "drizzle-orm";

import type { AttachmentContentType } from "@archant/data/attachments";
import { MAX_ATTACHMENTS_PER_TRANSACTION } from "@archant/data/attachments";
import { transactionAttachments } from "@archant/data/schema/transaction-attachments";
import { transactions } from "@archant/data/schema/transactions";

import { AppError } from "../../lib/errors.ts";
import { requireEntry } from "../account-access.ts";

/** An attachment as its transaction's sheet lists it, without its bytes. */
export type AttachmentItem = {
	id: string;
	transactionId: string;
	filename: string;
	contentType: AttachmentContentType;
	byteSize: number;
	createdAt: number;
};

/** An attachment with its bytes, as it is served. */
export type AttachmentFile = Pick<AttachmentItem, "filename" | "contentType" | "byteSize"> & {
	content: Buffer;
};

/** A file to attach, its name cleaned and its type read from its bytes by the caller. */
export type NewAttachment = {
	filename: string;
	contentType: AttachmentContentType;
	bytes: Uint8Array;
};

const itemColumns = {
	id: transactionAttachments.id,
	transactionId: transactionAttachments.transactionId,
	filename: transactionAttachments.filename,
	contentType: transactionAttachments.contentType,
	byteSize: transactionAttachments.byteSize,
	createdAt: transactionAttachments.createdAt,
};

const notFound = () => new AppError("NOT_FOUND", "No transaction has this id.");

const attachmentNotFound = () => new AppError("NOT_FOUND", "No attachment has this id.");

const sameBytes = (one: Uint8Array, other: Uint8Array) => Buffer.compare(one, other) === 0;

/** Throws `NOT_FOUND` unless `id` names a transaction, a split's parent or line included. */
async function requireTransaction(db: Pick<Transaction, "select">, id: string): Promise<void> {
	const row = await db
		.select({ id: transactions.entryId })
		.from(transactions)
		.where(eq(transactions.entryId, id))
		.get();

	if (row === undefined) {
		throw notFound();
	}
}

/** Refuses a transaction that would hold `count` files. */
function refuseOverLimit(count: number): void {
	if (count > MAX_ATTACHMENTS_PER_TRANSACTION) {
		throw new AppError("VALIDATION_ERROR", "The request is invalid.", [
			{ path: "file", code: "attachment_limit" },
		]);
	}
}

/** `file` as the list shows it, before it is stored. */
const itemOf = (transactionId: string, file: NewAttachment, createdAt: number): AttachmentItem => ({
	id: crypto.randomUUID(),
	transactionId,
	filename: file.filename,
	contentType: file.contentType,
	byteSize: file.bytes.byteLength,
	createdAt,
});

const rowOf = (item: AttachmentItem, { bytes }: NewAttachment) => ({
	...item,
	content: Buffer.from(bytes),
});

/**
 * Attaches a file to the transaction `transactionId` and returns it as the
 * list shows it. The count is read in the same immediate transaction as the
 * insert, so two uploads at nine files cannot both pass. No balance moves.
 * Throws `NOT_FOUND` for an unknown transaction, and `VALIDATION_ERROR` on
 * `file` with `attachment_limit` once it holds `MAX_ATTACHMENTS_PER_TRANSACTION`.
 */
export async function addAttachment(
	deps: ServiceDeps,
	transactionId: string,
	file: NewAttachment,
	_options: { origin: Origin },
): Promise<AttachmentItem> {
	return deps.db.transaction(
		async (tx) => {
			await requireEntry({ ...deps, db: tx }, transactionId, "annotate");
			await requireTransaction(tx, transactionId);

			// Ten rows at most: reading their ids costs no more than counting them.
			const held = await tx
				.select({ id: transactionAttachments.id })
				.from(transactionAttachments)
				.where(eq(transactionAttachments.transactionId, transactionId));

			refuseOverLimit(held.length + 1);

			const item = itemOf(transactionId, file, Date.now());
			await tx.insert(transactionAttachments).values(rowOf(item, file));

			return item;
		},
		{ behavior: "immediate" },
	);
}

/**
 * Attaches every file of `files` or none, one already attached, or sent
 * twice, kept once: a script that retries adds nothing. Returns each
 * distinct file's attachment, in the order sent. Sure compares SHA-256
 * digests it stores; here only the files of the same size are read, within
 * the transaction. Throws as `addAttachment`.
 */
export async function addMissingAttachments(
	deps: ServiceDeps,
	transactionId: string,
	files: readonly NewAttachment[],
	_options: { origin: Origin },
): Promise<AttachmentItem[]> {
	const distinct = files.filter(
		(file, index) => !files.slice(0, index).some((earlier) => sameBytes(earlier.bytes, file.bytes)),
	);

	return deps.db.transaction(
		async (tx) => {
			await requireEntry({ ...deps, db: tx }, transactionId, "annotate");
			await requireTransaction(tx, transactionId);

			const held = await tx
				.select(itemColumns)
				.from(transactionAttachments)
				.where(eq(transactionAttachments.transactionId, transactionId))
				.orderBy(asc(transactionAttachments.createdAt), asc(transactionAttachments.id));
			const sameSize = await tx
				.select({ id: transactionAttachments.id, content: transactionAttachments.content })
				.from(transactionAttachments)
				.where(
					and(
						eq(transactionAttachments.transactionId, transactionId),
						inArray(
							transactionAttachments.byteSize,
							distinct.map(({ bytes }) => bytes.byteLength),
						),
					),
				);
			const identical = ({ bytes }: NewAttachment) => {
				const ids = new Set(
					sameSize.filter(({ content }) => sameBytes(content, bytes)).map(({ id }) => id),
				);

				return held.find(({ id }) => ids.has(id));
			};
			const now = Date.now();
			const attached = distinct.map((file, index) => {
				const known = identical(file);

				// One millisecond apart, so the list keeps the order they were sent in.
				return { file, known, item: known ?? itemOf(transactionId, file, now + index) };
			});
			const added = attached.filter(({ known }) => known === undefined);

			refuseOverLimit(held.length + added.length);

			if (added.length > 0) {
				await tx
					.insert(transactionAttachments)
					.values(added.map(({ item, file }) => rowOf(item, file)));
			}

			return attached.map(({ item }) => item);
		},
		{ behavior: "immediate" },
	);
}

/**
 * The attachments of the transaction `transactionId`, oldest first: ten at
 * most, so never paginated. Throws `NOT_FOUND` for an unknown transaction.
 */
export async function listAttachments(
	deps: ServiceDeps,
	transactionId: string,
): Promise<AttachmentItem[]> {
	await requireTransaction(deps.db, transactionId);

	return deps.db
		.select(itemColumns)
		.from(transactionAttachments)
		.where(eq(transactionAttachments.transactionId, transactionId))
		.orderBy(asc(transactionAttachments.createdAt), asc(transactionAttachments.id));
}

/** The attachment `attachmentId` of `transactionId` with its bytes; `NOT_FOUND` otherwise. */
export async function readAttachment(
	deps: ServiceDeps,
	transactionId: string,
	attachmentId: string,
): Promise<AttachmentFile> {
	const row = await deps.db
		.select({
			filename: transactionAttachments.filename,
			contentType: transactionAttachments.contentType,
			byteSize: transactionAttachments.byteSize,
			content: transactionAttachments.content,
		})
		.from(transactionAttachments)
		.where(
			and(
				eq(transactionAttachments.id, attachmentId),
				eq(transactionAttachments.transactionId, transactionId),
			),
		)
		.get();

	if (row === undefined) {
		throw attachmentNotFound();
	}

	return row;
}

/**
 * Deletes the attachment `attachmentId` of `transactionId`, as Sure's
 * `purge`. Throws `NOT_FOUND` when that transaction holds no such attachment.
 */
export async function deleteAttachment(
	deps: ServiceDeps,
	transactionId: string,
	attachmentId: string,
	_options: { origin: Origin },
): Promise<void> {
	await deps.db.transaction(
		async (tx) => {
			await requireEntry({ ...deps, db: tx }, transactionId, "annotate");
			const deleted = await tx
				.delete(transactionAttachments)
				.where(
					and(
						eq(transactionAttachments.id, attachmentId),
						eq(transactionAttachments.transactionId, transactionId),
					),
				)
				.returning({ id: transactionAttachments.id });

			if (deleted.length === 0) {
				throw attachmentNotFound();
			}
		},
		{ behavior: "immediate" },
	);
}

/**
 * Deletes the attachments of the transactions `ids` names, a list or a
 * subquery, inside a ledger delete and before the rows: their foreign key
 * restricts, as Sure purges a destroyed transaction's.
 */
export async function deleteAttachmentsOf(
	tx: Pick<Transaction, "delete">,
	ids: readonly string[] | SQLWrapper,
): Promise<void> {
	await tx.delete(transactionAttachments).where(inArray(transactionAttachments.transactionId, ids));
}

/**
 * Moves the attachments of `fromId` onto `toId`, inside a merge: a receipt
 * never goes with the duplicate it was attached to. Past the cap if need be,
 * which only an upload checks.
 */
export async function moveAttachments(
	tx: Pick<Transaction, "update">,
	fromId: string,
	toId: string,
): Promise<void> {
	await tx
		.update(transactionAttachments)
		.set({ transactionId: toId })
		.where(eq(transactionAttachments.transactionId, fromId));
}
