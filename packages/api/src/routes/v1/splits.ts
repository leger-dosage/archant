import type { publicSplitSchema } from "../../schemas/v1/splits.ts";
import type { PublicSplit, PublicSplitLine } from "../../services/public-splits.ts";
import type { PublicTransaction } from "../../services/public-transactions.ts";
import type { PublicApiDeps } from "./api.ts";
import type { Context } from "hono";

import { Hono } from "hono";
import { z } from "zod";

import { isCurrencyCode, parseAmount, toMinorUnits } from "@archant/data/money";

import { decimalOf, formatMoney, ledgerAmount } from "../../domain/sure-money.ts";
import { AppError } from "../../lib/errors.ts";
import {
	LABEL_MAX_LENGTH,
	MAX_SPLIT_LINES,
	MAX_TAGS_PER_TRANSACTION,
	NOTES_MAX_LENGTH,
} from "../../schemas/transactions.ts";
import { requireAccount } from "../../services/account-access.ts";
import {
	createPublicSplit,
	getPublicSplit,
	getSplitTarget,
	notSplittableReason,
	removePublicSplit,
	replacePublicSplit,
} from "../../services/public-splits.ts";
import { PublicApiError, forbidden, invalid, notFound, reachedOr } from "./errors.ts";
import { bodyOf, fieldsOf, idOf, pathId, presence, readBoolean } from "./parameters.ts";
import { transactionOf } from "./transactions.ts";

/** Sure's `splits/show` view. */
function splitAnswer({ parent, children }: PublicSplit): z.input<typeof publicSplitSchema> {
	const { amount, currency } = parent;
	// Sure's sign, positive for money out, as `transactionOf`.
	const money = { amount: toMinorUnits(0 - amount), currency };

	return {
		transaction_id: parent.id,
		amount: formatMoney(money),
		amount_decimal: decimalOf(money),
		amount_cents: Math.abs(amount),
		currency,
		children: children.map(transactionOf),
	};
}

const sentLine = z.record(z.string(), z.unknown());

const sentIds = z.array(z.string());

/** `category_id` or `merchant_id`: anything but a text would otherwise be lost silently. */
function sentId(key: string, value: unknown): string | undefined {
	if (value !== undefined && value !== null && typeof value !== "string") {
		throw invalid(`${key} must be an id`);
	}

	return idOf(value);
}

function sentTagIds(value: unknown): string[] {
	const ids = sentIds.safeParse(value ?? []);

	if (!ids.success) {
		throw invalid("tag_ids must be an array of tag ids");
	}

	const distinct = [...new Set(ids.data.map(idOf).filter((id) => id !== undefined))];

	if (distinct.length > MAX_TAGS_PER_TRANSACTION) {
		throw invalid(`tag_ids must hold at most ${MAX_TAGS_PER_TRANSACTION} tags`);
	}

	return distinct;
}

function sentNotes(value: unknown): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}

	if (typeof value !== "string") {
		throw invalid("notes must be a string");
	}

	if (value.trim().length > NOTES_MAX_LENGTH) {
		throw invalid(`Notes is too long (maximum is ${NOTES_MAX_LENGTH} characters)`);
	}

	return presence(value);
}

/** The parent's name unless the line has one of its own; any value but a text is none, as Sure. */
function sentName(value: unknown, parent: PublicTransaction): string {
	const name = typeof value === "string" ? presence(value) : undefined;

	if (name !== undefined && name.length > LABEL_MAX_LENGTH) {
		throw invalid(`Name is too long (maximum is ${LABEL_MAX_LENGTH} characters)`);
	}

	return name ?? parent.label;
}

function sentAmount(value: unknown, { currency }: PublicTransaction) {
	const text = typeof value === "string" || typeof value === "number" ? ledgerAmount(value) : null;

	if (text === null) {
		throw invalid("each split requires a numeric amount");
	}

	const amount = isCurrencyCode(currency) ? parseAmount(text, currency) : null;

	if (amount === null) {
		// Rounded, as Sure does, the lines could sum to what the caller did not send.
		throw invalid(`split amount is out of range, or has more decimals than ${currency}`);
	}

	return amount;
}

function lineOf(value: unknown, parent: PublicTransaction): PublicSplitLine {
	const line = sentLine.safeParse(value);

	if (!line.success) {
		throw invalid("each split must be an object");
	}

	const { data } = line;

	return {
		label: sentName(data.name, parent),
		amount: sentAmount(data.amount, parent),
		categoryId: sentId("category_id", data.category_id) ?? null,
		merchantId: sentId("merchant_id", data.merchant_id),
		tagIds: sentTagIds(data.tag_ids),
		notes: sentNotes(data.notes),
		excluded: readBoolean("excluded", data.excluded),
	};
}

