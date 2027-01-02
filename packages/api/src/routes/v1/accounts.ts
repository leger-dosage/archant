import type { UpdateAccountInput } from "../../schemas/accounts.ts";
import type { publicAccountSchema } from "../../schemas/v1/accounts.ts";
import type { PublicAccount } from "../../services/public-accounts.ts";
import type { PublicApiDeps } from "./api.ts";
import type { Context } from "hono";
import type { z } from "zod";

import { Hono } from "hono";

import { formatMoney } from "../../domain/sure-money.ts";
import { AppError } from "../../lib/errors.ts";
import { updateAccountSchema } from "../../schemas/accounts.ts";
import { publicAccountUpdateSchema } from "../../schemas/v1/accounts.ts";
import { requireAccount } from "../../services/account-access.ts";
import { updateAccount } from "../../services/accounts.ts";
import { getPublicAccount, listPublicAccounts } from "../../services/public-accounts.ts";
import { invalid, notFound } from "./errors.ts";
import {
	pageRequest,
	paginationOf,
	queryValue,
	readBoolean,
	readText,
	requiredObject,
} from "./parameters.ts";

/** Ruby's `iso8601`: to the second. */
const timestamp = (epoch: number) => `${new Date(epoch).toISOString().slice(0, 19)}Z`;

function accountOf(account: PublicAccount): z.input<typeof publicAccountSchema> {
	const { balance, cashBalance, currency } = account;

	return {
		id: account.id,
		name: account.name,
		balance: formatMoney({ amount: balance, currency }),
		balance_cents: balance,
		cash_balance: formatMoney({ amount: cashBalance, currency }),
		cash_balance_cents: cashBalance,
		currency,
		classification: account.classification,
		account_type: account.type,
		subtype: account.subtype,
		status: account.active ? "active" : "disabled",
		exclude_from_reports: account.excludedFromReports,
		institution_name: account.institutionName,
		institution_domain: account.institutionDomain,
		created_at: timestamp(account.createdAt),
		updated_at: timestamp(account.updatedAt),
	};
}

/** Sure's message for a resource the caller cannot see, whether it exists or not. */
async function orNotFound<Found>(read: () => Promise<Found>): Promise<Found> {
	try {
		return await read();
	} catch (error) {
		throw error instanceof AppError && error.code === "NOT_FOUND" ? notFound("Account") : error;
	}
}

/** Each field Sure's update takes, by its name in `updateAccount`. */
const FIELD_NAMES: Record<string, string> = {
	name: "name",
	institutionName: "institution_name",
	institutionDomain: "institution_domain",
	excludedFromReports: "exclude_from_reports",
};

/** Sure's `UPDATABLE_FIELDS`, read from the description so that neither lists what the other lacks. */
const UPDATABLE_FIELDS = [
	...Object.keys(publicAccountUpdateSchema.shape.account.shape),
	// Archant stores no logo: named in the refusal rather than dropped.
	"logo",
];

/** What an update changes. A refused value refuses the whole of it, as Sure. */
function patchOf(given: Record<string, unknown>): UpdateAccountInput {
	if ("logo" in given) {
		throw invalid("logo is not supported");
	}

	const name = readText("name", given.name);

	if (name === null) {
		throw invalid("name can't be blank");
	}

	// Left out is unchanged, but null is no boolean.
	if (given.exclude_from_reports === null) {
		throw invalid("exclude_from_reports must be true or false");
	}

	return {
		name,
		institutionName: readText("institution_name", given.institution_name),
		institutionDomain: readText("institution_domain", given.institution_domain),
		excludedFromReports: readBoolean("exclude_from_reports", given.exclude_from_reports),
	};
}

const includeDisabledOf = (c: Context) =>
	readBoolean("include_disabled", queryValue(c, "include_disabled")) ?? false;

export function publicAccountsRoutes(deps: PublicApiDeps) {
	return new Hono()
		.get("/", async (c) => {
			const includeDisabled = includeDisabledOf(c);
			const found = await listPublicAccounts(deps, { includeDisabled });
			const pagination = paginationOf(pageRequest(c), found.length);
			const start = (pagination.page - 1) * pagination.per_page;

			return c.json(
				{
					accounts: found.slice(start, start + pagination.per_page).map(accountOf),
					pagination,
				},
				200,
			);
		})
		.get("/:id", async (c) => {
			const includeDisabled = includeDisabledOf(c);
			const account = await orNotFound(async () =>
				getPublicAccount(deps, c.req.param("id"), { includeDisabled }),
			);

			return c.json(accountOf(account), 200);
		})
		.on(["PATCH", "PUT"], "/:id", async (c) => {
			const id = c.req.param("id");
			// Before the body is read, as Sure: who cannot write learns nothing of what is valid.
			await orNotFound(async () => requireAccount(deps, id, "edit"));
			const patch = patchOf(await requiredObject(c, "account", UPDATABLE_FIELDS));

			const parsed = updateAccountSchema.safeParse(patch);

			if (!parsed.success) {
				const errors = parsed.error.issues.map(
					({ path, message }) => `${FIELD_NAMES[String(path[0])] ?? "account"}: ${message}`,
				);

				throw invalid(errors.join(", "), errors);
			}

			await updateAccount(deps, id, parsed.data);

			return c.json(accountOf(await getPublicAccount(deps, id, { includeDisabled: true })), 200);
		});
}
