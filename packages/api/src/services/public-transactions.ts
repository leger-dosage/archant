import type { IsoDate } from "../domain/dates.ts";
import type { ExternalRef } from "../domain/keys.ts";
import type { PageRequest, PageWithin } from "../domain/pages.ts";
import type { DecimalAmount } from "../domain/transaction-filter.ts";
import type { ServiceDeps } from "./deps.ts";
import type { TransactionFilter } from "./ledger/filter.ts";
import type { PublicDetails } from "./ledger/public-details.ts";
import type { TransactionListRecord } from "./ledger/queries.ts";

import { inArray } from "drizzle-orm";

import type { AccountType } from "@archant/data/account-types";
import { isCurrencyCode } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { categories } from "@archant/data/schema/categories";
import { merchants } from "@archant/data/schema/merchants";
import { tags } from "@archant/data/schema/tags";

import { pageWithin } from "../domain/pages.ts";
import { signedBoundsFor } from "../domain/transaction-filter.ts";
import { AppError } from "../lib/errors.ts";
import { accountIds, accountScope } from "./account-access.ts";
import { entryWithRef, publicDetailsOf } from "./ledger/public-details.ts";
import { countTransactions, listTransactionPage, listTransactionsById } from "./ledger/queries.ts";

/** What Sure's `transactions#index` filters by; a single id and its list must both match. */
export type PublicTransactionFilter = {
	accountIds: (readonly string[] | undefined)[];
	categoryIds: (readonly string[] | undefined)[];
	merchantIds: (readonly string[] | undefined)[];
	tagIds: readonly string[] | undefined;
	from: IsoDate | undefined;
	to: IsoDate | undefined;
	/** Signed as the ledger, negative for money out, inclusive. */
	amountMin: DecimalAmount | undefined;
	amountMax: DecimalAmount | undefined;
	flow: "in" | "out" | undefined;
	q: string | undefined;
	excluded: boolean | undefined;
	includeSplitParents: boolean;
};

type Named = { id: string; name: string };

/** A transaction as `/api/v1` answers it: what Sure's `_transaction` view reads. */
export type PublicTransaction = TransactionListRecord &
	PublicDetails & {
		category: (Named & { color: string; icon: string }) | null;
		merchant: Named | null;
		tags: (Named & { color: string })[];
		/** The type of the transfer's other account, `null` when the caller cannot read it. */
		counterpartType: AccountType | null;
	};

const inAll = (lists: readonly (readonly string[] | undefined)[]): string[] | undefined => {
	const [first, ...others] = lists.filter((list) => list !== undefined);

	return first?.filter((id) => others.every((list) => list.includes(id)));
};

async function filterOf(
	deps: ServiceDeps,
	filter: PublicTransactionFilter,
): Promise<TransactionFilter> {
	const { amountMin, amountMax, tagIds, from, to, flow, q, excluded, includeSplitParents } = filter;
	const currencies =
		amountMin === undefined && amountMax === undefined
			? undefined
			: await deps.db
					.selectDistinct({ currency: accounts.currency })
					.from(accounts)
					.where(accountScope(deps));

	return {
		accountIds: inAll([...filter.accountIds, await accountIds(deps)]),
		categoryIds: inAll(filter.categoryIds),
		merchantIds: inAll(filter.merchantIds),
		signedAmounts: currencies?.flatMap(({ currency }) => {
			const range = isCurrencyCode(currency)
				? signedBoundsFor(amountMin, amountMax, currency)
				: null;

			return range === null ? [] : [{ currency, ...range }];
		}),
		tagIds,
		from,
		to,
		flow,
		q,
		excluded,
		includeSplitParents,
		includeInactiveAccounts: true,
		searchMerchants: true,
	};
}

const byId = <Row extends { id: string }>(rows: readonly Row[]) =>
	new Map(rows.map((row) => [row.id, row]));

