import type { SnapshotRejectionCode } from "../../domain/balances/snapshot.ts";
import type { IsoDate } from "../../domain/dates.ts";
import type { LineKeys } from "../../domain/keys.ts";
import type { GroupCandidate, PendingCandidate } from "../../domain/pending.ts";
import type {
	NormalizedTransaction,
	ParsedStatement,
	RejectionCode,
	StatementBalance,
} from "../../domain/statement.ts";
import type { ServiceDeps } from "../deps.ts";
import type { KeyTarget } from "./entry-keys.ts";
import type { TransactionPatch } from "./patch.ts";
import type { Origin, Transaction } from "./shared.ts";

import { and, asc, eq, inArray, lte, ne, notExists } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";

import { balanceTypeOf } from "@archant/data/account-types";
import type { AccountType } from "@archant/data/account-types";
import type { MinorUnits } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";
import { bankConnections } from "@archant/data/schema/bank-connections";
import type { BankConnectorId } from "@archant/data/schema/bank-connections";
import { entries } from "@archant/data/schema/entries";
import { ASSISTANT_KEY_SOURCE } from "@archant/data/schema/entry-keys";
import type { ImportCounts } from "@archant/data/schema/imports";
import { imports } from "@archant/data/schema/imports";
import { merchants } from "@archant/data/schema/merchants";
import { taggings } from "@archant/data/schema/taggings";
import type { LockableField, TransactionExtra } from "@archant/data/schema/transactions";
import { transactions } from "@archant/data/schema/transactions";

import { snapshotRejectionFor } from "../../domain/balances/snapshot.ts";
import { toStoredBalance, toStoredBankBalance } from "../../domain/balances/stored-balance.ts";
import { addDays, today } from "../../domain/dates.ts";
import { fingerprintOf, lineKeys, pairLines, previewDigest, tripleOf } from "../../domain/keys.ts";
import { MAX_IDENTICAL_LINES, absorbPending, assignIdentical } from "../../domain/pending.ts";
import { rejectionFor } from "../../domain/statement.ts";
import { mergeExtra } from "../../domain/transaction-extra.ts";
import { AppError } from "../../lib/errors.ts";
import { accountIds, requireAccount } from "../account-access.ts";
import { accountWithOpeningDate, recomputeBalances } from "./balances.ts";
import { creditCardBalanceOf, rotateCurrentAnchor, writeAvailableCredit } from "./bank-link.ts";
import { attachKeys, entriesByKey, pairCandidates } from "./entry-keys.ts";
import { queueGoalInflows, reconcileGoalDeposits } from "./goal-deposits.ts";
import {
	categoryExists,
	categoryOriginOf,
	changeOf,
	detailOf,
	merchantExists,
	tagsExist,
	transactionRow,
} from "./patch.ts";
import { absorb, heldFingerprints, pendingOfConnection, suggestPostedMatches } from "./pending.ts";
import {
	KEYS_PER_LOOKUP,
	ROWS_PER_INSERT,
	inSequence,
	invalidField,
	lockedBy,
	oneByOne,
} from "./shared.ts";
import { snapshotOn } from "./snapshots.ts";
import { matchTransfers } from "./transfers.ts";

/**
 * Where the statement comes from. A manual line carries no key; an import's
 * lines are keyed under its source, a sync's under its connection's
 * connector (AD-7).
 */
export type IngestSource =
	| {
			manual: true;
			/** Set and locked on the created line, as an edit by the user would (AD-10). */
			classification?: ManualClassification | undefined;
			/**
			 * The `ext:` key an assistant gives the line: a line of the account
			 * holding it already is `present`, and nothing is written.
			 */
			assistantKey?: string | undefined;
	  }
	| { importId: string }
	| {
			connectionId: string;
			/**
			 * Sure's `pending_total`: the size of every pending line in the
			 * balance's currency when the balance counts pending lines, zero when
			 * it counts none, `null` when the lines are not all known.
			 */
			pendingTotal: MinorUnits | null;
	  };

/**
 * What an assistant's `create_transaction` sets on the line it records, as
 * Sure's: each one given is locked, so no rule changes it afterwards.
 */
type ManualClassification = {
	categoryId: string | null;
	merchantId: string | null;
	tagIds: readonly string[];
};

const NO_CLASSIFICATION: ManualClassification = { categoryId: null, merchantId: null, tagIds: [] };

/** The fields a classification sets, locked beside the typed ones. */
function classifiedFields(classification: ManualClassification): LockableField[] {
	return [
		classification.categoryId === null ? null : ("category" as const),
		classification.merchantId === null ? null : ("merchant" as const),
		classification.tagIds.length === 0 ? null : ("tags" as const),
	].filter((field) => field !== null);
}

/** Refuses, on its field, a category, a merchant or a tag that does not exist, as an edit does. */
async function refuseUnknown(tx: Transaction, classification: ManualClassification) {
	if (
		classification.categoryId !== null &&
		!(await categoryExists(tx, classification.categoryId))
	) {
		throw invalidField("categoryId");
	}

	if (
		classification.merchantId !== null &&
		!(await merchantExists(tx, classification.merchantId))
	) {
		throw invalidField("merchantId");
	}

	if (classification.tagIds.length > 0 && !(await tagsExist(tx, classification.tagIds))) {
		throw invalidField("tagIds");
	}
}

export type IngestOptions = {
	origin: Origin;
	/** Computes the groups and writes nothing: the import preview (AD-4). */
	dryRun?: boolean | undefined;
	/** The enclosing import reconciles once its own transaction commits. */
	deferGoalReconciliation?: boolean | undefined;
	/**
	 * The counts of the preview the owner agreed to, from an assistant's
	 * confirm: compared with the groups under the write lock, beside the digest.
	 */
	expectedCounts?: ImportCounts | undefined;
	/**
	 * The import is read and written in one request, under this write lock,
	 * with no stored preview to hold it to: the CSV transaction import.
	 */
	stateless?: boolean | undefined;
	/**
	 * A line already present or matched takes the line's category, tags and
	 * notes when it has them, unless the user locked that field (AD-10), as
	 * Sure's `TransactionImport#import!` updates the duplicate it finds.
	 */
	updateMatched?: boolean | undefined;
};

