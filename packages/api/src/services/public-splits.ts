import type { ServiceDeps } from "./deps.ts";
import type { Split, SplitLine } from "./ledger/splits.ts";
import type { PublicTransaction } from "./public-transactions.ts";

import { editSplit, splitOf, splitTransaction, unsplitTransaction } from "./ledger/splits.ts";
import { getPublicTransaction, getPublicTransactions } from "./public-transactions.ts";

export type PublicSplitLine = SplitLine;

/** A split as `/api/v1` answers it, its lines in the order they were sent. */
export type PublicSplit = { parent: PublicTransaction; children: PublicTransaction[] };

async function answerOf(deps: ServiceDeps, { parentId, childIds }: Split): Promise<PublicSplit> {
	return {
		parent: await getPublicTransaction(deps, parentId),
		children: await getPublicTransactions(deps, childIds),
	};
}

/** The transaction `id` names, or the one it is a line of, as Sure's `resolve_to_parent`. */
export async function getSplitTarget(deps: ServiceDeps, id: string): Promise<PublicTransaction> {
	const found = await getPublicTransaction(deps, id);

	return found.parentEntryId === null ? found : getPublicTransaction(deps, found.parentEntryId);
}

/** Sure's `not_splittable_reason`, `null` for a transaction a split may take. */
export function notSplittableReason(target: PublicTransaction): string | null {
	if (target.side !== null) {
		return "Transaction is part of a transfer";
	}

	if (target.splitParent) {
		return "Transaction is already split";
	}

	if (target.pending) {
		return "Transaction is pending";
	}

	if (target.excluded) {
		return "Transaction is excluded";
	}

	return target.possibleDuplicate ? "Transaction is a possible duplicate" : null;
}

/** The split of the target `id`; `NOT_FOUND` for an unsplit transaction. */
export async function getPublicSplit(deps: ServiceDeps, id: string): Promise<PublicSplit> {
	return answerOf(deps, await splitOf(deps, id));
}

export async function createPublicSplit(
	deps: ServiceDeps,
	id: string,
	lines: readonly SplitLine[],
): Promise<PublicSplit> {
	return answerOf(deps, await splitTransaction(deps, id, lines, { origin: "user" }));
}

export async function replacePublicSplit(
	deps: ServiceDeps,
	id: string,
	lines: readonly SplitLine[],
): Promise<PublicSplit> {
	return answerOf(deps, await editSplit(deps, id, lines, { origin: "user" }));
}

export async function removePublicSplit(deps: ServiceDeps, id: string): Promise<void> {
	await unsplitTransaction(deps, id, { origin: "user" });
}
