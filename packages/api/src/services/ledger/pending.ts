import type { IsoDate } from "../../domain/dates.ts";
import type { GroupCandidate, PostedMatchSuggestion } from "../../domain/pending.ts";
import type { NormalizedTransaction } from "../../domain/statement.ts";
import type { ServiceDeps } from "../deps.ts";
import type { KeyTarget, WrittenKeys } from "./entry-keys.ts";
import type { Origin, Transaction } from "./shared.ts";

import { and, asc, between, eq, exists, inArray, lt, ne } from "drizzle-orm";

import { toMinorUnits } from "@archant/data/money";
import { entries } from "@archant/data/schema/entries";
import { entryKeys } from "@archant/data/schema/entry-keys";
import type { EntryKeySource } from "@archant/data/schema/entry-keys";
import { transactions } from "@archant/data/schema/transactions";

import { addDays, minDate } from "../../domain/dates.ts";
import {
	PENDING_WINDOW_DAYS,
	SUGGESTION_WINDOW_DAYS,
	reconcileFuzzily,
	suggestPostedMatch,
} from "../../domain/pending.ts";
import { mergeExtra } from "../../domain/transaction-extra.ts";
import { attachKeys } from "./entry-keys.ts";
import { changeOf, detailOf, transactionRow } from "./patch.ts";
import { KEYS_PER_LOOKUP, inSequence, oneByOne } from "./shared.ts";

/** The key of the connection on the entry `entries` names, as `pendingOfConnection` asks. */
function keyedBy(tx: Transaction, connectionId: string) {
	return exists(
		tx
			.select({ key: entryKeys.key })
			.from(entryKeys)
			.where(and(eq(entryKeys.entryId, entries.id), eq(entryKeys.connectionId, connectionId))),
	);
}

/**
 * The account's pending entries carrying a key of the connection (AD-17):
 * those a statement of that connection speaks for, so its booked lines may
 * absorb them, as Sure's `find_pending_transaction` keeps to the entries of
 * the line's `source`.
 */
export async function pendingOfConnection(
	tx: Transaction,
	accountId: string,
	connectionId: string,
) {
	return tx
		.select({
			id: entries.id,
			date: entries.date,
			amount: entries.amount,
			excluded: transactions.excluded,
		})
		.from(entries)
		.innerJoin(transactions, eq(transactions.entryId, entries.id))
		.where(
			and(
				eq(entries.accountId, accountId),
				eq(transactions.pending, true),
				keyedBy(tx, connectionId),
			),
		);
}

/**
 * Stores, on the pending entries of the connection, the suggestion each new
 * booked line `lines` makes, in statement order, as Sure's adapter after it
 * saves a new posted line (`suggestPostedMatch`). The candidates are read
 * once every line is in, so an entry the statement booked is none. An entry
 * holding a suggestion, or one dismissed, keeps it, as Sure's
 * `store_duplicate_suggestion` keeps the first one found; it still counts
 * among a line's candidates, so two fit entries stay ambiguous. `merchantId`
 * is the bank's, before rules, as Sure's `merchant&.id`.
 */
export async function suggestPostedMatches(
	tx: Transaction,
	accountId: string,
	connectionId: string,
	lines: readonly { id: string; line: NormalizedTransaction; merchantId: string | null }[],
): Promise<void> {
	const dates = lines.map(({ line }) => line.date).toSorted();
	const [first] = dates;
	const last = dates.at(-1);

	if (first === undefined || last === undefined) {
		return;
	}

	const rows = await tx
		.select({
			id: entries.id,
			date: entries.date,
			amount: entries.amount,
			currency: entries.currency,
			merchantId: transactions.merchantId,
			label: transactions.label,
			postedMatchId: transactions.postedMatchId,
			dismissed: transactions.postedMatchDismissed,
		})
		.from(entries)
		.innerJoin(transactions, eq(transactions.entryId, entries.id))
		.where(
			and(
				eq(entries.accountId, accountId),
				eq(transactions.pending, true),
				between(entries.date, addDays(first, -SUGGESTION_WINDOW_DAYS), last),
				keyedBy(tx, connectionId),
			),
		)
		.orderBy(entries.createdAt, entries.id);
	const candidates = rows.map((row) => ({ ...row, amount: toMinorUnits(row.amount) }));
	const holding = new Set(
		rows.filter((row) => row.postedMatchId !== null || row.dismissed).map(({ id }) => id),
	);
	const stored: { pendingId: string; postedId: string; suggestion: PostedMatchSuggestion }[] = [];

	for (const { id, line, merchantId } of lines) {
		const suggestion = suggestPostedMatch(
			{ date: line.date, amount: line.amount, merchantId, label: line.label },
			candidates.filter((candidate) => candidate.currency === line.currency),
		);

		if (suggestion !== null && !holding.has(suggestion.id)) {
			holding.add(suggestion.id);
			stored.push({ pendingId: suggestion.id, postedId: id, suggestion });
		}
	}

	await oneByOne(stored, ({ pendingId, postedId, suggestion }) =>
		tx
			.update(transactions)
			.set({ postedMatchId: postedId, postedMatchConfidence: suggestion.confidence })
			.where(eq(transactions.entryId, pendingId)),
	);
}