/** A line as the preview shows it; `entryId` names the entry it is or pairs with. */
type PreviewLine = {
	ref: string;
	date: IsoDate;
	amount: MinorUnits;
	label: string;
	/** The memo the file gives beside the label; `null` when it gives none. */
	notes: string | null;
	entryId: string | null;
};

/**
 * A refused line. `line` is `null` when the source could not read it, and
 * `ref` is then the line's position in the source rather than in the statement.
 */
type RejectedLine = {
	ref: string;
	reason: RejectionCode;
	line: { date: IsoDate; amount: MinorUnits; label: string } | null;
};

/** The five groups of an import preview (AD-4). */
export type IngestGroups = {
	/** New entries. */
	created: PreviewLine[];
	/** Recognised by a key: nothing is written. */
	present: PreviewLine[];
	/** Paired with an entry of another source: its keys are attached to it. */
	matched: PreviewLine[];
	/** Two entries equally near: created, flagged `possible_duplicate`. */
	duplicates: PreviewLine[];
	rejected: RejectedLine[];
};

/** How many lines fell in each group: the import's stored counts. */
export function countsOf(groups: IngestGroups): ImportCounts {
	return {
		created: groups.created.length,
		present: groups.present.length,
		matched: groups.matched.length,
		duplicates: groups.duplicates.length,
		rejected: groups.rejected.length,
	};
}

/**
 * What step 6 of the pipeline does with the statement balance (AD-8), in
 * stored balances (AD-5). `recorded`: confirm writes it as a snapshot owned by
 * the import. `present`: a snapshot with the same value is on that date
 * already, whoever wrote it, the opening anchor on its own date included.
 * `kept`: the user entered another value on that date, which stays, the
 * opening anchor's amount included; `gap` is `balance - recorded`.
 * `skipped`: the account cannot hold a snapshot on that date, or in that
 * currency.
 */
export type StatementBalanceOutcome =
	| { status: "recorded"; date: IsoDate; balance: MinorUnits }
	| { status: "present"; date: IsoDate; balance: MinorUnits }
	| { status: "kept"; date: IsoDate; balance: MinorUnits; recorded: MinorUnits; gap: MinorUnits }
	| {
			status: "skipped";
			date: IsoDate;
			balance: MinorUnits;
			reason: Exclude<SnapshotRejectionCode, "SNAPSHOT_EXISTS"> | "CURRENCY_MISMATCH";
	  };

export type IngestResult = {
	/** Entry ids written, in statement order: the created lines and the possible duplicates. */
	created: string[];
	/** Every refused line, the source's first; `ref` is the line's index in the statement. */
	rejected: { ref: string; reason: RejectionCode }[];
	groups: IngestGroups;
	/** The hash confirm compares with the preview's. */
	digest: string;
	/**
	 * The date a QIF import moves the opening anchor to, its amount kept, as
	 * Sure's `adjust_opening_anchor_if_needed!`; `null` when it stays.
	 */
	openingMovedTo: IsoDate | null;
	/** Step 7's outcome, `null` when the statement has no balance. */
	balance: StatementBalanceOutcome | null;
};

function filledFields(line: NormalizedTransaction): LockableField[] {
	return line.notes === null ? ["date", "amount", "label"] : ["date", "amount", "label", "notes"];
}

/**
 * A merchant name as `findOrCreateMerchants` compares it: composed, as the
 * merchant schema stores a name, then folded with the locale-aware case
 * `assertNameFree` uses.
 */
const foldedName = (name: string) => name.normalize("NFC").toLocaleLowerCase("fr");

/**
 * The merchant id of each line naming one, as Sure's
 * `find_or_create_merchant`: the merchant of that name, case aside, else one
 * created under it. Archant holds one household, so a bank's merchant is one
 * of its merchants, and one the user named first is the one found. Returns
 * the ids it created beside them.
 */
async function findOrCreateMerchants(
	tx: Transaction,
	lines: readonly NormalizedTransaction[],
	now: number,
): Promise<{ ids: Map<NormalizedTransaction, string>; created: string[] }> {
	const named = lines.flatMap((line) =>
		line.merchant === null || line.merchant === undefined
			? []
			: [{ line, name: line.merchant.normalize("NFC") }],
	);
	const ids = new Map<NormalizedTransaction, string>();

	if (named.length === 0) {
		return { ids, created: [] };
	}

	const byFold = new Map<string, string>();
	const stored = await tx
		.select({ id: merchants.id, name: merchants.name })
		.from(merchants)
		.orderBy(asc(merchants.createdAt), asc(merchants.id));

	// Two stored names folding alike: the older one is the merchant found.
	for (const { id, name } of stored) {
		const folded = foldedName(name);

		if (!byFold.has(folded)) {
			byFold.set(folded, id);
		}
	}

	const created: (typeof merchants.$inferInsert)[] = [];

	for (const { line, name } of named) {
		const folded = foldedName(name);
		let id = byFold.get(folded);

		if (id === undefined) {
			id = crypto.randomUUID();
			byFold.set(folded, id);
			created.push({ id, name, createdAt: now, updatedAt: now });
		}

		ids.set(line, id);
	}

	await inSequence(created, ROWS_PER_INSERT, (chunk) => tx.insert(merchants).values(chunk));

	return { ids, created: created.map(({ id }) => id) };
}

/**
 * Gives each entry a line was found on the line's category, tags and notes
 * when the line has them, as Sure's `TransactionImport#import!` updates the
 * duplicate it finds; a field the user locked stays (AD-10). Nothing here
 * moves a balance.
 */
