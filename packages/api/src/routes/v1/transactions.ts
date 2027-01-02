import type { SureNature } from "../../domain/sure-money.ts";
import type { publicTransactionSchema } from "../../schemas/v1/transactions.ts";
import type {
	PublicTransaction,
	PublicTransactionFilter,
} from "../../services/public-transactions.ts";
import type { PublicApiDeps } from "./api.ts";
import type { Refusals } from "./errors.ts";
import type { Context } from "hono";
import type { z } from "zod";

import { Hono } from "hono";

import { toMinorUnits } from "@archant/data/money";

import { iso8601 } from "../../domain/dates.ts";
import { SURE_OUTFLOW_KINDS } from "../../domain/sure-kinds.ts";
import { SURE_NATURES, decimalOf, formatMoney, ledgerAmount } from "../../domain/sure-money.ts";
import { AppError } from "../../lib/errors.ts";
import { requireAccount } from "../../services/account-access.ts";
import {
	findPublicTransactionByRef,
	getPublicTransaction,
	listPublicTransactions,
} from "../../services/public-transactions.ts";
import {
	createTransaction,
	deleteTransaction,
	updateTransaction,
} from "../../services/transactions.ts";
import {
	PublicApiError,
	forbidden,
	invalid,
	notFound,
	reachedOr,
	refused,
	savedOr,
} from "./errors.ts";
import {
	bodyOf,
	canonicalId,
	choiceFilter,
	dateFilter,
	decimalFilter,
	idFilter,
	idListFilter,
	pageRequest,
	paginationOf,
	pathId,
	fieldsOf,
	idOf,
	permitted,
	presence,
	queryValue,
	readBoolean,
	resourceOf,
	textFilter,
} from "./parameters.ts";

/** Sure's `Transaction#kind`: what the row is to budgets and reports. */
function kindOf({ side, amount, oneTime }: PublicTransaction) {
	if (side?.status === "confirmed") {
		return amount < 0 ? SURE_OUTFLOW_KINDS[side.kind] : "funds_movement";
	}

	return oneTime ? "one_time" : "standard";
}

/** Sure's `_transaction` view. */
export function transactionOf(item: PublicTransaction): z.input<typeof publicTransactionSchema> {
	const { amount, currency, side, transfer, counterpartType } = item;
	// Sure's sign, positive for money out; the subtraction never writes -0.
	const money = { amount: toMinorUnits(0 - amount), currency };
	const size = { amount: toMinorUnits(Math.abs(amount)), currency };

	return {
		id: item.id,
		entry_id: item.id,
		date: item.date,
		amount: formatMoney(money),
		amount_cents: size.amount,
		signed_amount_cents: amount,
		amount_decimal: decimalOf(money),
		currency,
		name: item.label,
		notes: item.notes,
		external_id: item.external?.id ?? null,
		source: item.external?.source ?? null,
		user_modified: Object.keys(item.lockedFields).length > 0,
		classification: amount > 0 ? "income" : "expense",
		kind: kindOf(item),
		investment_activity_label: item.investmentActivityLabel,
		provider_type: null,
		security_id: null,
		exchange_rate: null,
		amount_currency: currency,
		excluded: item.excluded,
		split_parent: item.splitParent,
		account: { id: item.accountId, name: item.accountName, account_type: item.accountType },
		category: item.category,
		merchant: item.merchant === null ? null : { ...item.merchant, logo_url: null },
		tags: item.tags,
		transfer:
			side === null
				? null
				: {
						id: side.transferId,
						amount: formatMoney(size),
						currency,
						other_account:
							transfer === null || counterpartType === null
								? null
								: {
										id: transfer.counterpartAccountId,
										name: transfer.counterpartAccountName,
										account_type: counterpartType,
									},
					},
		created_at: iso8601(item.createdAt),
		updated_at: iso8601(item.updatedAt),
	};
}

/** Sure's `type` names a direction by its sign, transfers included. */
const FLOWS = { income: "in", expense: "out" } as const;

const TYPES = ["income", "expense"] as const;

function filterOf(c: Context): PublicTransactionFilter {
	// Refused rather than ignored: the answer would hold the wrong rows.
	if ((queryValue(c, "budget_id") ?? null) !== null) {
		throw invalid("budget_id is not supported");
	}

	const one = (key: string) => {
		const id = idFilter(c, key);

		return id === undefined ? undefined : [id];
	};
	const accountIds = [one("account_id"), idListFilter(c, "account_ids")];
	const categoryIds = [one("category_id"), idListFilter(c, "category_ids")];
	const merchantIds = [one("merchant_id"), idListFilter(c, "merchant_ids")];
	const tagIds = idListFilter(c, "tag_ids");
	const from = dateFilter(c, "start_date");
	const to = dateFilter(c, "end_date");
	const min = decimalFilter(c, "min_amount");
	const max = decimalFilter(c, "max_amount");
	const type = choiceFilter(c, "type", TYPES);

	return {
		accountIds,
		categoryIds,
		merchantIds,
		tagIds,
		from,
		to,
		// Sure's sign is the ledger's reversed, and so are its bounds.
		amountMin: max === undefined ? undefined : { ...max, units: -max.units },
		amountMax: min === undefined ? undefined : { ...min, units: -min.units },
		flow: type === undefined ? undefined : FLOWS[type],
		q: textFilter(c, "search"),
		excluded: readBoolean("excluded", queryValue(c, "excluded")),
		includeSplitParents:
			readBoolean("exclude_split_parents", queryValue(c, "exclude_split_parents")) !== true,
	};
}

