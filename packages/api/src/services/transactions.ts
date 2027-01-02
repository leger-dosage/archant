import type { IsoDate } from "../domain/dates.ts";
import type { ExternalRef } from "../domain/keys.ts";
import type { RejectionCode } from "../domain/statement.ts";
import type { FieldError } from "../lib/errors.ts";
import type { ConvertTradeInput } from "../schemas/trades.ts";
import type {
	BulkDeleteRequest,
	BulkFilterRequest,
	BulkSelectionRequest,
	BulkUpdateRequest,
	MergeDuplicateRequest,
	PendingMergeCandidatesQuery,
	SplitInput,
	TransactionFilterRequest,
	TransactionInput,
	TransactionPatchInput,
	TransactionTotalsRequest,
} from "../schemas/transactions.ts";
import type { ServiceDeps } from "./deps.ts";
import type { DuplicateCandidate } from "./ledger/duplicates.ts";
import type { BulkSelection, ShownTransaction } from "./ledger/edits.ts";
import type { TransactionFilter } from "./ledger/filter.ts";
import type {
	EntryOrigin,
	ListSort,
	TransactionListRecord,
	TransactionRecord,
} from "./ledger/queries.ts";
import type { Split } from "./ledger/splits.ts";
import type { TradeData } from "./trades.ts";