async function updateMatched(
	tx: Transaction,
	found: readonly Paired[],
	origin: Origin,
	now: number,
): Promise<void> {
	await oneByOne(found, async ({ entryId, line }) => {
		const tagIds = line.tagIds ?? [];
		const patch: TransactionPatch = {
			...(line.categoryId === null || line.categoryId === undefined
				? {}
				: { categoryId: line.categoryId }),
			...(tagIds.length === 0 ? {} : { tagIds }),
			...(line.notes === null ? {} : { notes: line.notes }),
		};

		if (Object.keys(patch).length === 0) {
			return;
		}

		const change = changeOf(await transactionRow(tx, entryId), patch, origin);
		const detail = detailOf(change, origin, now);

		if (Object.keys(detail).length > 0) {
			await tx.update(transactions).set(detail).where(eq(transactions.entryId, entryId));
		}

		if (change.changed.includes("tags")) {
			await tx.delete(taggings).where(eq(taggings.transactionId, entryId));
			await tx
				.insert(taggings)
				.values(change.next.tagIds.map((tagId) => ({ transactionId: entryId, tagId })));
		}
	});
}

/**
 * Merges the bank's details into each entry a sync reads again, as Sure's
 * `apply_provider_extra` on every import, so a line stored before the bank
 * sent them, or before Archant kept them, gets them. Writes only what changes.
 * A pending line found on an entry is the old copy of a booked one, which it
 * leaves alone, as `groupLines` does.
 */
async function refreshDetails(tx: Transaction, found: readonly Paired[]): Promise<void> {
	const lines = found.filter(
		({ line }) => !line.pending && line.extra !== null && line.extra !== undefined,
	);
	const stored = new Map<string, TransactionExtra | null>();

	await inSequence(lines, KEYS_PER_LOOKUP, async (chunk) => {
		const rows = await tx
			.select({ entryId: transactions.entryId, extra: transactions.extra })
			.from(transactions)
			.where(
				inArray(
					transactions.entryId,
					chunk.map(({ entryId }) => entryId),
				),
			);

		for (const row of rows) {
			stored.set(row.entryId, row.extra);
		}
	});

	await oneByOne(lines, async ({ entryId, line }) => {
		const current = stored.get(entryId);
		const extra = mergeExtra(current, line.extra, line.pending);

		if (!isDeepStrictEqual(current, extra)) {
			await tx.update(transactions).set({ extra }).where(eq(transactions.entryId, entryId));
		}
	});
}

/** The previewed import a keyed ingest belongs to; anything else is unknown. */
async function previewedImport(tx: Transaction, importId: string, accountId: string) {
	const row = await tx
		.select({ source: imports.source, digest: imports.previewDigest })
		.from(imports)
		.where(
			and(
				eq(imports.id, importId),
				eq(imports.accountId, accountId),
				eq(imports.status, "previewed"),
			),
		)
		.get();

	if (row === undefined) {
		throw new AppError("NOT_FOUND", "No previewed import has this id.");
	}

	return row;
}

/** The connector a bank connection's lines are keyed under; anything else is unknown. */
async function connectionConnector(
	tx: Transaction,
	connectionId: string,
): Promise<BankConnectorId> {
	const row = await tx
		.select({ connector: bankConnections.connector })
		.from(bankConnections)
		.where(eq(bankConnections.id, connectionId))
		.get();

	if (row === undefined) {
		throw new AppError("NOT_FOUND", "No bank connection has this id.");
	}

	return row.connector;
}

type Keyed = { ref: string; line: NormalizedTransaction; keys: LineKeys };

type Paired = Keyed & { entryId: string };

/**
 * `absorbed` holds step 3's lines (AD-17): a booked line taking over a pending
 * entry, or a pending line refreshing one. Only a sync has them. `sharing`
 * holds the refs of created or matched lines whose fingerprint another entry
 * already holds; `grouped`, the refs of absorbed lines recognised within their group
 * of identical lines, whose fingerprint the entry does not take; `byAmount`,
 * the refs of booked lines that took a pending entry by amount, which keeps
 * its date.
 */
type Groups = {
	created: Keyed[];
	present: Paired[];
	matched: Paired[];
	duplicates: Keyed[];
	absorbed: Paired[];
	sharing: Set<string>;
	grouped: Set<string>;
	byAmount: Set<string>;
};

function previewLine({ ref, line, ...rest }: Keyed & { entryId?: string }): PreviewLine {
	return {
		ref,
		date: line.date,
		amount: line.amount,
		label: line.label,
		notes: line.notes,
		entryId: rest.entryId ?? null,
	};
}

/**
 * Sorts the accepted lines of a keyed statement into present, matched,
 * possible duplicates, absorbed and created (AD-7, AD-17), each in statement
 * order. A booked line is looked up by its external key, then its
 * fingerprint, as Sure keys a bank line by its reference before its content,
 * unless another line of the statement finds that entry by its own reference;
 * a pending line by its external key only, since its fingerprint shifts once
 * an identical line before it is booked. A key hit on a pending entry
 * absorbs the line, whatever its status, unless a booked line of the same
 * statement booked that entry first. Pending lines no key found are then
 * recognised within their group of identical lines (`assignIdentical`), and
 * booked lines no key found take a pending entry of the connection by amount
 * and date. A pending line never pairs by amount and date: it is recognised,
 * present on the entry its fingerprint names when it has no reference, or
 * created. A line whose entry the user deleted has no key left, so it goes
 * through the same steps as a new one, as Sure's importer creates what its
 * reference no longer finds.
 */
