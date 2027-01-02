import type { PageRequest, PageWithin } from "../domain/pages.ts";
import type { SnapshotInput } from "../schemas/snapshots.ts";
import type { ServiceDeps } from "./deps.ts";
import type { ValuationFilter, ValuationRecord } from "./ledger/snapshots.ts";

import { pageWithin } from "../domain/pages.ts";
import { AppError } from "../lib/errors.ts";
import { validationError } from "../lib/zod-error.ts";
import { valuationNotesSchema } from "../schemas/snapshots.ts";
import {
	annotateAnchor,
	countValuations,
	findValuation,
	listValuations,
} from "./ledger/snapshots.ts";
import { createSnapshot, updateSnapshot } from "./snapshots.ts";

/** A page of the valuations the caller can read, anchors and deactivated accounts' included. */
export async function listPublicValuations(
	deps: ServiceDeps,
	filter: Pick<ValuationFilter, "accountId" | "from" | "to">,
	request: PageRequest,
): Promise<{ items: ValuationRecord[]; page: PageWithin }> {
	const ledgerFilter = { ...filter, includeInactiveAccounts: true };
	const page = pageWithin(request, await countValuations(deps, ledgerFilter));
	const { items } = await listValuations(deps, ledgerFilter, {
		page: page.page,
		pageSize: page.perPage,
	});

	return { items, page };
}

export async function getPublicValuation(deps: ServiceDeps, id: string): Promise<ValuationRecord> {
	const found = await findValuation(deps, id);

	if (found === null) {
		throw new AppError("NOT_FOUND", "No valuation has this id.");
	}

	return found;
}

/** An amount and its date go together, as in Sure; absent notes stay. */
export type PublicValuationPatch = {
	reading?: { date: string; balance: string } | undefined;
	notes?: string | null | undefined;
};

const bankBalance = () =>
	new AppError("VALIDATION_ERROR", "The bank sets this balance.", [
		{ path: "id", code: "bank_balance" },
	]);

/**
 * Refuses the day the bank's own balance holds: the account follows the bank
 * that day, so a balance recorded there would change nothing.
 */
async function refuseBankDay(deps: ServiceDeps, accountId: string, date: string): Promise<void> {
	const { items } = await listValuations(
		deps,
		{ accountId, from: date, to: date, includeInactiveAccounts: true },
		{ page: 1, pageSize: 10 },
	);

	if (items.some(({ kind }) => kind === "current_anchor")) {
		throw bankBalance();
	}
}

/** Records a balance, replacing one on its date, on any day but the bank's. */
export async function createPublicValuation(
	deps: ServiceDeps,
	accountId: string,
	input: SnapshotInput,
): Promise<{ valuation: ValuationRecord; replaced: boolean }> {
	await refuseBankDay(deps, accountId, input.date);
	const { id, replacedExisting } = await createSnapshot(deps, accountId, input, {
		afterToday: true,
	});

	return { valuation: await getPublicValuation(deps, id), replaced: replacedExisting };
}

/**
 * Changes a valuation as the interface would: a snapshot takes any value but
 * the bank's day, the opening anchor a new amount at its date. The bank's own balance takes notes
 * alone, since the next sync writes its amount again.
 */
export async function updatePublicValuation(
	deps: ServiceDeps,
	{ id, accountId, kind, date }: ValuationRecord,
	{ reading, notes }: PublicValuationPatch,
): Promise<ValuationRecord> {
	const written = notes === undefined ? {} : { notes };

	if (kind === "reconciliation") {
		// One already there, an account unlinked since, keeps its day.
		if (reading !== undefined && reading.date !== date) {
			await refuseBankDay(deps, accountId, reading.date);
		}

		await updateSnapshot(deps, id, { ...reading, ...written }, { afterToday: true });
	} else if (reading === undefined) {
		const { data, error } = valuationNotesSchema.safeParse(written);

		if (error !== undefined) {
			throw validationError(error);
		}

		if (data.notes !== undefined) {
			await annotateAnchor(deps, id, data.notes);
		}
	} else if (kind === "current_anchor") {
		throw bankBalance();
	} else if (reading.date === date) {
		// On the opening date, a snapshot sets the anchor itself.
		await createSnapshot(deps, accountId, { ...reading, ...written });
	} else {
		throw new AppError("VALIDATION_ERROR", "The opening balance keeps its date.", [
			{ path: "date", code: "opening_date" },
		]);
	}

	return getPublicValuation(deps, id);
}
