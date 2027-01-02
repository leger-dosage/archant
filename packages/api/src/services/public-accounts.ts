import type { IsoDate } from "../domain/dates.ts";
import type { PageRequest, PageWithin } from "../domain/pages.ts";
import type { ServiceDeps } from "./deps.ts";

import { and, eq } from "drizzle-orm";

import type { Classification } from "@archant/data/account-types";
import { classificationOf } from "@archant/data/account-types";
import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import type { Account } from "@archant/data/types";

import { sortAccounts } from "../domain/account-order.ts";
import { today } from "../domain/dates.ts";
import { pageWithin } from "../domain/pages.ts";
import { AppError } from "../lib/errors.ts";
import { accountScope } from "./account-access.ts";
import { bankNames } from "./accounts.ts";
import { balanceWithCashOn } from "./ledger/balances.ts";

/** An account as `/api/v1` answers it: what Sure's `_account` view reads. */
export type PublicAccount = Account & {
	classification: Classification;
	balance: MinorUnits;
	cashBalance: MinorUnits;
};

async function publicAccount(
	deps: ServiceDeps,
	account: Account,
	banks: ReadonlyMap<string, string>,
	date: IsoDate,
): Promise<PublicAccount> {
	const balance = await balanceWithCashOn(deps.db, account.id, date);
	const bankName =
		account.bankAccountId === null ? null : (banks.get(account.bankAccountId) ?? null);

	return {
		...account,
		institutionName: account.institutionName ?? bankName,
		classification: classificationOf(account.type),
		balance: balance?.amount ?? toMinorUnits(0),
		cashBalance: balance?.cash ?? toMinorUnits(0),
	};
}

/**
 * A page of the accounts the caller can read, by name, deactivated ones only
 * when asked for, as Sure's `include_disabled`. Sorted here, over the whole
 * set: a household holds a bounded number of accounts, and the collator that
 * sorts them is not SQLite's.
 */
export async function listPublicAccounts(
	deps: ServiceDeps,
	{ includeDisabled }: { includeDisabled: boolean },
	request: PageRequest,
): Promise<{ items: PublicAccount[]; page: PageWithin }> {
	const rows = await deps.db
		.select()
		.from(accounts)
		.where(and(accountScope(deps), includeDisabled ? undefined : eq(accounts.active, true)));
	const banks = await bankNames(deps);
	const date = today(deps.timeZone);

	const sorted = sortAccounts(
		await Promise.all(rows.map(async (row) => publicAccount(deps, row, banks, date))),
		"name_asc",
	);
	const page = pageWithin(request, sorted.length);
	const start = (page.page - 1) * page.perPage;

	return { items: sorted.slice(start, start + page.perPage), page };
}

/** One account the caller can read; a deactivated one only when asked for, as in Sure. */
export async function getPublicAccount(
	deps: ServiceDeps,
	id: string,
	{ includeDisabled }: { includeDisabled: boolean },
): Promise<PublicAccount> {
	const row = await deps.db
		.select()
		.from(accounts)
		.where(
			and(
				eq(accounts.id, id),
				accountScope(deps),
				includeDisabled ? undefined : eq(accounts.active, true),
			),
		)
		.get();

	if (row === undefined) {
		throw new AppError("NOT_FOUND", "Account not found");
	}

	return publicAccount(deps, row, await bankNames(deps), today(deps.timeZone));
}