async function groupLines(
	tx: Transaction,
	accountId: string,
	target: KeyTarget,
	accepted: readonly Keyed[],
): Promise<Groups> {
	const known = await entriesByKey(
		tx,
		accountId,
		target.source,
		accepted.flatMap(({ keys }) =>
			keys.external === null ? [keys.fingerprint] : [keys.fingerprint, keys.external],
		),
	);
	const groups: Groups = {
		created: [],
		present: [],
		matched: [],
		duplicates: [],
		absorbed: [],
		sharing: new Set(),
		grouped: new Set(),
		byAmount: new Set(),
	};
	const remaining: (Keyed & { date: IsoDate; amount: MinorUnits })[] = [];
	const identical = new Map<string, Keyed[]>();
	// Entries this statement already booked or refreshed: a later pending line
	// for a booked one changes nothing, and step 3's amount match skips both.
	const booked = new Set<string>();
	const claimed = new Set<string>();

	// Entries a line of this statement finds by its reference: another line
	// whose fingerprint names one is its twin, not a second listing of it.
	const referenced = new Set(
		accepted.flatMap(({ keys }) => {
			const entry = keys.external === null ? undefined : known.get(keys.external);

			return entry === undefined ? [] : [entry.entryId];
		}),
	);

	for (const item of accepted) {
		const byExternal = item.keys.external === null ? undefined : known.get(item.keys.external);
		const byFingerprint = known.get(item.keys.fingerprint);
		// A booked twin an older sync collapsed into this entry comes back
		// listed first, with the entry's fingerprint: its own reference, which
		// no entry holds, says it is another operation (Sure's #4566). A
		// reference alone in the statement is the bank re-issuing it, as before.
		const twin =
			byExternal === undefined &&
			item.keys.external !== null &&
			byFingerprint !== undefined &&
			referenced.has(byFingerprint.entryId);
		const hit = item.line.pending || twin ? byExternal : (byExternal ?? byFingerprint);

		if (twin) {
			groups.sharing.add(item.ref);
		}

		if (hit === undefined && item.line.pending) {
			const triple = tripleOf(item.line);
			identical.set(triple, [...(identical.get(triple) ?? []), item]);
		} else if (hit === undefined) {
			remaining.push({ ...item, date: item.line.date, amount: item.line.amount });
		} else if (hit.pending && !booked.has(hit.entryId)) {
			// Only a bank connector's keys sit on a pending entry: only a sync gets here.
			groups.absorbed.push({ ...item, entryId: hit.entryId });
			claimed.add(hit.entryId);

			if (!item.line.pending) {
				booked.add(hit.entryId);
			}
		} else {
			groups.present.push({ ...item, entryId: hit.entryId });
		}
	}

	const pendingEntries =
		target.connectionId === null
			? []
			: await pendingOfConnection(tx, accountId, target.connectionId);
	const held = await heldFingerprints(
		tx,
		target.source,
		identical.size === 0
			? []
			: pendingEntries.filter(({ id }) => !claimed.has(id)).map(({ id }) => id),
	);
	const unattributed = new Set(held.keys());

	for (const [triple, lines] of identical) {
		// Each held key belongs to one triple: once all are placed, no index is left to try.
		const lowest = new Map<string, GroupCandidate>();

		for (
			let occurrence = 0;
			occurrence < MAX_IDENTICAL_LINES && unattributed.size > 0;
			occurrence += 1
		) {
			const key = fingerprintOf(triple, occurrence);
			const entry = held.get(key);

			if (entry !== undefined && !lowest.has(entry.id)) {
				lowest.set(entry.id, { ...entry, occurrence });
			}

			unattributed.delete(key);
		}

		const candidates = [...lowest.values()].filter(({ id }) => !claimed.has(id));

		const assigned = assignIdentical(
			lines.map((item) => ({
				item,
				referenced: item.keys.external !== null,
				holder: held.get(item.keys.fingerprint)?.id ?? null,
			})),
			candidates,
		);

		for (const {
			line: { item },
			entryId,
		} of assigned) {
			const named = entryId === null ? known.get(item.keys.fingerprint) : undefined;

			if (entryId !== null) {
				groups.absorbed.push({ ...item, entryId });
				groups.grouped.add(item.ref);
				claimed.add(entryId);
			} else if (named !== undefined && item.keys.external === null) {
				// Without a reference, the content is all the line has: that entry
				// listed again. Creating it would store the key twice.
				groups.present.push({ ...item, entryId: named.entryId });
			} else {
				groups.created.push(item);

				if (named !== undefined) {
					// A reference no entry holds is a new line, though its fingerprint
					// names another entry: it goes in, and leaves that fingerprint where
					// it is.
					groups.sharing.add(item.ref);
				}
			}
		}
	}

	// An excluded entry is never claimed by amount, as Sure's `where(excluded: false)`:
	// a stale one the cleanup excluded waits for its own reference (AD-17).
	const survivors = pendingEntries
		.filter(({ id, excluded }) => !claimed.has(id) && !excluded)
		.map((row): PendingCandidate => ({
			id: row.id,
			date: row.date,
			amount: toMinorUnits(row.amount),
		}));
	const unpaired: typeof remaining = [];

	for (const { line: item, survivorId } of absorbPending(remaining, survivors)) {
		if (survivorId === null) {
			unpaired.push(item);
		} else {
			groups.absorbed.push({
				ref: item.ref,
				line: item.line,
				keys: item.keys,
				entryId: survivorId,
			});
			groups.byAmount.add(item.ref);
		}
	}

	const candidates = await pairCandidates(
		tx,
		accountId,
		target.source,
		unpaired.map(({ date }) => date),
	);

	for (const { line: item, pairing } of pairLines(unpaired, candidates)) {
		const keyed = { ref: item.ref, line: item.line, keys: item.keys };

		if (pairing.kind === "matched") {
			groups.matched.push({ ...keyed, entryId: pairing.candidateId });
		} else if (pairing.kind === "tie") {
			groups.duplicates.push(keyed);
		} else {
			groups.created.push(keyed);
		}
	}

	for (const group of [groups.created, groups.present, groups.absorbed]) {
		group.sort((a, b) => Number(a.ref) - Number(b.ref));
	}

	return groups;
}

/**
 * Whether a written line is a split record's: a parent, excluded and locked
 * so, with its lines as children (AD-20). A possible duplicate stays whole.
 */
const splitOf = (row: { line: NormalizedTransaction; duplicate: boolean }) =>
	row.duplicate ? [] : (row.line.splitLines ?? []);

const isSplit = (row: { line: NormalizedTransaction; duplicate: boolean }) =>
	splitOf(row).length > 0;