/**
 * The `fp:` keys the entries `ids` hold under `source`, each with its entry
 * and whether that entry holds an `ext:` key too.
 */
export async function heldFingerprints(
	tx: Transaction,
	source: EntryKeySource,
	ids: readonly string[],
): Promise<Map<string, Omit<GroupCandidate, "occurrence">>> {
	const rows: { key: string; id: string; createdAt: number }[] = [];

	await inSequence(ids, KEYS_PER_LOOKUP, async (chunk) => {
		rows.push(
			...(await tx
				.select({ key: entryKeys.key, id: entries.id, createdAt: entries.createdAt })
				.from(entryKeys)
				.innerJoin(entries, eq(entries.id, entryKeys.entryId))
				.where(and(eq(entryKeys.source, source), inArray(entryKeys.entryId, chunk)))),
		);
	});

	const referenced = new Set(rows.filter(({ key }) => key.startsWith("ext:")).map(({ id }) => id));

	return new Map(
		rows
			.filter(({ key }) => key.startsWith("fp:"))
			.map(({ key, id, createdAt }) => [key, { id, createdAt, referenced: referenced.has(id) }]),
	);
}

/**
 * Step 3's write (AD-17): the survivor takes the line's date, amount, label
 * and notes, except the fields a user locked (`changeOf`), and its status;
 * its details merge with the line's, `pending` gone once booked, as Sure's
 * `clear_pending_flags_from_extra`; the line's keys join the ones it has.
 * With `keepDate`, for a line paired by amount, the survivor keeps its own
 * date, as Sure's `effective_date` keeps
 * the pending date of the entry its amount claimed; a line found by its
 * reference takes the booked date, as Sure's same-`external_id` path assigns
 * `date`. The old keys stay, so the bank sending the old pending line again
 * finds a booked entry and changes nothing. It takes the line's merchant only
 * when it has none and `merchant` is not locked: rules do not run again here,
 * where Sure's re-run after each sync would put a rule's merchant back. The
 * id, the category, the tags, the transfer and the exclusion stay as they
 * are, except a stale exclusion the booking ends. Returns the earlier of the
 * old and new dates, where balances move.
 */
export async function absorb(
	tx: Transaction,
	survivorId: string,
	line: {
		line: NormalizedTransaction;
		keys: WrittenKeys;
		merchantId: string | null;
		keepDate: boolean;
	},
	keyTarget: KeyTarget,
	origin: Origin,
	now: number,
): Promise<IsoDate> {
	const current = await transactionRow(tx, survivorId);
	const stored = await tx
		.select({ extra: transactions.extra })
		.from(transactions)
		.where(eq(transactions.entryId, survivorId))
		.get();
	const merchantId = current.merchantId === null ? line.merchantId : null;
	const change = changeOf(
		current,
		{
			date: line.keepDate ? current.date : line.line.date,
			amount: line.line.amount,
			label: line.line.label,
			notes: line.line.notes,
			...(merchantId === null ? {} : { merchantId }),
		},
		origin,
	);
	const { next } = change;

	await tx
		.update(entries)
		.set({ date: next.date, amount: next.amount, updatedAt: now })
		.where(eq(entries.id, survivorId));
	await tx
		.update(transactions)
		.set({
			...detailOf(change, origin, now),
			pending: line.line.pending,
			extra: mergeExtra(stored?.extra, line.line.extra, line.line.pending),
			// The stale cleanup excluded it, and the bank books it after all under
			// its reference: counted again, as Sure's import adapter re-activates it.
			...(current.staleExcluded && !line.line.pending
				? { excluded: false, staleExcluded: false }
				: {}),
		})
		.where(eq(transactions.entryId, survivorId));
	await attachKeys(tx, current.accountId, keyTarget, [{ entryId: survivorId, keys: line.keys }], {
		keepExisting: true,
	});

	return minDate(current.date, next.date);
}

/** Days a pending entry may wait for its booking before the cleanup excludes it, as Sure's `days: 8`. */
const STALE_PENDING_DAYS = 8;

/** The user locked `excluded` (AD-10): no cleanup writes it. */
const excludedLocked = (lockedFields: Record<string, unknown>) =>
	Object.hasOwn(lockedFields, "excluded");

/**
 * The cleanup Sure's Enable Banking processor runs once an account's lines
 * are in (we-promise/sure#4215), in its own transaction so a failure leaves
 * the sync whole. First Sure's `reconcile_pending_duplicates` over the
 * account's live pending entries of the connection: a single booked entry of
 * the connection with the same amount and currency, dated 0 to 8 days after,
 * excludes the pending entry, only when no other live pending entry could be
 * that booked entry's (`sole_pending_for?`), or one booking would hide two
 * withdrawals; two booked entries do nothing; none looks for Sure's fuzzy
 * suggestion, the single booked entry dated 0 to 3 days after, up to 25 %
 * above the pending amount signs aside, with the same first three label
 * words, stored as `medium` when the entry holds no suggestion and never
 * dismissed one. Then Sure's `auto_exclude_stale_pending(mark: true)`: every
 * live pending entry of the account dated before `today` less 8 days is
 * excluded and marked `stale_excluded`, so its booking under the same
 * reference counts it again (`absorb`). An entry whose `excluded` the user
 * locked is left alone (AD-10), where Sure would exclude it again at every
 * sync. Excluding moves no balance: a pending entry is in none (AD-9).
 */