/** Sure's `Entry::SplitParts.parse`. */
async function sentLines(c: Context, parent: PublicTransaction): Promise<PublicSplitLine[]> {
	const body = await bodyOf(c);
	// Bare in JSON too, as Rails' `wrap_parameters`.
	const { splits } = "split" in body ? fieldsOf(body, "split") : body;
	// Rails numbers a form's rows in an object, which some clients send as JSON.
	const rows: unknown[] = Array.isArray(splits)
		? splits
		: Object.values(sentLine.safeParse(splits).data ?? {});

	if (rows.length === 0) {
		throw invalid("splits must be a non-empty array");
	}

	if (rows.length > MAX_SPLIT_LINES) {
		throw invalid(`splits must hold at most ${MAX_SPLIT_LINES} lines`);
	}

	return rows.map((row) => lineOf(row, parent));
}

/** The id a refused path such as `lines.0.tagIds.1` names. */
function unknownReference(path: string, lines: readonly PublicSplitLine[]): string | undefined {
	const [, index = "", field = "", position = ""] = path.split(".");
	const line = lines[Number(index)];
	const references: Record<string, [kind: string, id: string | null | undefined]> = {
		categoryId: ["category", line?.categoryId],
		merchantId: ["merchant", line?.merchantId],
		tagIds: ["tag", line?.tagIds?.[Number(position)]],
	};
	const [kind, id] = references[field] ?? [];

	return kind === undefined ? undefined : `Unknown ${kind}: ${id ?? ""}`;
}

const notSplittable = (reason: string) => invalid("Transaction cannot be split", [reason]);

const notSplit = () => new PublicApiError(404, "not_found", "Transaction is not split");

/** What the ledger refused, in Sure's words; `null` for a failure nobody expected. */
function refusalOf(
	error: unknown,
	parent: PublicTransaction,
	lines: readonly PublicSplitLine[],
): PublicApiError | null {
	if (!(error instanceof AppError)) {
		return null;
	}

	if (error.code === "SPLIT_PART_TRANSFERRED") {
		return invalid("Remove the transfer on a split part before changing the split");
	}

	// The interface or a sync changed it since it was read.
	if (error.code === "NOT_SPLITTABLE") {
		return notSplittable("Transaction is not splittable");
	}

	const [field] = error.fields ?? [];

	if (field?.code === "split_sum_mismatch") {
		const total = lines.reduce((sum, { amount }) => sum + amount, 0);
		const text = (amount: number) =>
			decimalOf({ amount: toMinorUnits(0 - amount), currency: parent.currency });

		return invalid(
			`Split amounts must sum to parent amount (expected ${text(parent.amount)}, got ${text(total)})`,
		);
	}

	const unknown = field === undefined ? undefined : unknownReference(field.path, lines);

	return unknown === undefined ? null : invalid(unknown);
}

async function written<Saved>(
	parent: PublicTransaction,
	lines: readonly PublicSplitLine[],
	write: () => Promise<Saved>,
): Promise<Saved> {
	try {
		return await write();
	} catch (error) {
		throw refusalOf(error, parent, lines) ?? error;
	}
}

export function publicSplitsRoutes(deps: PublicApiDeps) {
	const target = async (c: Context) =>
		reachedOr(notFound("Transaction"), async () => getSplitTarget(deps, pathId(c)));

	/** The target of a write, whose account the key's owner may edit. */
	const editable = async (c: Context) => {
		const parent = await target(c);
		await reachedOr(
			notFound("Transaction"),
			async () => requireAccount(deps, parent.accountId, "edit"),
			forbidden("You do not have write access to this account"),
		);

		return parent;
	};

	return new Hono()
		.get("/:id/split", async (c) => {
			const { id } = await target(c);

			return c.json(
				splitAnswer(await reachedOr(notSplit(), async () => getPublicSplit(deps, id))),
				200,
			);
		})
		.post("/:id/split", async (c) => {
			const parent = await editable(c);
			const reason = notSplittableReason(parent);

			if (reason !== null) {
				throw notSplittable(reason);
			}

			const lines = await sentLines(c, parent);
			const split = await written(parent, lines, async () =>
				createPublicSplit(deps, parent.id, lines),
			);

			return c.json(splitAnswer(split), 201);
		})
		.on(["PATCH", "PUT"], "/:id/split", async (c) => {
			const parent = await editable(c);

			if (!parent.splitParent) {
				throw notSplit();
			}

			const lines = await sentLines(c, parent);
			const split = await reachedOr(notSplit(), async () =>
				written(parent, lines, async () => replacePublicSplit(deps, parent.id, lines)),
			);

			return c.json(splitAnswer(split), 200);
		})
		.delete("/:id/split", async (c) => {
			const parent = await editable(c);
			await reachedOr(notSplit(), async () =>
				written(parent, [], async () => removePublicSplit(deps, parent.id)),
			);

			return c.body(null, 204);
		});
}