/**
 * The children of each imported split (AD-20), as `services/ledger/splits.ts`
 * inserts them: the parent's account, date, currency and merchant, one
 * millisecond apart so they keep the file's order, never keyed, so no
 * import, sync or revert takes one for a bank line. Their category, tags and
 * notes lock as the import's origin locks them.
 */
async function insertImportedSplits(
	tx: Transaction,
	accountId: string,
	rows: readonly {
		id: string;
		line: NormalizedTransaction;
		duplicate: boolean;
		merchantId: string | null;
	}[],
	options: { origin: Origin; now: number },
): Promise<void> {
	const children = rows.flatMap(({ id, line, duplicate, merchantId }) =>
		splitOf({ line, duplicate }).map((split) => ({
			id: crypto.randomUUID(),
			parentId: id,
			line,
			merchantId,
			split,
			lockedFields: lockedBy(
				options.origin,
				{},
				[
					"date",
					"amount",
					"label",
					"excluded",
					...(split.notes === null ? [] : ["notes" as const]),
					...(split.categoryId === null ? [] : ["category" as const]),
					...(split.tagIds.length === 0 ? [] : ["tags" as const]),
				],
				options.now,
			),
		})),
	);

	await inSequence([...children.entries()], ROWS_PER_INSERT, (chunk) =>
		tx.insert(entries).values(
			chunk.map(([index, { id, parentId, line, split }]) => ({
				id,
				accountId,
				kind: "transaction" as const,
				date: line.date,
				amount: split.amount,
				currency: line.currency,
				parentEntryId: parentId,
				createdAt: options.now + index,
				updatedAt: options.now + index,
			})),
		),
	);
	await inSequence(children, ROWS_PER_INSERT, (chunk) =>
		tx.insert(transactions).values(
			chunk.map(({ id, merchantId, split, lockedFields }) => ({
				entryId: id,
				label: split.label,
				notes: split.notes,
				merchantId,
				categoryId: split.categoryId,
				categoryOrigin: split.categoryId === null ? null : categoryOriginOf(options.origin),
				lockedFields,
			})),
		),
	);
	await inSequence(
		children.flatMap(({ id, split }) =>
			[...new Set(split.tagIds)].map((tagId) => ({ transactionId: id, tagId })),
		),
		ROWS_PER_INSERT,
		(chunk) => tx.insert(taggings).values(chunk),
	);
}

/**
 * Where a QIF import moves the opening anchor: the day before its earliest
 * line, when that line precedes the anchor, as Sure's
 * `QifImport#adjust_opening_anchor_if_needed!`. No other source moves it.
 * `null` when it stays, or when another entry already sits on or before that
 * day, as Sure's `OpeningBalanceManager#date_error` then leaves it.
 */
async function qifOpeningMove(
	tx: Transaction,
	account: Pick<LedgerAccount, "id" | "openingId" | "openingDate">,
	lines: readonly Keyed[],
): Promise<IsoDate | null> {
	const [earliest] = lines.map(({ line }) => line.date).toSorted();

	if (earliest === undefined || earliest >= account.openingDate) {
		return null;
	}

	const date = addDays(earliest, -1);
	const blocking = await tx
		.select({ id: entries.id })
		.from(entries)
		.where(
			and(
				eq(entries.accountId, account.id),
				ne(entries.id, account.openingId),
				lte(entries.date, date),
			),
		)
		.limit(1)
		.get();

	return blocking === undefined ? date : null;
}

/** The account as `ingest` reads it, its opening anchor beside it. */
type LedgerAccount = Awaited<ReturnType<typeof accountWithOpeningDate>>;

type BalancePlan = {
	outcome: StatementBalanceOutcome;
	/** The snapshot already on the statement's date, if any. */
	existing: { id: string; balance: MinorUnits; importId: string | null } | undefined;
	importId: string;
};

/**
 * Step 6 of the pipeline, planned (AD-8): what the statement balance becomes,
 * placed as a snapshot is, before the opening date included. A snapshot the
 * user entered on that date wins, and so does the opening anchor on its own
 * date, which only the owner sets; one an earlier import wrote gives way, as
 * the bank's latest file is the better word, and Sure's `ReconciliationManager`
 * updates in place.
 */
async function planStatementBalance(
	tx: Transaction,
	account: Pick<LedgerAccount, "id" | "type" | "currency" | "openingId" | "openingBalance">,
	statementBalance: StatementBalance,
	context: { openingDate: IsoDate; today: IsoDate },
	importId: string,
): Promise<BalancePlan> {
	const { date } = statementBalance;
	const balance = toStoredBalance(account, statementBalance.amount);
	const placed = snapshotRejectionFor(date, context);
	const reason =
		(placed === "OPENING_DATE" ? null : placed) ??
		(statementBalance.currency === account.currency ? null : "CURRENCY_MISMATCH");

	if (reason !== null) {
		return { outcome: { status: "skipped", date, balance, reason }, existing: undefined, importId };
	}

	const row =
		placed === "OPENING_DATE"
			? { id: account.openingId, balance: account.openingBalance, importId: null }
			: await snapshotOn(tx, account.id, date);
	const existing = row === undefined ? undefined : { ...row, balance: toMinorUnits(row.balance) };

	// As a line already present: an equal value writes nothing, so a re-import
	// changes nothing and the first import stays the owner.
	if (existing?.balance === balance) {
		return { outcome: { status: "present", date, balance }, existing, importId };
	}

	if (existing !== undefined && existing.importId === null) {
		const recorded = existing.balance;

		return {
			outcome: { status: "kept", date, balance, recorded, gap: toMinorUnits(balance - recorded) },
			existing,
			importId,
		};
	}

	return { outcome: { status: "recorded", date, balance }, existing, importId };
}

/**
 * Step 6 of the pipeline, written: inserts the statement balance as a
 * snapshot owned by the import, or moves an earlier import's snapshot to it.
 * Returns the date written, `null` when nothing was.
 */