export async function cleanUpPending(
	deps: ServiceDeps,
	accountId: string,
	connectionId: string,
	today: IsoDate,
): Promise<{ reconciled: number; suggested: number; stale: number }> {
	return deps.db.transaction(
		async (tx) => {
			const now = Date.now();
			const counts = { reconciled: 0, suggested: 0, stale: 0 };
			const ofConnection = and(eq(entries.accountId, accountId), keyedBy(tx, connectionId));
			const live = await tx
				.select({
					id: entries.id,
					date: entries.date,
					amount: entries.amount,
					currency: entries.currency,
					label: transactions.label,
					lockedFields: transactions.lockedFields,
					postedMatchId: transactions.postedMatchId,
					dismissed: transactions.postedMatchDismissed,
				})
				.from(entries)
				.innerJoin(transactions, eq(transactions.entryId, entries.id))
				.where(and(ofConnection, eq(transactions.pending, true), eq(transactions.excluded, false)))
				.orderBy(asc(entries.date), asc(entries.id));

			// In turn, as Sure's `find_each`: an entry excluded here is no longer
			// live when the next one asks whether its booking is its own.
			await oneByOne(live, async (pending) => {
				// Sure's `not_pending_sql` entries of the connection dated 0 to `days` after the pending one.
				const booked = (days: number, sameAmount: boolean) =>
					tx
						.select({
							id: entries.id,
							date: entries.date,
							amount: entries.amount,
							label: transactions.label,
						})
						.from(entries)
						.innerJoin(transactions, eq(transactions.entryId, entries.id))
						.where(
							and(
								ofConnection,
								ne(entries.id, pending.id),
								eq(entries.currency, pending.currency),
								eq(transactions.pending, false),
								between(entries.date, pending.date, addDays(pending.date, days)),
								sameAmount ? eq(entries.amount, pending.amount) : undefined,
							),
						);
				const exact = await booked(PENDING_WINDOW_DAYS, true).limit(2);
				const [only] = exact;

				if (exact.length > 1) {
					return;
				}

				if (only !== undefined) {
					const claimants = await tx
						.select({ id: entries.id })
						.from(entries)
						.innerJoin(transactions, eq(transactions.entryId, entries.id))
						.where(
							and(
								ofConnection,
								eq(entries.currency, pending.currency),
								eq(entries.amount, only.amount),
								eq(transactions.pending, true),
								eq(transactions.excluded, false),
								between(entries.date, addDays(only.date, -PENDING_WINDOW_DAYS), only.date),
							),
						)
						.limit(2);

					// Neither a suggestion then: it would point every pending entry at one booking.
					if (claimants.length === 1 && !excludedLocked(pending.lockedFields)) {
						await tx
							.update(transactions)
							.set({ excluded: true, staleExcluded: false })
							.where(eq(transactions.entryId, pending.id));
						await tx.update(entries).set({ updatedAt: now }).where(eq(entries.id, pending.id));
						counts.reconciled += 1;
					}

					return;
				}

				if (pending.postedMatchId !== null || pending.dismissed) {
					return;
				}

				const fuzzy = reconcileFuzzily(
					{ amount: toMinorUnits(pending.amount), label: pending.label },
					(await booked(SUGGESTION_WINDOW_DAYS, false)).map((row) => ({
						id: row.id,
						amount: toMinorUnits(row.amount),
						label: row.label,
					})),
				);

				if (fuzzy !== undefined) {
					await tx
						.update(transactions)
						.set({ postedMatchId: fuzzy.id, postedMatchConfidence: "medium" })
						.where(eq(transactions.entryId, pending.id));
					counts.suggested += 1;
				}
			});

			const stale = (
				await tx
					.select({ id: entries.id, lockedFields: transactions.lockedFields })
					.from(entries)
					.innerJoin(transactions, eq(transactions.entryId, entries.id))
					.where(
						and(
							eq(entries.accountId, accountId),
							eq(transactions.pending, true),
							eq(transactions.excluded, false),
							lt(entries.date, addDays(today, -STALE_PENDING_DAYS)),
						),
					)
			)
				.filter(({ lockedFields }) => !excludedLocked(lockedFields))
				.map(({ id }) => id);

			await inSequence(stale, KEYS_PER_LOOKUP, async (chunk) => {
				await tx
					.update(transactions)
					.set({ excluded: true, staleExcluded: true })
					.where(inArray(transactions.entryId, chunk));
				await tx.update(entries).set({ updatedAt: now }).where(inArray(entries.id, chunk));
			});
			counts.stale = stale.length;

			return counts;
		},
		{ behavior: "immediate" },
	);
}