/** Each row with what it names, one query per kind of reference whatever the page's size. */
async function withReferences(
	deps: ServiceDeps,
	rows: readonly TransactionListRecord[],
): Promise<PublicTransaction[]> {
	const idsOf = (read: (row: TransactionListRecord) => readonly (string | null | undefined)[]) => [
		...new Set(rows.flatMap(read).filter((id) => typeof id === "string")),
	];
	const [details, categoryRows, merchantRows, tagRows, counterparts] = await Promise.all([
		publicDetailsOf(
			deps,
			rows.map(({ id }) => id),
		),
		deps.db
			.select({
				id: categories.id,
				name: categories.name,
				color: categories.color,
				icon: categories.icon,
			})
			.from(categories)
			.where(
				inArray(
					categories.id,
					idsOf((row) => [row.categoryId]),
				),
			),
		deps.db
			.select({ id: merchants.id, name: merchants.name })
			.from(merchants)
			.where(
				inArray(
					merchants.id,
					idsOf((row) => [row.merchantId]),
				),
			),
		deps.db
			.select({ id: tags.id, name: tags.name, color: tags.color })
			.from(tags)
			.where(
				inArray(
					tags.id,
					idsOf((row) => row.tagIds),
				),
			)
			.orderBy(tags.name, tags.id),
		deps.db
			.select({ id: accounts.id, type: accounts.type })
			.from(accounts)
			.where(
				inArray(
					accounts.id,
					idsOf((row) => [row.transfer?.counterpartAccountId]),
				),
			),
	]);
	const categoriesById = byId(categoryRows);
	const merchantsById = byId(merchantRows);
	const counterpartsById = byId(counterparts);

	// A row deleted since the page was read has no details left, and goes.
	return rows.flatMap((row) => {
		const found = details.get(row.id);

		return found === undefined
			? []
			: [
					{
						...row,
						...found,
						// A classification leaves the entry's own date, but locks its field at
						// the time of the edit: Sure's `updated_at` moves with both.
						updatedAt: Math.max(
							found.updatedAt,
							...Object.values(row.lockedFields).map((time) => time ?? 0),
						),
						category: categoriesById.get(row.categoryId ?? "") ?? null,
						merchant: merchantsById.get(row.merchantId ?? "") ?? null,
						tags: tagRows.filter(({ id }) => row.tagIds.includes(id)),
						counterpartType:
							counterpartsById.get(row.transfer?.counterpartAccountId ?? "")?.type ?? null,
					},
				];
	});
}

/** A page of the transactions the caller can read, newest first, deactivated accounts' included. */
export async function listPublicTransactions(
	deps: ServiceDeps,
	filter: PublicTransactionFilter,
	request: PageRequest,
): Promise<{ items: PublicTransaction[]; page: PageWithin }> {
	const ledgerFilter = await filterOf(deps, filter);
	const page = pageWithin(request, await countTransactions(deps, ledgerFilter));
	const rows = await listTransactionPage(deps, ledgerFilter, {
		page: page.page,
		pageSize: page.perPage,
	});

	return { items: await withReferences(deps, rows), page };
}

/** One transaction the caller can read, a split's parent or line included. */
export async function getPublicTransaction(
	deps: ServiceDeps,
	id: string,
): Promise<PublicTransaction> {
	const [found] = await withReferences(deps, await listTransactionsById(deps, [id]));

	if (found === undefined) {
		throw new AppError("NOT_FOUND", "No transaction has this id.");
	}

	return found;
}

/** Those of `ids` the caller can read, in that order. */
export async function getPublicTransactions(
	deps: ServiceDeps,
	ids: readonly string[],
): Promise<PublicTransaction[]> {
	const found = byId(await withReferences(deps, await listTransactionsById(deps, ids)));

	return ids.flatMap((id) => found.get(id) ?? []);
}

/** The transaction already recorded under `ref`, `null` when it is new. */
export async function findPublicTransactionByRef(
	deps: ServiceDeps,
	accountId: string,
	ref: ExternalRef,
): Promise<PublicTransaction | null> {
	const id = await entryWithRef(deps, accountId, ref);

	return id === null ? null : getPublicTransaction(deps, id);
}
