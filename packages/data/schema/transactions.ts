import type { ActivityLabel } from "../activity-labels.ts";

import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { ACTIVITY_LABELS } from "../activity-labels.ts";
import { accounts } from "./accounts.ts";
import { type CategoryOrigin, CATEGORY_ORIGINS, categories } from "./categories.ts";
import { inList } from "./check.ts";
import { entries } from "./entries.ts";
import { merchants } from "./merchants.ts";

/**
 * Fields a user edit can lock (AD-10). Grows with the columns later epics add,
 * so a rule or a provider knows by name what it must not overwrite.
 */
export const LOCKABLE_FIELDS = [
	"date",
	"amount",
	"label",
	"notes",
	"excluded",
	"category",
	"merchant",
	"tags",
	"investmentActivityLabel",
] as const;

export type LockableField = (typeof LOCKABLE_FIELDS)[number];

/**
 * Each locked field with the time, in epoch milliseconds, a user write last
 * locked it, as Sure's `locked_attributes`. `null` is a lock older than the
 * times (migration 0070), whose moment nobody knows.
 */
export type LockedFields = Partial<Record<LockableField, number | null>>;

/**
 * How sure a sync is that a pending entry repeats a booked line, as Sure's
 * `potential_posted_match` `confidence`: `medium` when the booked line is at most
 * 30 % above its amount, `low` from about 30 % above to double.
 */
export const POSTED_MATCH_CONFIDENCES = ["medium", "low"] as const;

export type PostedMatchConfidence = (typeof POSTED_MATCH_CONFIDENCES)[number];

/**
 * What Enable Banking sends beside a line, as Sure's
 * `EnableBankingEntry::Processor#extra`: each value the bank's text, only the
 * keys it sent, `pending` only while the line is not booked.
 */
export type EnableBankingDetails = {
	fx_rate?: string;
	fx_unit_currency?: string;
	fx_instructed_amount?: string;
	merchant_category_code?: string;
	pending?: true;
};

/** Sure's `transactions.extra`: the provider's details under its own key. */
export type TransactionExtra = { enable_banking?: EnableBankingDetails };

/**
 * The transaction-only columns of an entry whose `kind` is `transaction`, as
 * in Sure's delegated types (AD-8). The date and the amount stay on `entries`,
 * where the balance computation reads them for transactions and valuations alike.
 */