/** What Sure's `AccountShare` lets a member who annotates an account change. */
const ANNOTATIONS: ReadonlySet<string> = new Set([
	"notes",
	"category_id",
	"merchant_id",
	"tag_ids",
]);

/** Sure's `transaction_params`, `tag_ids` apart. */
const FIELDS = [
	"date",
	"amount",
	"name",
	"description",
	"notes",
	"currency",
	"category_id",
	"merchant_id",
	"nature",
	"user_modified",
] as const;

const FIELD_NAMES = {
	label: "Name",
	date: "Date",
	amount: "Amount",
	notes: "Notes",
	tagIds: "Tags",
};

const NOT_CREATED: Refusals = {
	message: "Transaction could not be created",
	fields: FIELD_NAMES,
};

const NOT_UPDATED: Refusals = {
	message: "Transaction could not be updated",
	fields: FIELD_NAMES,
};

/** Refusals Sure's controller words itself, before the record's own; first match answers. */
const REFERENCES = [
	[
		"amount",
		"transfer_amount",
		"A transfer's amount and nature cannot be changed through one of its transactions",
	],
	["tagIds", "invalid_value", "Unknown tag id"],
	["categoryId", "invalid_value", "Unknown category id"],
	["merchantId", "invalid_value", "Unknown merchant id"],
] as const;

async function saved<Saved>(refusals: Refusals, write: () => Promise<Saved>): Promise<Saved> {
	return savedOr(refusals, async () => {
		try {
			return await write();
		} catch (error) {
			const fields = error instanceof AppError ? (error.fields ?? []) : [];
			const known = REFERENCES.find(([path, code]) =>
				fields.some((field) => field.path === path && field.code === code),
			);

			if (known !== undefined) {
				throw invalid(known[2]);
			}

			if (error instanceof AppError && fields.some(({ code }) => code === "currency_mismatch")) {
				throw invalid(refusals.message, [
					`Currency must be the account's, ${error.params?.currency ?? ""}`,
				]);
			}

			throw error;
		}
	});
}

/** An `amount` and a `nature` as the ledger's decimal text. */
function amountFrom(amount: string, nature: SureNature | undefined, message: string): string {
	const read = ledgerAmount(amount, nature);

	if (read === null) {
		throw invalid(message, ["Amount is not a number"]);
	}

	return read;
}

/** What both writes read after Sure's own checks, in its order. */
function valuesOf(given: Record<string, unknown>) {
	const fields = permitted(given, FIELDS);
	const nature = presence(fields.nature)?.toLowerCase();
	const known = SURE_NATURES.find((name) => name === nature);

	if (nature !== undefined && known === undefined) {
		throw invalid(`nature must be one of: ${SURE_NATURES.join(", ")}`);
	}

	return { fields, nature: known, tagIds: tagIdsOf(given) };
}

/** The whole set `tag_ids` names, `null` and `[]` none; `undefined` when it is not sent. */
function tagIdsOf(given: Record<string, unknown>): string[] | undefined {
	const { tag_ids: value } = given;

	if (value === undefined) {
		return undefined;
	}

	const ids: unknown[] | null = value === null ? [] : Array.isArray(value) ? value : null;

	if (ids === null || !ids.every((id) => typeof id === "string")) {
		throw invalid("tag_ids must be an array of tag ids");
	}

	return [...new Set(ids.filter((id) => id.trim() !== "").map((id) => canonicalId(id) ?? id))];
}

const MAX_EXTERNAL_ID = 200;
const MAX_SOURCE = 50;

/** Sure's pair for a creation sent twice; a number is read as text. */
function sentRefOf(given: Record<string, unknown>) {
	const { external_id: id, source } = permitted(given, ["external_id", "source"]);

	if (!presence(id)) {
		if (presence(source)) {
			throw invalid("Source requires external_id");
		}

		return undefined;
	}

	const ref = { id: id ?? "", source: presence(source) ? (source ?? "") : "api" };

	// An assistant's limits: the pair is stored in an index.
	if (ref.id.length > MAX_EXTERNAL_ID || ref.source.length > MAX_SOURCE) {
		throw invalid(
			`external_id and source must be at most ${MAX_EXTERNAL_ID} and ${MAX_SOURCE} characters`,
		);
	}

	return ref;
}