async function writeStatementBalance(
	tx: Transaction,
	account: { id: string; currency: string },
	plan: BalancePlan,
	now: number,
): Promise<IsoDate | null> {
	const { outcome, existing, importId } = plan;

	if (outcome.status !== "recorded") {
		return null;
	}

	if (existing === undefined) {
		await tx.insert(entries).values({
			id: crypto.randomUUID(),
			accountId: account.id,
			kind: "valuation",
			valuationKind: "reconciliation",
			date: outcome.date,
			amount: outcome.balance,
			currency: account.currency,
			importId,
			createdAt: now,
			updatedAt: now,
		});
	} else {
		await tx
			.update(entries)
			.set({ amount: outcome.balance, importId, updatedAt: now })
			.where(eq(entries.id, existing.id));
	}

	return outcome.date;
}

/**
 * Confirm writes only what the preview showed: the same groups, and for an
 * assistant the counts the owner agreed to. The counts now go in `params`, so
 * the assistant can show them; they are counts, never amounts (AD-14).
 */
function assertPreviewHolds(
	stored: string | null,
	digest: string,
	expected: ImportCounts | undefined,
	counts: ImportCounts,
): void {
	const groups = ["created", "present", "matched", "duplicates", "rejected"] as const;
	const sameCounts =
		expected === undefined || groups.every((group) => expected[group] === counts[group]);

	if (stored !== digest || !sameCounts) {
		throw new AppError(
			"IMPORT_PREVIEW_STALE",
			stored === digest
				? "The counts given are not the preview's."
				: "The account changed since the preview.",
			undefined,
			Object.fromEntries(groups.map((group) => [group, String(counts[group])])),
		);
	}
}

/**
 * Step 7 for a sync, planned: the bank's balance becomes the account's
 * `current_anchor` (AD-8), dated today whatever day the bank says it
 * describes, as Sure's `set_current_balance`; the one it supersedes stays as
 * a reconciliation (`rotateCurrentAnchor`).
 * Skipped in another currency: FR56 wants the bank's own figure, unconverted,
 * and then nothing changes.
 */
function planCurrentAnchor(
	account: { type: AccountType; currency: string },
	statementBalance: StatementBalance,
	day: IsoDate,
	interpreted: MinorUnits | null,
): StatementBalanceOutcome {
	const balance = interpreted ?? toStoredBankBalance(account, statementBalance.amount);

	return statementBalance.currency === account.currency
		? { status: "recorded", date: day, balance }
		: { status: "skipped", date: day, balance, reason: "CURRENCY_MISMATCH" };
}

/**
 * Writes a statement into one account, in one transaction, following the
 * pipeline order of AD-4. A manual line carries no key and is always
 * created; an import's or a sync's lines are keyed and grouped (AD-7), and a
 * sync's reconcile with pending entries (AD-17): absorbed in place, and
 * never deleted when the bank stops listing them, as Sure. With `dryRun`,
 * the groups are computed and nothing is written. Confirming an import
 * refuses with `IMPORT_PREVIEW_STALE` when the groups differ from its
 * preview, and marks it confirmed with its counts in the same transaction.
 * A sync's statement balance becomes the account's `current_anchor`, the
 * anchor it supersedes a reconciliation on its own day.
 */
