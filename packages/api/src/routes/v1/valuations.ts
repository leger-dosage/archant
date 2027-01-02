import type { publicValuationSchema } from "../../schemas/v1/valuations.ts";
import type { ValuationRecord } from "../../services/ledger/snapshots.ts";
import type { PublicApiDeps } from "./api.ts";
import type { Refusals } from "./errors.ts";
import type { z } from "zod";

import { Hono } from "hono";

import { iso8601 } from "../../domain/dates.ts";
import { formatMoney, sureDecimalText } from "../../domain/sure-money.ts";
import { requireAccount } from "../../services/account-access.ts";
import {
	createPublicValuation,
	getPublicValuation,
	listPublicValuations,
	updatePublicValuation,
} from "../../services/public-valuations.ts";
import { PublicApiError, forbidden, invalid, notFound, reachedOr, savedOr } from "./errors.ts";
import {
	bodyOf,
	dateFilter,
	idFilter,
	pageRequest,
	paginationOf,
	pathId,
	idOf,
	fieldsOf,
	permitted,
	presence,
	queryValue,
	readBoolean,
	resourceOf,
} from "./parameters.ts";

/** Sure's `_valuation` view. */
function valuationOf(item: ValuationRecord): z.input<typeof publicValuationSchema> {
	return {
		id: item.id,
		date: item.date,
		amount: formatMoney({ amount: item.balance, currency: item.currency }),
		currency: item.currency,
		notes: item.notes,
		kind: item.kind,
		account: { id: item.accountId, name: item.accountName, account_type: item.accountType },
		created_at: iso8601(item.createdAt),
		updated_at: iso8601(item.updatedAt),
	};
}

const FIELDS = ["amount", "date", "notes"] as const;

const FIELD_NAMES = { balance: "Amount", date: "Date", notes: "Notes", id: "The bank's balance" };

const NOT_CREATED: Refusals = { message: "Valuation could not be created", fields: FIELD_NAMES };
const NOT_UPDATED: Refusals = { message: "Valuation could not be updated", fields: FIELD_NAMES };

function balanceFrom(amount: string, message: string): string {
	const balance = sureDecimalText(amount);

	if (balance === null) {
		throw invalid(message, ["Amount is not a number"]);
	}

	return balance;
}

export function publicValuationsRoutes(deps: PublicApiDeps) {
	return new Hono()
		.get("/", async (c) => {
			const { items, page } = await listPublicValuations(
				deps,
				{
					accountId: idFilter(c, "account_id"),
					from: dateFilter(c, "start_date"),
					to: dateFilter(c, "end_date"),
				},
				pageRequest(c),
			);

			return c.json({ valuations: items.map(valuationOf), pagination: paginationOf(page) }, 200);
		})
		.get("/:id", async (c) => {
			const found = await reachedOr(notFound("Valuation"), async () =>
				getPublicValuation(deps, pathId(c)),
			);

			return c.json(valuationOf(found), 200);
		})
		.post("/", async (c) => {
			const body = await bodyOf(c);
			const given = fieldsOf(body, "valuation");
			// Rails reads the query and the body alike, the body first.
			const topLevel = readBoolean("upsert", body.upsert ?? queryValue(c, "upsert"));
			const upsert = topLevel ?? readBoolean("upsert", given.upsert) ?? false;
			const accountId = idOf(permitted(given, ["account_id"]).account_id);
			const fields = permitted(given, FIELDS);
			const amount = presence(fields.amount);
			const date = presence(fields.date);

			if (accountId === undefined) {
				throw invalid("Account ID is required");
			}

			if (amount === undefined) {
				throw invalid("Amount is required");
			}

			if (date === undefined) {
				throw invalid("Date is required");
			}

			// Sure looks the account up among those its owner writes to: any other is unknown.
			const unknown = new PublicApiError(404, "not_found", "Account or valuation entry not found");
			await reachedOr(unknown, async () => requireAccount(deps, accountId, "edit"), unknown);
			const { valuation, replaced } = await savedOr(NOT_CREATED, async () =>
				createPublicValuation(deps, accountId, {
					date,
					balance: balanceFrom(amount, NOT_CREATED.message),
					notes: fields.notes,
				}),
			);

			return c.json(valuationOf(valuation), upsert && replaced ? 200 : 201);
		})
		.on(["PATCH", "PUT"], "/:id", async (c) => {
			const current = await reachedOr(notFound("Valuation"), async () =>
				getPublicValuation(deps, pathId(c)),
			);
			await reachedOr(
				notFound("Valuation"),
				async () => requireAccount(deps, current.accountId, "edit"),
				forbidden("You do not have permission to change this valuation"),
			);
			const fields = permitted(resourceOf(await bodyOf(c), "valuation"), FIELDS);
			const amount = presence(fields.amount);
			const date = presence(fields.date);

			if ((amount === undefined) !== (date === undefined)) {
				throw invalid("Both amount and date are required when updating reconciliation", [
					"Amount and date must both be provided",
				]);
			}

			const updated = await savedOr(NOT_UPDATED, async () =>
				updatePublicValuation(deps, current, {
					reading:
						amount === undefined || date === undefined
							? undefined
							: { date, balance: balanceFrom(amount, NOT_UPDATED.message) },
					notes: fields.notes,
				}),
			);

			return c.json(valuationOf(updated), 200);
		});
}