export function publicTransactionsRoutes(deps: PublicApiDeps) {
	const answer = async (id: string) => transactionOf(await getPublicTransaction(deps, id));

	return new Hono()
		.get("/", async (c) => {
			const { items, page } = await listPublicTransactions(deps, filterOf(c), pageRequest(c));

			return c.json(
				{ transactions: items.map(transactionOf), pagination: paginationOf(page) },
				200,
			);
		})
		.get("/:id", async (c) =>
			c.json(await reachedOr(notFound("Transaction"), async () => answer(pathId(c))), 200),
		)
		.post("/", async (c) => {
			const body = await bodyOf(c);
			const given = fieldsOf(body, "transaction");
			readBoolean("user_modified", given.user_modified);
			const accountId = idOf(permitted(given, ["account_id"]).account_id);

			if (accountId === undefined) {
				throw invalid("Account ID is required");
			}

			const externalId = sentRefOf(given);
			await reachedOr(
				new PublicApiError(404, "record_not_found", "The requested resource was not found"),
				async () => requireAccount(deps, accountId, "edit"),
				forbidden("You do not have write access to this account"),
			);

			if (externalId !== undefined) {
				const recorded = await findPublicTransactionByRef(deps, accountId, externalId);

				if (recorded !== null) {
					return c.json(transactionOf(recorded), 200);
				}
			}

			const { fields, nature, tagIds } = valuesOf(given);
			const amount = presence(fields.amount);

			if (amount === undefined) {
				throw invalid(NOT_CREATED.message, ["Amount can't be blank"]);
			}

			const created = await saved(NOT_CREATED, async () =>
				createTransaction(
					deps,
					accountId,
					{
						date: fields.date ?? "",
						label: fields.name ?? fields.description ?? "",
						amount: amountFrom(amount, nature, NOT_CREATED.message),
						notes: fields.notes,
					},
					{
						currency: presence(fields.currency),
						categoryId: idOf(fields.category_id),
						merchantId: idOf(fields.merchant_id),
						tagIds,
						externalId,
					},
				),
			);

			return c.json(await answer(created.id), created.created ? 201 : 200);
		})
		.on(["PATCH", "PUT"], "/:id", async (c) => {
			const current = await reachedOr(notFound("Transaction"), async () =>
				getPublicTransaction(deps, pathId(c)),
			);
			const given = resourceOf(await bodyOf(c), "transaction");
			const sent = permitted(given, FIELDS);
			await reachedOr(
				notFound("Transaction"),
				async () =>
					requireAccount(
						deps,
						current.accountId,
						Object.keys(sent).every((field) => ANNOTATIONS.has(field)) ? "annotate" : "edit",
					),
				forbidden("You do not have permission to change this transaction"),
			);
			readBoolean("user_modified", given.user_modified);

			if (current.parentEntryId !== null) {
				throw refused("Split child transactions cannot be edited directly. Use the split editor.");
			}

			if (
				current.splitParent &&
				[sent.amount, sent.date, sent.nature].some((value) => presence(value) !== undefined)
			) {
				throw refused(
					"Split parent amount, date, and type cannot be changed directly. Use the split editor.",
				);
			}

			const { fields, nature, tagIds } = valuesOf(given);
			const amount =
				presence(fields.amount) ??
				// A nature alone applies to the amount stored.
				(nature === undefined
					? undefined
					: decimalOf({ amount: current.amount, currency: current.currency }));

			await saved(NOT_UPDATED, async () =>
				updateTransaction(
					deps,
					current.id,
					{
						date: fields.date ?? undefined,
						label: fields.name ?? fields.description ?? undefined,
						amount:
							amount === undefined ? undefined : amountFrom(amount, nature, NOT_UPDATED.message),
						notes: fields.notes ?? undefined,
						categoryId: idOf(fields.category_id),
						merchantId: idOf(fields.merchant_id),
						tagIds,
					},
					{ keepTransfer: true },
				),
			);

			return c.json(await answer(current.id), 200);
		})
		.delete("/:id", async (c) => {
			const id = pathId(c);
			const current = await reachedOr(notFound("Transaction"), async () =>
				getPublicTransaction(deps, id),
			);
			await reachedOr(
				notFound("Transaction"),
				async () => requireAccount(deps, current.accountId, "edit"),
				forbidden("You do not have permission to delete this transaction"),
			);

			if (current.parentEntryId !== null) {
				throw refused("Split child transactions cannot be deleted individually.");
			}

			try {
				await reachedOr(notFound("Transaction"), async () => deleteTransaction(deps, id));
			} catch (error) {
				throw error instanceof AppError && error.code === "SPLIT_PART_TRANSFERRED"
					? refused(
							"A part of this split is linked as a transfer. Remove that transfer before you delete the transaction.",
						)
					: error;
			}

			return c.json({ message: "Transaction deleted successfully" }, 200);
		});
}