export async function ingest(
	deps: ServiceDeps,
	accountId: string,
	statement: ParsedStatement,
	source: IngestSource,
	options: IngestOptions,
): Promise<IngestResult> {
	const scoped = "connectionId" in source ? { ...deps, actor: undefined } : deps;
	const ingested = await deps.db.transaction(
		async (tx) => {
			await requireAccount({ ...scoped, db: tx }, accountId, "edit");
			const account = await accountWithOpeningDate(tx, accountId);
			const target =
				"importId" in source
					? {
							id: source.importId,
							...(await previewedImport(tx, source.importId, accountId)),
						}
					: null;
			const connectionId = "connectionId" in source ? source.connectionId : null;
			const pendingTotal = "pendingTotal" in source ? source.pendingTotal : null;
			const keyTarget: KeyTarget | null =
				target !== null
					? { source: target.source, importId: target.id, connectionId: null }
					: connectionId === null
						? null
						: {
								source: await connectionConnector(tx, connectionId),
								importId: null,
								connectionId,
							};
			const context = { currency: account.currency, today: today(deps.timeZone) };
			const accepted: Keyed[] = [];
			const refused: (RejectedLine & { line: NonNullable<RejectedLine["line"]> })[] = [];

			// 1. Reject lines the account cannot hold. Keys cover every line,
			// refused ones included, so a line's occurrence index never depends on
			// which lines the account refuses.
			for (const [index, { line, keys }] of lineKeys(statement.transactions).entries()) {
				const reason = rejectionFor(line, context);
				const ref = String(index);

				if (reason === null) {
					accepted.push({ ref, line, keys });
				} else {
					refused.push({
						ref,
						reason,
						line: { date: line.date, amount: line.amount, label: line.label },
					});
				}
			}

			// 2. Key matching, batched per statement (AD-7). A manual line has no
			// key, but for the one an assistant gives it: holding it, the line is
			// already there.
			const assistantKey = "manual" in source ? source.assistantKey : undefined;
			const known =
				assistantKey === undefined
					? undefined
					: (await entriesByKey(tx, accountId, ASSISTANT_KEY_SOURCE, [assistantKey])).get(
							assistantKey,
						);
			const grouped: Groups =
				keyTarget === null
					? {
							created: known === undefined ? accepted : [],
							present:
								known === undefined
									? []
									: accepted.map((item) => ({ ...item, entryId: known.entryId })),
							matched: [],
							duplicates: [],
							absorbed: [],
							sharing: new Set(),
							grouped: new Set(),
							byAmount: new Set(),
						}
					: await groupLines(tx, accountId, keyTarget, accepted);
			const unreadable: RejectedLine[] = statement.rejected.map((item) => ({
				...item,
				line: null,
			}));
			const groups: IngestGroups = {
				created: grouped.created.map(previewLine),
				present: grouped.present.map(previewLine),
				matched: grouped.matched.map(previewLine),
				duplicates: grouped.duplicates.map(previewLine),
				rejected: [...unreadable, ...refused],
			};
			const written = [
				...grouped.created.map((item) => ({ ...item, duplicate: false })),
				...grouped.duplicates.map((item) => ({ ...item, duplicate: true })),
			];
			const openingMovedTo =
				target?.source === "qif" ? await qifOpeningMove(tx, account, accepted) : null;
			// 6. The statement balance, planned here so the preview shows it and
			// the digest covers it. A manual statement carries none.
			const balancePlan =
				target === null || statement.balance === null
					? null
					: await planStatementBalance(
							tx,
							account,
							statement.balance,
							{ openingDate: openingMovedTo ?? account.openingDate, today: context.today },
							target.id,
						);
			// A card's balance is read as its bank account says, Sure's
			// `interpret_credit_card_balance`; in another currency nothing changes.
			const card =
				connectionId === null ||
				statement.balance === null ||
				statement.balance.currency !== account.currency ||
				account.bankAccountId === null
					? null
					: await creditCardBalanceOf(
							tx,
							account,
							account.bankAccountId,
							toStoredBankBalance(account, statement.balance.amount),
						);
			// A card with no limit to read its available credit against keeps its balance.
			const anchorPlan =
				connectionId === null || statement.balance === null || card?.balance === null
					? null
					: planCurrentAnchor(account, statement.balance, context.today, card?.balance ?? null);
			const digest = previewDigest([
				...(["created", "present", "matched", "duplicates"] as const).flatMap((group) =>
					groups[group].map(({ ref, entryId }) => ({ group, ref, entryId })),
				),
				...unreadable.map(({ ref, reason }) => ({ group: `source:${reason}`, ref, entryId: null })),
				...refused.map(({ ref, reason }) => ({ group: `ledger:${reason}`, ref, entryId: null })),
				// The opening date confirm would write must be the one the preview showed.
				{ group: "opening", ref: JSON.stringify(openingMovedTo), entryId: null },
				// A snapshot entered on that date since the preview turns `recorded`
				// into `kept`: confirm must not write what the preview did not show.
				{
					group: "balance",
					ref: JSON.stringify(balancePlan?.outcome ?? null),
					entryId: balancePlan?.existing?.id ?? null,
				},
			]);
			const result: IngestResult = {
				created: [],
				rejected: groups.rejected.map(({ ref, reason }) => ({ ref, reason })),
				groups,
				digest,
				openingMovedTo,
				balance: balancePlan?.outcome ?? anchorPlan,
			};

			if (options.dryRun === true) {
				return result;
			}

			if (target !== null && options.stateless !== true) {
				assertPreviewHolds(target.digest, digest, options.expectedCounts, countsOf(groups));
			}

			const classification =
				"manual" in source ? (source.classification ?? NO_CLASSIFICATION) : NO_CLASSIFICATION;

			if (written.length > 0) {
				await refuseUnknown(tx, classification);
			}

			// 3. Pending reconciliation (AD-17): each absorbed line updates its
			// entry in place, keeping its id and everything the user set.
			const now = Date.now();
			const absorbedFrom: IsoDate[] = [];
			// Only for lines written or absorbed: a line already present changes nothing.
			const { ids: merchantIds, created: createdMerchants } = await findOrCreateMerchants(
				tx,
				[...written, ...grouped.absorbed].map(({ line }) => line),
				now,
			);

			if (keyTarget !== null) {
				await oneByOne(grouped.absorbed, async ({ ref, entryId, line, keys }) => {
					// An entry keeps one fingerprint per group: a second one, from a
					// shifted index, would later name it for a twin bought since, which
					// would then never go in.
					const taken = grouped.grouped.has(ref) ? { ...keys, fingerprint: null } : keys;

					absorbedFrom.push(
						await absorb(
							tx,
							entryId,
							{
								line,
								keys: taken,
								merchantId: merchantIds.get(line) ?? null,
								keepDate: grouped.byAmount.has(ref),
							},
							keyTarget,
							options.origin,
							now,
						),
					);
				});
			}

			// 4. Insert the new entries, attach keys to matched ones. An
			// assistant's merchant, locked, wins over the one the line names, and
			// so do its category and tags over the ones a file maps.
			const rows = written.map((item) => ({
				...item,
				id: crypto.randomUUID(),
				merchantId: classification.merchantId ?? merchantIds.get(item.line) ?? null,
				categoryId: classification.categoryId ?? item.line.categoryId ?? null,
				tagIds:
					classification.tagIds.length > 0 ? classification.tagIds : [...(item.line.tagIds ?? [])],
			}));

			await inSequence(rows, ROWS_PER_INSERT, (chunk) =>
				tx.insert(entries).values(
					chunk.map(({ id, line }) => ({
						id,
						accountId,
						kind: "transaction" as const,
						date: line.date,
						amount: line.amount,
						currency: line.currency,
						// The creation marker a revert deletes by. Matched entries get
						// keys only: keys alone cannot tell them from created ones.
						importId: target?.id ?? null,
						createdAt: now,
						updatedAt: now,
					})),
				),
			);
			const locksOf = (line: NormalizedTransaction) =>
				lockedBy(
					options.origin,
					{},
					[...filledFields(line), ...classifiedFields(classification)],
					now,
				);

			await inSequence(rows, ROWS_PER_INSERT, (chunk) =>
				tx.insert(transactions).values(
					chunk.map(({ id, line, duplicate, merchantId, categoryId }) => ({
						entryId: id,
						label: line.label,
						notes: line.notes,
						reference: line.reference,
						possibleDuplicate: duplicate,
						pending: line.pending,
						extra: line.extra ?? null,
						excluded: isSplit({ line, duplicate }),
						lockedFields: isSplit({ line, duplicate })
							? lockedBy("user", locksOf(line), ["excluded"], now)
							: locksOf(line),
						categoryId,
						categoryOrigin: categoryId === null ? null : categoryOriginOf(options.origin),
						merchantId,
					})),
				),
			);
			await inSequence(
				rows.flatMap(({ id, tagIds }) => tagIds.map((tagId) => ({ transactionId: id, tagId }))),
				ROWS_PER_INSERT,
				(chunk) => tx.insert(taggings).values(chunk),
			);

			await insertImportedSplits(tx, accountId, rows, {
				origin: options.origin,
				now,
			});

			if (assistantKey !== undefined) {
				await attachKeys(
					tx,
					accountId,
					{ source: ASSISTANT_KEY_SOURCE, importId: null, connectionId: null },
					rows.map(({ id }) => ({
						entryId: id,
						keys: { fingerprint: null, external: assistantKey },
					})),
				);
			}

			if (keyTarget !== null) {
				const sharing = rows.filter(({ ref }) => grouped.sharing.has(ref));

				await attachKeys(tx, accountId, keyTarget, [
					...rows
						.filter(({ ref }) => !grouped.sharing.has(ref))
						.map(({ id, keys }) => ({ entryId: id, keys })),
					...grouped.matched
						.filter(({ ref }) => !grouped.sharing.has(ref))
						.map(({ entryId, keys }) => ({ entryId, keys })),
				]);
				await attachKeys(
					tx,
					accountId,
					keyTarget,
					[
						...sharing.map(({ id, keys }) => ({ entryId: id, keys })),
						...grouped.matched
							.filter(({ ref }) => grouped.sharing.has(ref))
							.map(({ entryId, keys }) => ({ entryId, keys })),
					],
					{ keepExisting: true },
				);
			}

			if (options.updateMatched === true) {
				await updateMatched(tx, [...grouped.present, ...grouped.matched], options.origin, now);
			}

			await refreshDetails(tx, [...grouped.present, ...grouped.matched]);

			// A new booked line may repeat a pending entry at another amount, a
			// tip added: suggested on that entry, never merged (Sure's fuzzy match).
			// Only a sync's lines, since only a connection's keys sit on a pending
			// entry, and with the bank's merchant, before any rule.
			if (connectionId !== null) {
				await suggestPostedMatches(
					tx,
					accountId,
					connectionId,
					rows
						.filter(({ line }) => !line.pending)
						// In statement order, the possible duplicates among the created lines.
						.toSorted((a, b) => Number(a.ref) - Number(b.ref))
						.map(({ id, line }) => ({ id, line, merchantId: merchantIds.get(line) ?? null })),
				);
			}

			if (target !== null) {
				await tx
					.update(imports)
					.set({
						status: "confirmed",
						confirmedAt: now,
						// Nothing reads the file after confirm, and it holds the full
						// account number and every amount (AD-14).
						content: Buffer.alloc(0),
						counts: countsOf(groups),
					})
					.where(eq(imports.id, target.id));
			}

			// As Sure, the date moves and the amount stays: today's balance moves
			// by the lines, and a revert leaves the anchor where it is.
			if (openingMovedTo !== null) {
				await tx
					.update(entries)
					.set({ date: openingMovedTo, updatedAt: now })
					.where(eq(entries.id, account.openingId));
			}

			// A merchant this ingest created that no line kept, an absorbed entry
			// keeping its own, would sit in « Réglages › Marchands » with no
			// transaction, where Sure lists a provider's merchant only once a
			// transaction holds it.
			await inSequence(createdMerchants, KEYS_PER_LOOKUP, (chunk) =>
				tx
					.delete(merchants)
					.where(
						and(
							inArray(merchants.id, chunk),
							notExists(
								tx
									.select({ id: transactions.entryId })
									.from(transactions)
									.where(eq(transactions.merchantId, merchants.id)),
							),
						),
					),
			);

			// 5. Transfer matching, once every new row exists, over every unmatched
			// line of the household as Sure's family sync (AD-11).
			const transferInflows = new Set(
				await matchTransfers(tx, now, undefined, await accountIds({ ...scoped, db: tx }, "edit")),
			);

			// 6. The statement balance (AD-8). A sync's earlier bank figure stays
			// as a reconciliation, so one missing line cannot shift the whole past.
			const snapshotDate =
				balancePlan === null ? null : await writeStatementBalance(tx, account, balancePlan, now);

			// With the anchor, so a card's debt and its « Crédit disponible » never disagree.
			if (card !== null) {
				await writeAvailableCredit(tx, account, card.availableCredit, now);
			}

			const anchorWritten =
				anchorPlan?.status === "recorded"
					? await rotateCurrentAnchor(
							tx,
							account,
							anchorPlan,
							{ id: account.openingId, date: openingMovedTo ?? account.openingDate },
							now,
							pendingTotal,
						)
					: null;

			// 7. Recompute balances from the earliest date this write touched.
			const [earliest] = [
				...rows.map(({ line }) => line.date),
				...absorbedFrom,
				...(openingMovedTo === null ? [] : [openingMovedTo]),
				...(snapshotDate === null ? [] : [snapshotDate]),
				...(anchorWritten === null ? [] : [anchorWritten]),
			].toSorted();

			if (earliest !== undefined) {
				await recomputeBalances(tx, account, earliest, deps.timeZone);
			}

			const acceptsCashInflow =
				connectionId !== null ||
				("manual" in source && balanceTypeOf(account.type) === "investment");
			const inflows = rows
				.filter(
					({ id, line }) =>
						!line.pending && line.amount > 0 && (acceptsCashInflow || transferInflows.has(id)),
				)
				.map(({ id }) => id);
			const syncedInflows =
				connectionId === null
					? []
					: [...grouped.absorbed, ...grouped.matched, ...grouped.present]
							.filter(({ line }) => !line.pending && line.amount > 0)
							.map(({ entryId }) => entryId);

			await queueGoalInflows(tx, deps.timeZone, [...inflows, ...syncedInflows]);

			result.created.push(...rows.map((row) => row.id));

			return result;
		},
		{ behavior: "immediate" },
	);

	if (options.dryRun !== true && options.deferGoalReconciliation !== true) {
		await reconcileGoalDeposits(deps);
	}
	return ingested;
}