import type { CurrencyCode, MinorUnits } from "@archant/data/money";
import { isCurrencyCode, parseAmount, toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import type { BankConnectorId } from "@archant/data/schema/bank-connections";
import type { FileSourceId } from "@archant/data/schema/imports";

import { today } from "../domain/dates.ts";
import { externalRefKey } from "../domain/keys.ts";
import { normalizeLabel } from "../domain/normalize-label.ts";
import { amountBoundsFor } from "../domain/transaction-filter.ts";
import { AppError } from "../lib/errors.ts";
import { validationError } from "../lib/zod-error.ts";
import { convertTradeSchema } from "../schemas/trades.ts";
import {
	UNCATEGORISED,
	createTransactionSchema,
	splitTransactionSchema,
	updateTransactionSchema,
} from "../schemas/transactions.ts";
import { accountIds, accountScope, requireAccount, requireEntry } from "./account-access.ts";
import { currencyOf, getAccount } from "./accounts.ts";
import { budgetDeps } from "./budget-access.ts";
import { withChildren } from "./categories.ts";
import {
	dismissDuplicate as dismissLedgerDuplicate,
	dismissPostedMatch as dismissLedgerPostedMatch,
	duplicateCandidates,
	mergeDuplicate as mergeLedgerDuplicate,
	mergePending as mergeLedgerPending,
	pendingMergeCandidates,
	postedMatchOf,
} from "./ledger/duplicates.ts";
import {
	bulkDeleteTransactions as bulkDeleteLedgerTransactions,
	bulkUpdateTransactions as bulkUpdateLedgerTransactions,
	deleteTransaction as deleteLedgerTransaction,
	unlockTransaction as unlockLedgerTransaction,
	updateTransaction as updateLedgerTransaction,
} from "./ledger/edits.ts";
import { ingest } from "./ledger/ingest.ts";
import {
	entryOrigins,
	findTransaction,
	listTransactionPage,
	listTransactions,
	listTransactionsById,
	sumTransactions,
	sumTransactionsByLabel,
} from "./ledger/queries.ts";
import {
	editSplit as editLedgerSplit,
	splitOf,
	splitTransaction as splitLedgerTransaction,
	unsplitTransaction as unsplitLedgerTransaction,
} from "./ledger/splits.ts";
import { convertTransaction as convertLedgerTransaction } from "./ledger/trades.ts";
import { manualReconciliationEnabled } from "./manual-reconciliation.ts";
import { categoryFilterNamed, idsNamed } from "./names.ts";
import { recurringEntryIds } from "./recurring/series.ts";
import { cashFlowAccounts } from "./reports.ts";
import { runImmediateRules } from "./rules.ts";
import { getReportingCurrency } from "./settings.ts";
import { getTrade, tradeCurrency } from "./trades.ts";

/**
 * Where a transaction came from, shown in its sheet: typed by hand, or
 * brought by a file, with the day it was imported. Derived from the entry's
 * keys, so a manual entry an import paired with shows that import, and an
 * entry a sync paired with shows the bank.
 */
type TransactionSource =
	| { kind: "manual" }
	| { kind: "import"; format: FileSourceId; date: IsoDate }
	| { kind: "bank"; connector: BankConnectorId };

export type TransactionItem = TransactionRecord & { source: TransactionSource };

type TransactionListItem = TransactionListRecord & {
	source: TransactionSource;
	/** Held by a series that is not dismissed, as the sheet's « Récurrent » section reads it. */
	recurring: boolean;
	/**
	 * A split's parent, `true` only in `splitParents`: the list leaves parents
	 * out, so a row of `items` never is one. Read here rather than on every
	 * record, where it would add a subquery to the list's select.
	 */
	splitParent: boolean;
};

export type TransactionPage = {
	items: TransactionListItem[];
	/**
	 * The parents of the page's split children, whatever the filter, so the
	 * list shows each split under its parent, as Sure's `@split_parents`.
	 * Never counted nor summed.
	 */
	splitParents: TransactionListItem[];
	page: number;
	pageSize: number;
	total: number;
};

/** A page of the cross-account list; its count and sums come from `transactionTotals`. */
export type FilteredTransactionPage = Omit<TransactionPage, "total">;

export type TransactionTotals = {
	/** Every matching row, whatever its currency. */
	total: number;
	/**
	 * The signed sum of every matching row in the reporting currency, excluded
	 * ones included, and its income and expense parts, a transfer side in
	 * neither; `skippedCount` rows in another currency are left out until
	 * exchange rates exist.
	 */
	sum: {
		amount: MinorUnits;
		income: MinorUnits;
		expense: MinorUnits;
		currency: CurrencyCode;
		skippedCount: number;
	};
};

function sourceOf(origin: EntryOrigin | undefined, timeZone: string): TransactionSource {
	if (origin === undefined) {
		return { kind: "manual" };
	}

	if (origin.kind === "bank") {
		return { kind: "bank", connector: origin.connector };
	}

	return {
		kind: "import",
		format: origin.source,
		// Keys exist only once their import is confirmed.
		date: today(timeZone, new Date(origin.confirmedAt ?? 0)),
	};
}

/** Each record with its source, in two queries for the whole page. */
async function withSources<Row extends TransactionRecord>(
	deps: ServiceDeps,
	records: readonly Row[],
): Promise<(Row & { source: TransactionSource })[]> {
	const origins = await entryOrigins(
		deps,
		records.map((record) => record.id),
	);

	return records.map((record) => {
		const origin = origins.get(record.id);

		return {
			...record,
			source: sourceOf(origin, deps.timeZone),
		};
	});
}

/** A list page's records with their source and their recurring flag, in two queries. */
async function listItemsOf(
	deps: ServiceDeps,
	records: readonly TransactionListRecord[],
	options: { splitParent: boolean } = { splitParent: false },
): Promise<TransactionListItem[]> {
	const recurring = await recurringEntryIds(deps.db, records);

	return (await withSources(deps, records)).map((record) => ({
		...record,
		recurring: recurring.has(record.id),
		splitParent: options.splitParent,
	}));
}

/**
 * How a list shows a split: under its parent, or each line a plain row, as
 * Sure's `User#show_split_grouped?`. The assistant's tools read it grouped.
 */
type ListOptions = { splitGrouped: boolean };

const GROUPED: ListOptions = { splitGrouped: true };

/**
 * A page's items, and the parents of its split children, read by id; none
 * when the user lists lines flat, as Sure's controllers skip `@split_parents`.
 */
async function pageItemsOf(
	deps: ServiceDeps,
	records: readonly TransactionListRecord[],
	{ splitGrouped }: ListOptions,
): Promise<Pick<TransactionPage, "items" | "splitParents">> {
	const parentIds = new Set(
		splitGrouped
			? records.flatMap((record) => (record.parentEntryId === null ? [] : [record.parentEntryId]))
			: [],
	);

	const [items, splitParents] = await Promise.all([
		listItemsOf(deps, records),
		listTransactionsById(deps, [...parentIds]).then(async (parents) =>
			listItemsOf(deps, parents, { splitParent: true }),
		),
	]);

	return { items, splitParents };
}

// The ledger names why it refused a line; the form shows it under the date.
const REJECTION_FIELDS: Partial<Record<RejectionCode, FieldError>> = {
	DATE_TOO_LATE: { path: "date", code: "date_too_late" },
};

function rejectionError(reason: RejectionCode): AppError {
	const field = REJECTION_FIELDS[reason];

	if (field === undefined) {
		// The service always writes in the account's currency, from a parsed
		// form; any other reason is a bug.
		return new AppError("INTERNAL_ERROR", "Something went wrong.");
	}

	return new AppError("VALIDATION_ERROR", "The request is invalid.", [field]);
}

/** One transaction as its sheet shows it, with its source. */
export async function getTransaction(deps: ServiceDeps, id: string): Promise<TransactionItem> {
	const record = await findTransaction(deps, id);

	if (record === null) {
		throw new AppError("NOT_FOUND", "No transaction has this id.");
	}

	const [item] = await withSources(deps, [record]);

	if (item === undefined) {
		throw new AppError("INTERNAL_ERROR", "Something went wrong.");
	}

	return item;
}

/** A page of one account's transactions, most recent first. */
export async function listAccountTransactions(
	deps: ServiceDeps,
	accountId: string,
	page: { page: number; pageSize: number },
	options: ListOptions = GROUPED,
): Promise<TransactionPage> {
	await requireAccount(deps, accountId, "read");
	await getAccount(deps, accountId);
	const { items, total } = await listTransactions(
		deps,
		{ accountIds: [accountId], includeInactiveAccounts: true },
		page,
	);

	return {
		...(await pageItemsOf(deps, items, options)),
		page: page.page,
		pageSize: page.pageSize,
		total,
	};
}

/**
 * The amount bounds scaled to every currency an account holds. A currency
 * whose minor units leave no value between the bounds is absent, so none of
 * its rows match.
 */
async function amountsFor(
	deps: ServiceDeps,
	query: BulkFilterRequest,
): Promise<TransactionFilter["amounts"]> {
	const { amountMin, amountMax } = query;

	if (amountMin === undefined && amountMax === undefined) {
		return undefined;
	}

	const rows = await deps.db
		.selectDistinct({ currency: accounts.currency })
		.from(accounts)
		.where(accountScope(deps));

	return rows.flatMap(({ currency }) => {
		const range = isCurrencyCode(currency) ? amountBoundsFor(amountMin, amountMax, currency) : null;

		return range === null ? [] : [{ currency, ...range }];
	});
}

/** The `category` values as the ledger reads them, each parent standing for its children too. */
async function categoryFilterOf(
	deps: ServiceDeps,
	values: readonly string[] | undefined,
): Promise<Pick<TransactionFilter, "categoryIds" | "uncategorised">> {
	if (values === undefined) {
		return {};
	}

	const ids = values.filter((value) => value !== UNCATEGORISED);

	return {
		categoryIds: await withChildren(deps, ids),
		uncategorised: ids.length < values.length,
	};
}

/**
 * The list's filter as the ledger reads it, shared by the list and the bulk
 * actions so « Tout sélectionner » acts on exactly the rows the list counts.
 */
async function filterOf(deps: ServiceDeps, query: NamedFilterRequest): Promise<TransactionFilter> {
	const { names = {}, reconciliationStatus } = query;

	if (reconciliationStatus !== undefined && !(await manualReconciliationEnabled(deps.db))) {
		throw new AppError("VALIDATION_ERROR", "Manual reconciliation is disabled.", [
			{ path: "reconciliationStatus", code: "invalid_value" },
		]);
	}
	const [account, category, merchant, tag, readable, budget] = await Promise.all([
		idsNamed(deps, "accounts", names.accounts),
		categoryFilterNamed(deps, names.categories),
		idsNamed(deps, "merchants", names.merchants),
		idsNamed(deps, "tags", names.tags),
		accountIds(deps),
		query.budgetOwner === undefined
			? undefined
			: budgetDeps(deps, query.budgetOwner).then(cashFlowAccounts),
	]);

	return {
		accountIds: both(
			both(query.account, account),
			both(
				readable,
				budget?.counted.map(({ id }) => id),
			),
		),
		from: query.from,
		to: query.to,
		amounts: await amountsFor(deps, query),
		q: query.q,
		...(await categoryFilterOf(deps, both(query.category, category))),
		merchantIds: both(query.merchant, merchant),
		tagIds: both(query.tag, tag),
		direction: query.direction,
		pending: query.pending,
		reconciliationStatus,
	};
}

/**
 * Sure's filters by exact name, beside Archant's by id: an assistant names
 * what it read in a list. Given both, a row must match both, as Sure's
 * `accounts` and `account_ids` narrow each other; a name nothing holds
 * matches nothing, as in Sure, rather than leaving the filter open.
 */
type FilterNames = Partial<
	Record<"accounts" | "categories" | "merchants" | "tags", string[] | undefined>
>;

/** What an assistant's filter adds to the list's: Sure's names. */
type NamedFilterRequest = BulkFilterRequest & { names?: FilterNames | undefined };

/** The list's query, with an assistant's additions and Sure's sort, oldest or largest first. */
type AssistantListRequest = TransactionFilterRequest &
	Pick<NamedFilterRequest, "names"> & { sort?: ListSort | undefined };

/** The ids both narrow to; `undefined` when neither was given. */
function both(ids: string[] | undefined, named: string[] | undefined): string[] | undefined {
	if (ids === undefined || named === undefined) {
		return ids ?? named;
	}

	return ids.filter((id) => named.includes(id));
}

/**
 * A page of every account's transactions matching the filter, most recent
 * first. No count and no sum: they do not change from one page to the next,
 * so `transactionTotals` answers them once per filter.
 */
export async function listAllTransactions(
	deps: ServiceDeps,
	query: AssistantListRequest,
	options: ListOptions = GROUPED,
): Promise<FilteredTransactionPage> {
	const filter = await filterOf(deps, query);
	const page = { page: query.page, pageSize: query.pageSize };
	const items = await listTransactionPage(deps, filter, { ...page, sort: query.sort });

	return { ...(await pageItemsOf(deps, items, options)), ...page };
}

/** The count and the signed total of every transaction matching the filter. */
export async function transactionTotals(
	deps: ServiceDeps,
	query: TransactionTotalsRequest & Pick<NamedFilterRequest, "names">,
): Promise<TransactionTotals> {
	const currency = await getReportingCurrency(deps.db);
	const sums = await sumTransactions(deps, await filterOf(deps, query));
	const counted = sums.find((row) => row.currency === currency);

	return {
		total: sums.reduce((total, row) => total + row.count, 0),
		sum: {
			amount: counted?.amount ?? toMinorUnits(0),
			income: counted?.income ?? toMinorUnits(0),
			expense: counted?.expense ?? toMinorUnits(0),
			currency,
			skippedCount: sums
				.filter((row) => row.currency !== currency)
				.reduce((skipped, row) => skipped + row.count, 0),
		},
	};
}

/**
 * A page of the list with its count and sums, as the list reads them in two
 * requests: what an assistant reads in one call.
 */
export async function findTransactions(
	deps: ServiceDeps,
	query: AssistantListRequest,
): Promise<FilteredTransactionPage & TransactionTotals> {
	const [page, totals] = await Promise.all([
		listAllTransactions(deps, query),
		transactionTotals(deps, query),
	]);

	return { ...page, ...totals };
}

/**
 * The transactions `ids` names, in that order, as the list shows them; an
 * unknown id is absent. One read, for the rows a tool answers beside what a
 * service gave it by id.
 */
export async function transactionsById(
	deps: ServiceDeps,
	ids: readonly string[],
): Promise<TransactionRecord[]> {
	const rows = new Map((await listTransactionsById(deps, ids)).map((row) => [row.id, row]));

	return ids.flatMap((id) => rows.get(id) ?? []);
}

/** Transactions whose labels read the same, case, accents and spaces aside. */
export type LabelGroup = {
	/** The label most of them carry, as the bank wrote it. */
	label: string;
	count: number;
	/** Signed, in `currency`: a group never mixes currencies nor signs. */
	total: MinorUnits;
	currency: string;
	lastDate: IsoDate;
	/** The categories its transactions carry, `null` for uncategorised ones first. */
	categoryIds: (string | null)[];
};

type GroupDraft = Omit<LabelGroup, "label" | "categoryIds"> & {
	labels: Map<string, number>;
	categoryIds: Set<string | null>;
};

/** The label most rows carry; the first in code-point order among equals, so it never flickers. */
function mostFrequent(labels: ReadonlyMap<string, number>): string {
	let best = "";
	let bestCount = 0;

	for (const [label, count] of labels) {
		if (count > bestCount || (count === bestCount && label < best)) {
			best = label;
			bestCount = count;
		}
	}

	return best;
}

const nullFirst = (a: string | null, b: string | null) =>
	a === null ? -1 : b === null ? 1 : a < b ? -1 : 1;

/**
 * The transactions matching the list's filter, grouped by label as Sure's
 * « Catégoriser » offers them: case, accents and spaces aside, each currency
 * and each sign apart, as Sure keeps income and expenses apart. The largest
 * groups first, every one of them: the assistant reads them a page at a time.
 */
export async function groupTransactionsByLabel(
	deps: ServiceDeps,
	query: TransactionTotalsRequest & Pick<NamedFilterRequest, "names">,
): Promise<LabelGroup[]> {
	const rows = await sumTransactionsByLabel(deps, await filterOf(deps, query));
	const drafts = new Map<string, GroupDraft>();

	for (const row of rows) {
		const key = JSON.stringify([normalizeLabel(row.label), row.currency, row.outflow]);
		const draft = drafts.get(key) ?? {
			count: 0,
			total: toMinorUnits(0),
			currency: row.currency,
			lastDate: row.lastDate,
			labels: new Map<string, number>(),
			categoryIds: new Set<string | null>(),
		};

		draft.count += row.count;
		draft.total = toMinorUnits(draft.total + row.amount);
		draft.lastDate = row.lastDate > draft.lastDate ? row.lastDate : draft.lastDate;
		draft.labels.set(row.label, (draft.labels.get(row.label) ?? 0) + row.count);
		draft.categoryIds.add(row.categoryId);
		drafts.set(key, draft);
	}

	const groups = [...drafts.values()]
		.map(({ labels, categoryIds, ...draft }) => ({
			...draft,
			label: mostFrequent(labels),
			categoryIds: [...categoryIds].toSorted(nullFirst),
		}))
		.toSorted(
			(a, b) =>
				b.count - a.count ||
				a.label.localeCompare(b.label, "fr") ||
				a.currency.localeCompare(b.currency) ||
				a.total - b.total,
		);

	return groups;
}

/**
 * What an assistant's `create_transaction` adds to the sheet's fields, as
 * Sure's: a currency, which must be the account's; a category, a merchant
 * and tags, set and locked in the same write; and its own id for the line,
 * under which a retry finds the line instead of recording it twice.
 */
export type CreateTransactionOptions = {
	currency?: string | undefined;
	categoryId?: string | null | undefined;
	merchantId?: string | null | undefined;
	tagIds?: readonly string[] | undefined;
	externalId?: ExternalRef | undefined;
};

/** A transaction recorded, or for an assistant's id already used, the one it names. */
export type CreatedTransaction = TransactionItem & { created: boolean };

/** Records a transaction typed by the user, in its account's currency. */
export async function createTransaction(
	deps: ServiceDeps,
	accountId: string,
	input: TransactionInput,
	options: CreateTransactionOptions = {},
): Promise<CreatedTransaction> {
	await requireAccount(deps, accountId, "edit");
	const currency = await currencyOf(deps, accountId);
	const parsed = createTransactionSchema(currency).safeParse(input);

	if (!parsed.success) {
		throw validationError(parsed.error);
	}

	// Sure falls back to the account's currency and upcases what it is given;
	// a line in another one needs an exchange rate Archant does not have (AD-6).
	// The account's currency goes in `params`: Sure's message names it.
	if (options.currency !== undefined && options.currency.trim().toUpperCase() !== currency) {
		throw new AppError(
			"VALIDATION_ERROR",
			"The request is invalid.",
			[{ path: "currency", code: "currency_mismatch" }],
			{ currency },
		);
	}

	const result = await ingest(
		deps,
		accountId,
		{
			transactions: [
				{ ...parsed.data, externalId: null, reference: null, currency, pending: false },
			],
			balance: null,
			rejected: [],
		},
		{
			manual: true,
			classification: {
				categoryId: options.categoryId ?? null,
				merchantId: options.merchantId ?? null,
				tagIds: options.tagIds ?? [],
			},
			assistantKey:
				options.externalId === undefined ? undefined : externalRefKey(options.externalId),
		},
		{ origin: "user" },
	);
	const [id] = result.created;
	const [present] = result.groups.present;
	const [rejected] = result.rejected;

	if (rejected !== undefined) {
		throw rejectionError(rejected.reason);
	}

	if (present !== undefined && present.entryId !== null) {
		return { ...(await getTransaction(deps, present.entryId)), created: false };
	}

	if (id === undefined) {
		throw new AppError("INTERNAL_ERROR", "Something went wrong.");
	}

	await runImmediateRules(deps, [id]);

	return { ...(await getTransaction(deps, id)), created: true };
}

/** Edits a transaction on the user's behalf. */
export async function updateTransaction(
	deps: ServiceDeps,
	id: string,
	input: TransactionPatchInput,
	options: { keepTransfer?: boolean } = {},
): Promise<TransactionItem> {
	const accountAccess = Object.entries(input).some(
		([key, value]) =>
			value !== undefined &&
			!["categoryId", "merchantId", "tagIds", "previousTagIds", "notes"].includes(key),
	)
		? "edit"
		: "annotate";
	await requireEntry(deps, id, accountAccess);
	const current = await getTransaction(deps, id);
	const currency = await currencyOf(deps, current.accountId);
	const parsed = updateTransactionSchema(currency).safeParse(input);

	if (!parsed.success) {
		throw validationError(parsed.error);
	}

	const result = await updateLedgerTransaction(deps, id, parsed.data, {
		origin: "user",
		accountAccess,
		keepTransfer: options.keepTransfer,
	});

	if (result.status === "rejected") {
		throw rejectionError(result.reason);
	}

	if (result.changed) {
		await runImmediateRules(deps, [id]);
	}

	return getTransaction(deps, id);
}

/** The account, date and amount an assistant showed the owner, the amount as typed. */
export type ShownValues = { accountId: string; date: IsoDate; amount: string };

/**
 * A deleted transaction as it stood just before, with the rows that went, a
 * split's lines included.
 */
export type DeletedTransaction = { transaction: TransactionItem; deletedCount: number };

/**
 * Deletes a transaction for good. With `shown`, which an assistant passes and
 * the sheet never does, a transaction whose account, date or amount is no
 * longer the one shown is kept, and `TRANSACTION_CHANGED` names what differs.
 */
export async function deleteTransaction(
	deps: ServiceDeps,
	id: string,
	shown?: ShownValues,
): Promise<DeletedTransaction> {
	await requireEntry(deps, id, "edit");
	const transaction = await getTransaction(deps, id);
	let expected: ShownTransaction | undefined;

	if (shown !== undefined) {
		const amount = isCurrencyCode(transaction.currency)
			? parseAmount(shown.amount, transaction.currency)
			: null;

		if (amount === null) {
			throw new AppError("VALIDATION_ERROR", "The request is invalid.", [
				{ path: "amount", code: "invalid_amount" },
			]);
		}

		expected = { accountId: shown.accountId, date: shown.date, amount };
	}

	const { row, deletedCount } = await deleteLedgerTransaction(deps, id, {
		origin: "user",
		shown: expected,
	});

	// Its fields as the deletion read them: an edit between the first read and
	// the write would otherwise answer what the owner no longer had.
	return {
		transaction: {
			...transaction,
			label: row.label,
			notes: row.notes,
			excluded: row.excluded,
			categoryId: row.categoryId,
			merchantId: row.merchantId,
			tagIds: row.tagIds,
		},
		deletedCount,
	};
}

/** What « Fusionner avec… » lists for a possible duplicate, nearest date first. */
export async function listDuplicateCandidates(
	deps: ServiceDeps,
	id: string,
): Promise<DuplicateCandidate[]> {
	await requireEntry(deps, id, "read");
	return duplicateCandidates(deps, id);
}

/**
 * Merges a possible duplicate into the candidate the user picked, on the
 * user's behalf, and returns that candidate as it now stands.
 */
export async function mergeDuplicate(
	deps: ServiceDeps,
	id: string,
	body: MergeDuplicateRequest,
): Promise<TransactionItem> {
	await requireEntry(deps, body.into, "edit");
	await requireEntry(deps, id, "edit");
	await mergeLedgerDuplicate(deps, id, body.into);

	return getTransaction(deps, body.into);
}

/** Clears a possible-duplicate flag: « Ce n'est pas un doublon ». */
export async function dismissDuplicate(deps: ServiceDeps, id: string): Promise<TransactionItem> {
	await requireEntry(deps, id, "edit");
	await dismissLedgerDuplicate(deps, id);

	return getTransaction(deps, id);
}

/** « Ouvrir la fusion »'s booked lines, ten from `offset`, the latest first. */
export async function listPendingMergeCandidates(
	deps: ServiceDeps,
	id: string,
	query: PendingMergeCandidatesQuery,
): Promise<{ candidates: DuplicateCandidate[]; hasMore: boolean }> {
	await requireEntry(deps, id, "read");
	return pendingMergeCandidates(deps, id, query.offset);
}

/** The booked line « Doublon possible détecté » names, `null` for none. */
export async function getPostedMatch(
	deps: ServiceDeps,
	id: string,
): Promise<DuplicateCandidate | null> {
	await requireEntry(deps, id, "read");
	return postedMatchOf(deps, id);
}

/**
 * « Oui, fusionnez-les » or « Fusionner les opérations »: merges a pending
 * transaction into the booked line, and returns that line as it now stands.
 */
export async function mergePending(
	deps: ServiceDeps,
	id: string,
	body: MergeDuplicateRequest,
): Promise<TransactionItem> {
	await requireEntry(deps, body.into, "edit");
	await requireEntry(deps, id, "edit");
	await mergeLedgerPending(deps, id, body.into);

	return getTransaction(deps, body.into);
}

/** « Non, gardez les deux »: the suggestion never shows again. */
export async function dismissPostedMatch(deps: ServiceDeps, id: string): Promise<TransactionItem> {
	await requireEntry(deps, id, "edit");
	await dismissLedgerPostedMatch(deps, id);

	return getTransaction(deps, id);
}

/**
 * « Autoriser la mise à jour par la synchronisation »: clears every lock, and
 * returns the transaction as it now stands.
 */
export async function unlockTransaction(deps: ServiceDeps, id: string): Promise<TransactionItem> {
	await requireEntry(deps, id, "edit");
	await unlockLedgerTransaction(deps, id);

	return getTransaction(deps, id);
}

async function selectionOf(
	deps: ServiceDeps,
	selection: BulkSelectionRequest,
): Promise<BulkSelection> {
	return "ids" in selection ? selection : { filter: await filterOf(deps, selection.filter) };
}

/**
 * Sets the date, the label, the notes, the category, the merchant or the tags
 * of the selected transactions, on the user's behalf, as Sure's bulk drawer,
 * and counts the rows selected, split parents left out, and the rows changed.
 * With `expectedCount`, which an assistant passes and the bulk drawer never
 * does, a selection of another size writes nothing and throws
 * `BULK_COUNT_STALE`.
 */
export async function bulkUpdateTransactions(
	deps: ServiceDeps,
	body: BulkUpdateRequest,
	options: { expectedCount?: number | undefined } = {},
): Promise<{ updated: number; changed: number }> {
	const { name, ...rest } = body.patch;
	const { matched, changed, changedIds } = await bulkUpdateLedgerTransactions(
		deps,
		await selectionOf(deps, body.selection),
		{ ...rest, label: name },
		{ origin: "user", expectedCount: options.expectedCount },
	);

	await runImmediateRules(deps, changedIds);

	return { updated: matched, changed };
}

/**
 * Deletes the selected transactions for good and counts them, and the splits
 * it skipped because a line is a side of a confirmed transfer.
 */
export async function bulkDeleteTransactions(
	deps: ServiceDeps,
	body: BulkDeleteRequest,
): Promise<{ deleted: number; skipped: number }> {
	return bulkDeleteLedgerTransactions(deps, await selectionOf(deps, body.selection), {
		origin: "user",
	});
}

/** A split as its sheet shows it: the parent, excluded, and its children, oldest first. */
export type SplitItem = { parent: TransactionItem; children: TransactionItem[] };

async function splitItemOf(deps: ServiceDeps, split: Split): Promise<SplitItem> {
	const [parent, ...children] = await Promise.all(
		[split.parentId, ...split.childIds].map(async (id) => getTransaction(deps, id)),
	);

	if (parent === undefined) {
		throw new AppError("INTERNAL_ERROR", "Something went wrong.");
	}

	return { parent, children };
}

/** The lines of a split request, their amounts parsed in the currency of `id`'s account. */
async function parsedSplitLines(deps: ServiceDeps, id: string, input: SplitInput) {
	const current = await getTransaction(deps, id);
	const parsed = splitTransactionSchema(await currencyOf(deps, current.accountId)).safeParse(input);

	if (!parsed.success) {
		throw validationError(parsed.error);
	}

	return parsed.data.lines;
}

/** The split `id` belongs to, from its parent or a child; `NOT_FOUND` for an unsplit one. */
export async function getSplit(deps: ServiceDeps, id: string): Promise<SplitItem> {
	await requireEntry(deps, id, "read");
	return splitItemOf(deps, await splitOf(deps, id));
}

/** Splits a transaction into lines on the user's behalf (AD-20). */
export async function splitTransaction(
	deps: ServiceDeps,
	id: string,
	input: SplitInput,
): Promise<SplitItem> {
	await requireEntry(deps, id, "edit");
	const lines = await parsedSplitLines(deps, id, input);

	return splitItemOf(deps, await splitLedgerTransaction(deps, id, lines, { origin: "user" }));
}

/** Replaces a split's lines on the user's behalf, every child deleted and created again. */
export async function editSplit(
	deps: ServiceDeps,
	id: string,
	input: SplitInput,
): Promise<SplitItem> {
	await requireEntry(deps, id, "edit");
	const lines = await parsedSplitLines(deps, id, input);

	return splitItemOf(deps, await editLedgerSplit(deps, id, lines, { origin: "user" }));
}

/** Undoes a split on the user's behalf, and returns its parent as it now stands. */
export async function unsplitTransaction(deps: ServiceDeps, id: string): Promise<TransactionItem> {
	await requireEntry(deps, id, "edit");
	return getTransaction(deps, await unsplitLedgerTransaction(deps, id, { origin: "user" }));
}

/**
 * Converts a transaction of an investment account or a crypto exchange
 * into a trade on the user's behalf, as Sure's « Convertir en ordre »: the
 * trade takes its date and amount, and the transaction stays as its
 * excluded parent (AD-20).
 * Returns the trade.
 */
export async function convertTransaction(
	deps: ServiceDeps,
	id: string,
	input: ConvertTradeInput,
): Promise<TradeData> {
	await requireEntry(deps, id, "edit");
	const current = await getTransaction(deps, id);
	const currency = await tradeCurrency(deps, current.accountId);
	// The sign and the fee are the ledger's to check, after a line it cannot
	// convert is refused whatever the body says.
	const parsed = convertTradeSchema(currency, null).safeParse(input);

	if (!parsed.success) {
		throw validationError(parsed.error);
	}

	const trade = await convertLedgerTransaction(deps, id, parsed.data, { origin: "user" });

	return getTrade(deps, trade.id);
}