export const transactions = sqliteTable(
	"transactions",
	{
		// Restrict, not cascade: only the ledger deletes an entry, and it removes
		// this row first. A bypass fails instead of leaving the entry half gone.
		entryId: text("entry_id")
			.primaryKey()
			.references(() => entries.id, { onDelete: "restrict" }),
		label: text("label").notNull(),
		notes: text("notes"),
		// A cheque or QIF `N` number the bank printed; not lockable, no source edits it.
		reference: text("reference"),
		// Kept out of future reports (AD-9), never out of the account's balance:
		// the money did move.
		excluded: integer("excluded", { mode: "boolean" }).notNull().default(false),
		// Excluded by a sync's stale-pending cleanup, Sure's
		// `auto_excluded_stale_pending`: some banks keep the reference when they
		// book the line, and that booking counts it again. Any other write of
		// `excluded` clears it, so a user's or a rule's choice is never undone.
		staleExcluded: integer("stale_excluded", { mode: "boolean" }).notNull().default(false),
		// Sure's `one_time` kind: a rare purchase or windfall kept out of cash
		// flow and its medians (AD-9), still in the balance and the list's
		// totals. Only the owner sets it; a transfer written or undone clears
		// it, as Sure's `Transfer::Creator` and `Transfer#destroy!` reset the kind.
		oneTime: integer("one_time", { mode: "boolean" }).notNull().default(false),
		// Set when an import or a sync found two entries equally near this line
		// and created it rather than guess. Only ever set on insert; the user
		// clears it by merging the row into the entry it repeats, which deletes
		// it, or by dismissing the flag.
		possibleDuplicate: integer("possible_duplicate", { mode: "boolean" }).notNull().default(false),
		// A line the bank has not booked yet (FR51). It counts in no balance and
		// stays out of cash flow (AD-8, AD-9); its booked version absorbs it in
		// place, and no sync deletes it, as Sure's.
		pending: integer("pending", { mode: "boolean" }).notNull().default(false),
		// The booked line a sync suggests this pending entry repeats at another
		// amount, as Sure's `potential_posted_match`. Set null: a deleted booked
		// line takes its suggestion with it, where Sure keeps a dangling id. Only
		// ever set on an entry holding none and never dismissed, as Sure keeps
		// the first one found.
		postedMatchId: text("posted_match_id").references(() => entries.id, {
			onDelete: "set null",
		}),
		postedMatchConfidence: text("posted_match_confidence").$type<PostedMatchConfidence>(),
		// « Non, gardez les deux »: no suggestion shows again for this entry.
		postedMatchDismissed: integer("posted_match_dismissed", { mode: "boolean" })
			.notNull()
			.default(false),
		// Kept after a goal is deleted or reopened so a booked debit cannot be used twice.
		consumedGoalId: text("consumed_goal_id"),
		// Keys added only by `origin: "user"` ledger calls, read by every later
		// writer; the owner's unlock clears them all at once (AD-10).
		lockedFields: text("locked_fields", { mode: "json" })
			.$type<LockedFields>()
			.notNull()
			.default(sql`'{}'`),
		// Null is « Sans catégorie ». Restrict: deleting a category goes through the
		// service, which moves its transactions first, so a bypass fails instead of
		// silently uncategorising them.
		categoryId: text("category_id").references(() => categories.id, { onDelete: "restrict" }),
		// Who set `categoryId`; the lock itself lives in `lockedFields`, so a
		// merge can move a category without deciding who owns it.
		categoryOrigin: text("category_origin").$type<CategoryOrigin>(),
		// Null is « Sans marchand ». Restrict for the same reason as the category:
		// deleting a merchant goes through the service, which unlinks it first.
		// No origin column: only the category's origin is recorded (AD-10).
		merchantId: text("merchant_id").references(() => merchants.id, { onDelete: "restrict" }),
		// The account a rule's « Virement avec » expects the other side in; the
		// transfer matcher narrows this row's candidates to it. Set null, not
		// restrict: a deleted account leaves the row expecting nothing, and
		// deleting an account must not depend on rules elsewhere.
		expectedTransferAccountId: text("expected_transfer_account_id").references(() => accounts.id, {
			onDelete: "set null",
		}),
		// Sure's `investment_activity_label`, set from the sheet of an investment
		// or crypto account's line; an internal movement leaves cash flow (AD-9).
		investmentActivityLabel: text("investment_activity_label").$type<ActivityLabel>(),
		// Sure's `extra`: what the bank sent beside the line, which a rule's
		// « Détails bancaires » searches. Null for every line no bank sent.
		extra: text("extra", { mode: "json" }).$type<TransactionExtra>(),
	},
	(table) => [
		// Every category delete and merge, and the list's filter, look rows up by it.
		index("transactions_category").on(table.categoryId),
		// Every merchant delete and merge, and the list's filter, look rows up by it.
		index("transactions_merchant").on(table.merchantId),
		// Deleting an entry sets its suggestions null: without it, every
		// deleted entry would scan the table.
		index("transactions_posted_match").on(table.postedMatchId),
		check(
			"transactions_category_origin_check",
			sql`${table.categoryOrigin} in ${inList(CATEGORY_ORIGINS)}`,
		),
		check(
			"transactions_category_origin_set_check",
			sql`(${table.categoryId} is null) = (${table.categoryOrigin} is null)`,
		),
		check(
			"transactions_posted_match_confidence_check",
			sql`${table.postedMatchConfidence} in ${inList(POSTED_MATCH_CONFIDENCES)}`,
		),
		check(
			"transactions_investment_activity_label_check",
			sql`${table.investmentActivityLabel} in ${inList(ACTIVITY_LABELS)}`,
		),
	],
);
