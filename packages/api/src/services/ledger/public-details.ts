import type { ExternalRef } from "../../domain/keys.ts";
import type { ServiceDeps } from "../deps.ts";

import { and, eq, inArray, like, or } from "drizzle-orm";

import { BANK_CONNECTOR_IDS } from "@archant/data/schema/bank-connections";
import { entries } from "@archant/data/schema/entries";
import type { EntryKeySource } from "@archant/data/schema/entry-keys";
import { ASSISTANT_KEY_SOURCE, entryKeys } from "@archant/data/schema/entry-keys";
import { transfers } from "@archant/data/schema/transfers";
import type { TransferKind, TransferStatus } from "@archant/data/transfer-kinds";

import { externalRefKey, externalRefOf } from "../../domain/keys.ts";
import { isSplitParent } from "./shared.ts";

/** What `/api/v1` answers of a transaction that no list of the interface reads. */
export type PublicDetails = {
	createdAt: number;
	updatedAt: number;
	splitParent: boolean;
	external: ExternalRef | null;
	/**
	 * The transfer it is a side of, whoever may read the other: this side moved
	 * money between accounts, and a script must not count it as spending.
	 */
	side: { transferId: string; kind: TransferKind; status: TransferStatus } | null;
};

/** Sure writes a connector's id with an underscore. */
const bankSource = (connector: EntryKeySource) => connector.replaceAll("-", "_");

const bankRef = (source: EntryKeySource, key: string): ExternalRef => ({
	source: bankSource(source),
	id: key.slice("ext:".length),
});

/** Each entry's details in three queries, for one page: its ids stay under SQLite's bound on parameters. */
export async function publicDetailsOf(
	deps: Pick<ServiceDeps, "db">,
	ids: readonly string[],
): Promise<Map<string, PublicDetails>> {
	if (ids.length === 0) {
		return new Map();
	}

	const rows = await deps.db
		.select({
			id: entries.id,
			createdAt: entries.createdAt,
			updatedAt: entries.updatedAt,
			splitParent: isSplitParent(entries.id).mapWith(Boolean),
		})
		.from(entries)
		.where(inArray(entries.id, [...ids]));
	const keys = await deps.db
		.select({ entryId: entryKeys.entryId, source: entryKeys.source, key: entryKeys.key })
		.from(entryKeys)
		.where(
			and(
				inArray(entryKeys.entryId, [...ids]),
				inArray(entryKeys.source, [...BANK_CONNECTOR_IDS, ASSISTANT_KEY_SOURCE]),
				like(entryKeys.key, "ext:%"),
			),
		)
		.orderBy(entryKeys.key);
	const transferRows = await deps.db
		.select({
			transferId: transfers.id,
			kind: transfers.kind,
			status: transfers.status,
			outflow: transfers.outflowTransactionId,
			inflow: transfers.inflowTransactionId,
		})
		.from(transfers)
		.where(
			or(
				inArray(transfers.outflowTransactionId, [...ids]),
				inArray(transfers.inflowTransactionId, [...ids]),
			),
		);
	const sides = new Map(
		transferRows.flatMap(({ outflow, inflow, ...side }) => [
			[outflow, side] as const,
			[inflow, side] as const,
		]),
	);
	const external = new Map<string, ExternalRef | null>();

	// The caller's own pair over the bank's, on a line both know: it is the one a retry sends.
	for (const { entryId, source, key } of keys.toSorted(
		(a, b) => Number(a.source === ASSISTANT_KEY_SOURCE) - Number(b.source === ASSISTANT_KEY_SOURCE),
	)) {
		external.set(
			entryId,
			source === ASSISTANT_KEY_SOURCE ? externalRefOf(key) : bankRef(source, key),
		);
	}

	return new Map(
		rows.map(({ id, ...row }) => [
			id,
			{ ...row, external: external.get(id) ?? null, side: sides.get(id) ?? null },
		]),
	);
}

/**
 * The entry of `accountId` a caller's pair names, `null` for none: the pair a
 * script gave, or the bank's own, as this API answers it.
 */
export async function entryWithRef(
	deps: Pick<ServiceDeps, "db">,
	accountId: string,
	ref: ExternalRef,
): Promise<string | null> {
	const connector = BANK_CONNECTOR_IDS.find((name) => bankSource(name) === ref.source);
	const row = await deps.db
		.select({ id: entryKeys.entryId })
		.from(entryKeys)
		.where(
			and(
				eq(entryKeys.accountId, accountId),
				or(
					and(eq(entryKeys.source, ASSISTANT_KEY_SOURCE), eq(entryKeys.key, externalRefKey(ref))),
					connector === undefined
						? undefined
						: and(eq(entryKeys.source, connector), eq(entryKeys.key, `ext:${ref.id}`)),
				),
			),
		)
		.get();

	return row?.id ?? null;
}
