import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { toMinorUnits } from "@archant/data/money";
import { accounts } from "@archant/data/schema/accounts";
import { users } from "@archant/data/schema/auth";
import { categories } from "@archant/data/schema/categories";
import { accountShares } from "@archant/data/schema/sharing";
import { transfers } from "@archant/data/schema/transfers";

import {
	add,
	addStandard,
	asUser,
	categoryOf,
	categoryOriginOf,
	contributionOf,
	confirm,
	bankDeps,
	deps,
	firstPage,
	history,
	importStatement,
	line,
	lockedFields,
	confirmedPair,
	matchedPair,
	newCategory,
	newTag,
	openChecking,
	openHousehold,
	openLoan,
	openPea,
	preview,
	rejectedRows,
	revert,
	splitInTwo,
	statementOf,
	tagsOf,
	temp,
	transferAmount,
	transferRows,
	unpair,
	useLedgerDatabase,
} from "../../testing/ledger.ts";
import { updateAccount } from "../accounts.ts";
import { createCategory, deleteCategory } from "../categories.ts";
import { deleteAccount } from "./accounts.ts";
import {
	bulkDeleteTransactions,
	bulkUpdateTransactions,
	deleteTransaction,
	updateTransaction,
} from "./edits.ts";
import { findTransaction, listTransactions } from "./queries.ts";
import { oneByOne } from "./shared.ts";
import {
	confirmTransfer,
	matchTransfer,
	rejectTransfer,
	transferCandidates,
	unmatchTransfer,
} from "./transfers.ts";

useLedgerDatabase();

describe("transferCandidates", () => {
	it("offers only the opposite amount in another account within 30 days", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const source = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		const dayThirty = await add(livret.id, {
			date: "2026-10-10",
			amount: toMinorUnits(amount),
		});
		await add(livret.id, { date: "2026-10-11", amount: toMinorUnits(amount) });
		await add(joint.id, { date: "2026-09-11", amount: toMinorUnits(amount) });
		await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount - 1) });

		await expect(transferRows(source)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), source)).resolves.toEqual([
			{
				id: dayThirty,
				date: "2026-10-10",
				label: "Boulangerie",
				amount,
				currency: "EUR",
				accountId: livret.id,
				accountName: "Livret A",
				categoryId: null,
			},
		]);
	});

	it("gives each candidate its own category", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const housing = await newCategory("Logement");
		const source = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		const candidate = await add(joint.id, { date: "2026-09-20", amount: toMinorUnits(-amount) });
		await updateTransaction(deps(), candidate, { categoryId: housing }, { origin: "user" });

		await expect(transferCandidates(deps(), source)).resolves.toMatchObject([
			{ id: candidate, categoryId: housing },
		]);
	});

	it("lists the closest date first, before or after, as Sure's picker", async () => {
		const { checking: joint, livret, card } = await openHousehold();
		const amount = transferAmount();
		const source = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		const far = await add(livret.id, { date: "2026-09-30", amount: toMinorUnits(-amount) });
		const near = await add(card.id, { date: "2026-09-09", amount: toMinorUnits(-amount) });
		await unpair(source);

		const candidates = await transferCandidates(deps(), source);

		expect(candidates.map((candidate) => candidate.id)).toEqual([near, far]);
	});

	it("leaves out another currency, zero amounts and a matched counterpart", async () => {
		const { checking: joint, livret } = await openHousehold();
		const dollars = await openChecking({ name: "Dollars", currency: "USD" });
		const amount = transferAmount();
		const source = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await add(dollars.id, { date: "2026-09-10", amount: toMinorUnits(amount), currency: "USD" });
		const zero = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(0) });
		await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(0) });

		await expect(transferCandidates(deps(), source)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), zero)).resolves.toEqual([]);

		// The matcher pairs these two at once.
		const taken = await add(livret.id, { date: "2026-09-25", amount: toMinorUnits(amount) });
		const other = await add(joint.id, { date: "2026-09-25", amount: toMinorUnits(-amount) });
		await expect(transferRows(taken)).resolves.toMatchObject([{ outflowTransactionId: other }]);

		await expect(transferCandidates(deps(), source)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), other)).resolves.toEqual([]);
	});

	it("answers NOT_FOUND for an unknown transaction", async () => {
		await expect(transferCandidates(deps(), "nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

const refusedMatch = async (source: string, counterpart: string) =>
	expect(matchTransfer(deps(), source, counterpart, { origin: "user" })).rejects.toMatchObject({
		code: "VALIDATION_ERROR",
		fields: [{ path: "counterpartId", code: "not_a_candidate" }],
	});

describe("matchTransfer", () => {
	it("links a move to savings as an internal move, moving no balance and touching nothing else", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const groceries = await newCategory("Courses");
		const holidays = await newTag("Vacances");
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		const inflow = await addStandard(livret.id, {
			date: "2026-09-13",
			amount: toMinorUnits(amount),
		});
		await updateTransaction(
			deps(),
			outflow,
			{ categoryId: groceries, tagIds: [holidays] },
			{ origin: "user" },
		);
		const before = {
			joint: await history(joint.id),
			livret: await history(livret.id),
			locks: await lockedFields(outflow),
		};

		// Started from the inflow: the negative side is still the outflow.
		const transfer = await matchTransfer(deps(), inflow, outflow, { origin: "user" });

		expect(transfer).toMatchObject({
			outflowTransactionId: outflow,
			inflowTransactionId: inflow,
			kind: "internal_move",
			status: "confirmed",
		});
		await expect(transferRows(outflow)).resolves.toEqual([transfer]);
		await expect(history(joint.id)).resolves.toEqual(before.joint);
		await expect(history(livret.id)).resolves.toEqual(before.livret);
		await expect(lockedFields(outflow)).resolves.toEqual(before.locks);
		await expect(categoryOf(outflow)).resolves.toBe(groceries);
		await expect(tagsOf(outflow)).resolves.toEqual([holidays]);
		await expect(findTransaction(deps(), outflow)).resolves.toMatchObject({
			transfer: {
				id: transfer.id,
				kind: "internal_move",
				status: "confirmed",
				counterpartAccountId: livret.id,
				counterpartAccountName: "Livret A",
			},
		});
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({
			transfer: {
				id: transfer.id,
				counterpartAccountId: joint.id,
				counterpartAccountName: "Compte courant",
			},
		});
		const page = await listTransactions(deps(), { accountIds: [joint.id, livret.id] }, firstPage);
		expect(page.items.map((item) => item.transfer?.counterpartAccountName)).toEqual([
			"Compte courant",
			"Livret A",
		]);
	});

	it("makes a payment into a credit card a card payment", async () => {
		const { checking: joint, card } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { amount: toMinorUnits(-amount) });
		const inflow = await addStandard(card.id, { amount: toMinorUnits(amount) });

		await expect(matchTransfer(deps(), outflow, inflow, { origin: "user" })).resolves.toMatchObject(
			{ outflowTransactionId: outflow, inflowTransactionId: inflow, kind: "credit_card_payment" },
		);
	});

	it("pairs by hand two lines 30 days apart, confirmed, and no further", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		const late = await add(livret.id, { date: "2026-10-11", amount: toMinorUnits(amount) });
		const inflow = await add(livret.id, { date: "2026-09-30", amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await refusedMatch(outflow, late);
		await expect(matchTransfer(deps(), outflow, inflow, asUser)).resolves.toMatchObject({
			outflowTransactionId: outflow,
			inflowTransactionId: inflow,
			status: "confirmed",
		});
	});

	it("refuses a counterpart already matched, writing nothing", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const first = await add(joint.id, { amount: toMinorUnits(-amount) });
		const second = await add(joint.id, { amount: toMinorUnits(-amount) });
		const inflow = await add(livret.id, { amount: toMinorUnits(amount) });
		// The matcher proposed one of the two; the owner pairs the other by hand.
		await unpair(inflow);
		await matchTransfer(deps(), first, inflow, { origin: "user" });

		await expect(matchTransfer(deps(), second, inflow, { origin: "user" })).rejects.toMatchObject({
			code: "VALIDATION_ERROR",
			fields: [{ path: "counterpartId", code: "not_a_candidate" }],
		});
		await expect(transferRows(second)).resolves.toEqual([]);
		await expect(transferRows(inflow)).resolves.toHaveLength(1);
	});

	it("refuses another currency, two zeros, the same account and an unknown counterpart", async () => {
		const { checking: joint, livret } = await openHousehold();
		const dollars = await openChecking({ name: "Dollars", currency: "USD" });
		const amount = transferAmount();
		const euros = await add(joint.id, { amount: toMinorUnits(-amount) });
		const usd = await add(dollars.id, { amount: toMinorUnits(amount), currency: "USD" });
		const zero = await add(joint.id, { amount: toMinorUnits(0) });
		const otherZero = await add(livret.id, { amount: toMinorUnits(0) });
		const sameAccount = await add(joint.id, { amount: toMinorUnits(amount) });

		await refusedMatch(euros, usd);
		await refusedMatch(zero, otherZero);
		await refusedMatch(euros, sameAccount);
		await refusedMatch(euros, "nope");
		await expect(
			temp.db.select().from(transfers).where(eq(transfers.outflowTransactionId, euros)),
		).resolves.toEqual([]);
	});

	it("answers NOT_FOUND for an unknown transaction", async () => {
		const { checking: joint } = await openHousehold();
		const id = await add(joint.id, { amount: toMinorUnits(-transferAmount()) });

		await expect(matchTransfer(deps(), "nope", id, { origin: "user" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("confirmTransfer", () => {
	it("confirms what the matcher proposed, moving nothing else, and again changes nothing", async () => {
		const { outflow, inflow, transfer, checking: joint } = await matchedPair();
		const before = await history(joint.id);
		expect(transfer.status).toBe("pending");

		await expect(confirmTransfer(deps(), transfer.id, asUser)).resolves.toEqual({
			outflowTransactionId: outflow,
			inflowTransactionId: inflow,
		});
		await expect(confirmTransfer(deps(), transfer.id, asUser)).resolves.toEqual({
			outflowTransactionId: outflow,
			inflowTransactionId: inflow,
		});

		await expect(transferRows(outflow)).resolves.toEqual([{ ...transfer, status: "confirmed" }]);
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({
			transfer: { id: transfer.id, status: "confirmed" },
		});
		await expect(history(joint.id)).resolves.toEqual(before);
	});

	it("answers NOT_FOUND for an unknown transfer", async () => {
		await expect(confirmTransfer(deps(), "nope", asUser)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("unmatchTransfer", () => {
	it("returns both sides to standard transactions", async () => {
		const { outflow, inflow, transfer, checking: joint } = await matchedPair();
		const before = await history(joint.id);

		await unmatchTransfer(deps(), transfer.id, { origin: "user" });

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(findTransaction(deps(), outflow)).resolves.toMatchObject({ transfer: null });
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({ transfer: null });
		await expect(history(joint.id)).resolves.toEqual(before);
		await expect(transferCandidates(deps(), outflow)).resolves.toMatchObject([{ id: inflow }]);
	});

	it("answers NOT_FOUND for an unknown transfer", async () => {
		await expect(unmatchTransfer(deps(), "nope", { origin: "user" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("a transfer when a side goes", () => {
	it("goes with a deleted side, the other one standard again", async () => {
		const { outflow, inflow } = await matchedPair();

		await deleteTransaction(deps(), outflow, { origin: "user" });

		await expect(transferRows(inflow)).resolves.toEqual([]);
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({ transfer: null });
	});

	it("goes with a bulk delete", async () => {
		const { outflow, inflow } = await matchedPair();

		await bulkDeleteTransactions(deps(), { ids: [inflow] }, { origin: "user" });

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(findTransaction(deps(), outflow)).resolves.toMatchObject({ transfer: null });
	});

	it("goes with a bulk delete of both sides", async () => {
		const { outflow, inflow } = await matchedPair();

		await expect(
			bulkDeleteTransactions(deps(), { ids: [outflow, inflow] }, { origin: "user" }),
		).resolves.toEqual({ deleted: 2, skipped: 0 });
		await expect(transferRows(outflow)).resolves.toEqual([]);
	});

	it("goes with a reverted import", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const { importId, result } = await importStatement(
			joint.id,
			statementOf(line({ date: "2026-09-10", amount: toMinorUnits(-amount), label: "VIR LIVRET" })),
		);
		const [outflow = ""] = result.created;
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		await expect(transferRows(outflow)).resolves.toHaveLength(1);

		await revert(importId);

		await expect(transferRows(inflow)).resolves.toEqual([]);
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({ transfer: null });
	});

	it("goes with a deleted account, the other account's side staying", async () => {
		const { checking: joint, outflow, inflow } = await matchedPair();

		await deleteAccount(deps(), joint.id, { origin: "user" });

		await expect(findTransaction(deps(), outflow)).resolves.toBeNull();
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({ transfer: null });
	});

	it("goes when a side's amount changes, and stays when only its date or label does", async () => {
		const kept = await matchedPair();
		const dropped = await matchedPair();

		await updateTransaction(
			deps(),
			kept.outflow,
			{ date: "2026-09-12", label: "Épargne" },
			{ origin: "user" },
		);
		await updateTransaction(
			deps(),
			dropped.outflow,
			{ amount: toMinorUnits(-(dropped.amount - 50)) },
			{ origin: "user" },
		);

		// The sheet sends every field, the unchanged amount included.
		await updateTransaction(
			deps(),
			kept.inflow,
			{ amount: toMinorUnits(kept.amount), label: "Épargne reçue" },
			{ origin: "user" },
		);

		await expect(transferRows(kept.outflow)).resolves.toEqual([kept.transfer]);
		await expect(transferRows(dropped.outflow)).resolves.toEqual([]);
		await expect(findTransaction(deps(), dropped.inflow)).resolves.toMatchObject({
			transfer: null,
		});
	});
});

// Story 11.2: neither an excluded row nor a row of a deactivated account is a
// side, as Sure's `Family::AutoTransferMatchable`.

const exclude = (entryId: string) =>
	updateTransaction(deps(), entryId, { excluded: true }, { origin: "user" });

const deactivate = (accountId: string) => updateAccount(bankDeps(), accountId, { active: false });

describe("transfer matching and excluded or inactive sides", () => {
	it("never offers nor links an excluded candidate", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		await exclude(inflow);

		const outflow = await add(joint.id, { date: "2026-09-11", amount: toMinorUnits(-amount) });

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), outflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), inflow)).resolves.toEqual([]);
		await refusedMatch(outflow, inflow);
		await refusedMatch(inflow, outflow);
	});

	it("gives an excluded source no candidate", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await exclude(outflow);

		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });

		await expect(transferRows(inflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), outflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), inflow)).resolves.toEqual([]);
		await refusedMatch(outflow, inflow);
		await refusedMatch(inflow, outflow);
	});

	it("never offers nor links a row of a deactivated account, either side", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		await deactivate(livret.id);
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });

		const outflow = await add(joint.id, { date: "2026-09-12", amount: toMinorUnits(-amount) });

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), outflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), inflow)).resolves.toEqual([]);
		await refusedMatch(outflow, inflow);
		await refusedMatch(inflow, outflow);
	});

	it("links the real pair beside an excluded twin, which no longer breaks uniqueness", async () => {
		const { checking: joint, livret, card } = await openHousehold();
		const amount = transferAmount();
		const twin = await add(card.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		await exclude(twin);
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });

		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });

		const [transfer] = await transferRows(outflow);
		expect(transfer).toMatchObject({ outflowTransactionId: outflow, inflowTransactionId: inflow });

		// Unlinked, the outflow has one candidate left.
		await unmatchTransfer(deps(), transfer?.id ?? "", { origin: "user" });
		await expect(transferCandidates(deps(), outflow)).resolves.toMatchObject([{ id: inflow }]);
	});

	it("links the real pair beside a twin on a deactivated account", async () => {
		const { checking: joint, livret, card } = await openHousehold();
		const amount = transferAmount();
		await deactivate(card.id);
		const twin = await add(card.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });

		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });

		const [transfer] = await transferRows(outflow);
		expect(transfer).toMatchObject({ outflowTransactionId: outflow, inflowTransactionId: inflow });
		await expect(transferRows(twin)).resolves.toEqual([]);

		await unmatchTransfer(deps(), transfer?.id ?? "", { origin: "user" });
		await expect(transferCandidates(deps(), outflow)).resolves.toMatchObject([{ id: inflow }]);
	});

	it("keeps an existing transfer when a side is excluded or its account deactivated", async () => {
		const { outflow, inflow, livret, transfer } = await matchedPair();

		await exclude(outflow);
		await deactivate(livret.id);

		await expect(transferRows(outflow)).resolves.toEqual([transfer]);
		await expect(transferRows(inflow)).resolves.toEqual([transfer]);
	});
});

describe("automatic transfer matching", () => {
	it("links a unique pair on creation as an internal move, moving nothing else", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const groceries = await newCategory("Courses");
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await updateTransaction(deps(), outflow, { categoryId: groceries }, { origin: "user" });
		const before = { joint: await history(joint.id), locks: await lockedFields(outflow) };

		const inflow = await add(livret.id, { date: "2026-09-14", amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toMatchObject([
			{ outflowTransactionId: outflow, inflowTransactionId: inflow, kind: "internal_move" },
		]);
		await expect(history(joint.id)).resolves.toEqual(before.joint);
		await expect(lockedFields(outflow)).resolves.toEqual(before.locks);
		await expect(categoryOf(outflow)).resolves.toBe(groceries);
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({
			transfer: { counterpartAccountName: "Compte courant", status: "pending" },
		});
	});

	it("leaves a row five days away alone", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });

		const inflow = await add(livret.id, { date: "2026-09-15", amount: toMinorUnits(amount) });

		await expect(transferRows(inflow)).resolves.toEqual([]);
		await expect(transferRows(outflow)).resolves.toEqual([]);
	});

	it("links a payment into a card as a card payment", async () => {
		const { checking: joint, card } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { amount: toMinorUnits(-amount) });

		await add(card.id, { amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toMatchObject([
			{ outflowTransactionId: outflow, kind: "credit_card_payment" },
		]);
	});

	it("links an imported inflow once the import is confirmed, never in the preview", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		const statement = statementOf(
			line({ date: "2026-09-12", amount: toMinorUnits(amount), label: "VIR COMPTE" }),
		);

		const previewed = await preview(livret.id, statement);

		await expect(transferRows(outflow)).resolves.toEqual([]);

		const confirmed = await confirm(livret.id, previewed.importId, statement);

		expect(confirmed.groups).toEqual(previewed.result.groups);
		await expect(transferRows(outflow)).resolves.toMatchObject([
			{ inflowTransactionId: confirmed.created[0] },
		]);
	});

	it("proposes the closest of two candidates and leaves the other free", async () => {
		const { checking: joint, livret, card } = await openHousehold();
		const amount = transferAmount();
		const near = await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount) });
		const far = await add(card.id, { date: "2026-09-13", amount: toMinorUnits(amount) });

		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });

		await expect(transferRows(outflow)).resolves.toMatchObject([
			{ outflowTransactionId: outflow, inflowTransactionId: near, status: "pending" },
		]);
		await expect(transferRows(far)).resolves.toEqual([]);
	});

	it("gives a candidate two outflows share to the lower id when both are as close", async () => {
		const { checking: joint, livret } = await openHousehold();
		const other = await openChecking({ name: "Compte joint" });
		const amount = transferAmount();
		const first = await add(joint.id, { date: "2026-09-02", amount: toMinorUnits(-amount) });
		const second = await add(other.id, { date: "2026-09-04", amount: toMinorUnits(-amount) });
		const [lower, higher] = [first, second].toSorted();

		const inflow = await add(livret.id, { date: "2026-09-03", amount: toMinorUnits(amount) });

		await expect(transferRows(inflow)).resolves.toMatchObject([
			{ outflowTransactionId: lower, inflowTransactionId: inflow },
		]);
		await expect(transferRows(higher ?? "")).resolves.toEqual([]);
	});

	it("proposes a pair of old unmatched lines on the next ingest, whatever account it touches", async () => {
		const { checking: joint, livret, card } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		const inflow = await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount) });
		// Left free, as a line written before matching read every unmatched one.
		await unpair(outflow);
		await expect(transferRows(outflow)).resolves.toEqual([]);

		await add(card.id, { date: "2026-09-20", amount: toMinorUnits(-(amount + 5)) });

		await expect(transferRows(outflow)).resolves.toMatchObject([
			{ outflowTransactionId: outflow, inflowTransactionId: inflow, status: "pending" },
		]);
	});

	it("proposes one of two inflows of one file competing for an outflow", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { amount: toMinorUnits(-amount) });

		const { result } = await importStatement(
			livret.id,
			statementOf(
				line({ amount: toMinorUnits(amount), label: "A" }),
				line({ amount: toMinorUnits(amount), label: "B" }),
			),
		);
		const [lower] = result.created.toSorted();

		await expect(transferRows(outflow)).resolves.toMatchObject([
			{ outflowTransactionId: outflow, inflowTransactionId: lower },
		]);
	});

	it("never links two opposite rows of one file on one account", async () => {
		const { checking: joint } = await openHousehold();
		const amount = transferAmount();

		const { result } = await importStatement(
			joint.id,
			statementOf(
				line({ amount: toMinorUnits(-amount), label: "Sortie" }),
				line({ amount: toMinorUnits(amount), label: "Entrée" }),
			),
		);

		expect(result.created).toHaveLength(2);
		await expect(transferRows(result.created[0] ?? "")).resolves.toEqual([]);
	});

	it("never links on an edit or a bulk edit", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { amount: toMinorUnits(-amount) });
		const inflow = await add(livret.id, { amount: toMinorUnits(amount + 1) });

		await updateTransaction(deps(), inflow, { amount: toMinorUnits(amount) }, { origin: "user" });
		await bulkUpdateTransactions(
			deps(),
			{ ids: [outflow, inflow] },
			{ notes: "Revue" },
			{ origin: "user" },
		);

		await expect(transferRows(outflow)).resolves.toEqual([]);
	});

	it("keeps a pair whose sides a bulk edit moves to another date, as Sure", async () => {
		const { outflow, inflow, transfer } = await matchedPair();

		await bulkUpdateTransactions(
			deps(),
			{ ids: [outflow, inflow] },
			{ date: "2026-09-12" },
			{ origin: "user" },
		);

		await expect(transferRows(outflow)).resolves.toEqual([transfer]);
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({ date: "2026-09-12" });
	});
});

// One after the other: each is an `immediate` ledger write.
const flag = async (...ids: string[]) =>
	ids.reduce(async (previous, id) => {
		await previous;
		await updateTransaction(deps(), id, { oneTime: true }, asUser);
	}, Promise.resolve());

const oneTimeOf = async (...ids: string[]) =>
	Promise.all(ids.map(async (id) => (await findTransaction(deps(), id))?.oneTime));

/** A member of `role` owning `accountIds`, each private to them. */
async function ownedBy(role: "member" | "guest", ...accountIds: string[]) {
	const id = crypto.randomUUID();
	await temp.db.insert(users).values({ id, name: role, email: `${id}@example.test`, role });
	await oneByOne(accountIds, async (accountId) => {
		await temp.db.update(accounts).set({ ownerId: id }).where(eq(accounts.id, accountId));
		await temp.db.delete(accountShares).where(eq(accountShares.accountId, accountId));
	});

	return id;
}

describe("a common writer, as Sure's `2c700c0f9`", () => {
	it("proposes no pair between two members' private accounts, then one once a member can edit both", async () => {
		const { checking: joint, livret } = await openHousehold();
		await ownedBy("member", joint.id);
		const saver = await ownedBy("member", livret.id);
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toEqual([]);

		await temp.db
			.insert(accountShares)
			.values({ accountId: joint.id, userId: saver, permission: "full_control" });
		await add(livret.id, { date: "2026-09-30", amount: toMinorUnits(1) });

		await expect(transferRows(outflow)).resolves.toMatchObject([{ status: "pending" }]);
	});

	it("counts no guest as a writer, and a read-only share as none", async () => {
		const { checking: joint, livret } = await openHousehold();
		await ownedBy("member", joint.id);
		const guest = await ownedBy("guest", livret.id);
		const member = await ownedBy("member");
		await temp.db.insert(accountShares).values([
			{ accountId: joint.id, userId: guest, permission: "full_control" },
			{ accountId: livret.id, userId: member, permission: "read_only" },
			{ accountId: joint.id, userId: member, permission: "full_control" },
		]);
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toEqual([]);
	});

	it("proposes no pair between an account without an owner and a member's, where Sure lets one through", async () => {
		const { checking: joint, livret } = await openHousehold();
		await ownedBy("member", livret.id);
		await temp.db.update(accounts).set({ ownerId: null }).where(eq(accounts.id, joint.id));
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toEqual([]);
	});
});

describe("one-time sides", () => {
	it("leaves the flag of a side the matcher proposes, as Sure's since `d55eac220`", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await flag(outflow);

		const inflow = await add(livret.id, { date: "2026-09-11", amount: toMinorUnits(amount) });

		await expect(transferRows(outflow)).resolves.toMatchObject([{ status: "pending" }]);
		await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([true, false]);
	});

	it("clears the flag of both sides paired by hand", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		const inflow = await add(livret.id, { date: "2026-09-30", amount: toMinorUnits(amount) });
		await flag(outflow, inflow);

		await matchTransfer(deps(), outflow, inflow, asUser);

		await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([false, false]);
	});

	it("clears a flag the owner ticked on a pending side when confirming, as Sure's `Transfer#confirm!` sets both kinds", async () => {
		const { outflow, inflow, transfer } = await matchedPair();
		await flag(outflow);

		await confirmTransfer(deps(), transfer.id, asUser);

		await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([false, false]);
	});

	it.each([
		["unmatched", unmatchTransfer],
		["rejected", rejectTransfer],
	])(
		"clears the flag of both sides of a confirmed transfer %s, as Sure resets them to `standard`",
		async (_name, write) => {
			const { outflow, inflow, transfer } = await confirmedPair();
			await flag(outflow, inflow);
			await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([true, true]);

			await write(deps(), transfer.id, asUser);

			await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([false, false]);
		},
	);

	it.each([
		["unmatched", unmatchTransfer],
		["rejected", rejectTransfer],
	])(
		"keeps the flags of a proposal %s, as Sure's pending transfer never set a kind",
		async (_name, write) => {
			const { outflow, inflow, transfer } = await matchedPair();
			await flag(outflow, inflow);

			await write(deps(), transfer.id, asUser);

			await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([true, true]);
		},
	);

	it("keeps the flag an amount change sets on its own side, and clears the other side's", async () => {
		const { outflow, inflow, amount } = await confirmedPair();
		await flag(inflow);

		await updateTransaction(
			deps(),
			outflow,
			{ amount: toMinorUnits(-(amount - 50)), oneTime: true },
			{ origin: "user" },
		);

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([true, false]);
	});

	it("clears the flag of both sides when an amount change undoes the transfer", async () => {
		const { outflow, inflow, amount } = await confirmedPair();
		await flag(outflow, inflow);

		await updateTransaction(
			deps(),
			outflow,
			{ amount: toMinorUnits(-(amount - 50)) },
			{ origin: "user" },
		);

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(oneTimeOf(outflow, inflow)).resolves.toEqual([false, false]);
	});
});

describe("rejectTransfer", () => {
	it("undoes the transfer and records the pair", async () => {
		const { outflow, inflow, transfer, checking: joint } = await matchedPair();
		const before = await history(joint.id);

		await rejectTransfer(deps(), transfer.id, { origin: "user" });

		await expect(transferRows(outflow)).resolves.toEqual([]);
		await expect(rejectedRows(outflow)).resolves.toEqual([{ outflow, inflow }]);
		await expect(findTransaction(deps(), inflow)).resolves.toMatchObject({ transfer: null });
		await expect(history(joint.id)).resolves.toEqual(before);
	});

	it("never proposes the rejected pair again, still proposes others, and lets the owner pair it by hand", async () => {
		const { outflow, inflow, transfer, card, livret, amount } = await matchedPair();
		await rejectTransfer(deps(), transfer.id, { origin: "user" });

		// Any later ingest runs the matcher over every unmatched line.
		await add(livret.id, { date: "2026-09-20", amount: toMinorUnits(-(amount + 5)) });
		await expect(transferRows(outflow)).resolves.toEqual([]);

		// Were the rejected pair counted, the outflow could stay with the inflow.
		const repaid = await add(card.id, { date: "2026-09-10", amount: toMinorUnits(amount) });

		await expect(transferRows(repaid)).resolves.toMatchObject([
			{ outflowTransactionId: outflow, inflowTransactionId: repaid, status: "pending" },
		]);
		await expect(transferRows(inflow)).resolves.toEqual([]);

		// By hand, as Sure's picker, which includes rejected pairs.
		await unpair(outflow);
		await expect(transferCandidates(deps(), inflow)).resolves.toMatchObject([{ id: outflow }]);
		await expect(matchTransfer(deps(), inflow, outflow, asUser)).resolves.toMatchObject({
			outflowTransactionId: outflow,
			inflowTransactionId: inflow,
			status: "confirmed",
		});
	});

	it("answers NOT_FOUND for an unknown transfer", async () => {
		await expect(rejectTransfer(deps(), "nope", { origin: "user" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

async function rejectedPair() {
	const pair = await matchedPair();
	await rejectTransfer(deps(), pair.transfer.id, { origin: "user" });

	return pair;
}

describe("a rejected pair when a side goes", () => {
	it("goes with a deleted side", async () => {
		const { outflow, inflow } = await rejectedPair();

		await deleteTransaction(deps(), inflow, { origin: "user" });

		await expect(rejectedRows(outflow)).resolves.toEqual([]);
	});

	it("goes with a bulk delete", async () => {
		const { outflow, inflow } = await rejectedPair();

		await bulkDeleteTransactions(deps(), { ids: [outflow] }, { origin: "user" });

		await expect(rejectedRows(inflow)).resolves.toEqual([]);
		await expect(findTransaction(deps(), outflow)).resolves.toBeNull();
	});

	it("goes with a reverted import", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const { importId, result } = await importStatement(
			joint.id,
			statementOf(line({ date: "2026-09-10", amount: toMinorUnits(-amount), label: "VIR" })),
		);
		const [outflow = ""] = result.created;
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		const [transfer] = await transferRows(inflow);
		await rejectTransfer(deps(), transfer?.id ?? "", { origin: "user" });

		await revert(importId);

		await expect(findTransaction(deps(), outflow)).resolves.toBeNull();
		await expect(rejectedRows(inflow)).resolves.toEqual([]);
	});

	it("goes with a deleted account", async () => {
		const { checking: joint, outflow, inflow } = await rejectedPair();

		await deleteAccount(deps(), joint.id, { origin: "user" });

		await expect(findTransaction(deps(), outflow)).resolves.toBeNull();
		await expect(rejectedRows(inflow)).resolves.toEqual([]);
	});
});

describe("transfer matching and a split", () => {
	it("proposes a split line as a side once split, never its excluded parent, as Sure", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const inflow = await add(livret.id, { date: "2026-09-12", amount: toMinorUnits(amount) });
		await unpair(inflow);

		const { parent, food } = await splitInTwo(joint.id, { date: "2026-09-10" }, -amount);

		await expect(transferRows(inflow)).resolves.toMatchObject([
			{ outflowTransactionId: food, inflowTransactionId: inflow, status: "pending" },
		]);
		await expect(transferRows(parent)).resolves.toEqual([]);
	});

	it("lists a split line in the picker, never its parent, and pairs it by hand", async () => {
		const { checking: joint, livret } = await openHousehold();
		const amount = transferAmount();
		const { parent, food } = await splitInTwo(joint.id, { date: "2026-09-10" }, -amount);
		const inflow = await add(livret.id, { date: "2026-09-12", amount: toMinorUnits(amount) });
		await unpair(inflow);

		const candidates = await transferCandidates(deps(), inflow);

		expect(candidates.map((candidate) => candidate.id)).toEqual([food]);
		await expect(transferCandidates(deps(), parent)).resolves.toEqual([]);
		await expect(matchTransfer(deps(), inflow, parent, asUser)).rejects.toMatchObject({
			fields: [{ path: "counterpartId", code: "not_a_candidate" }],
		});
		await expect(matchTransfer(deps(), inflow, food, asUser)).resolves.toMatchObject({
			outflowTransactionId: food,
			inflowTransactionId: inflow,
			status: "confirmed",
		});
	});

	it("never proposes a split's parent, excluded, against the whole amount", async () => {
		const { checking: joint, livret } = await openHousehold();
		const { parent, amount } = await splitInTwo(joint.id, { date: "2026-09-10" });
		const inflow = await add(livret.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });

		await expect(transferRows(inflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), inflow)).resolves.toEqual([]);
		await expect(transferCandidates(deps(), parent)).resolves.toEqual([]);
	});
});

/** « Contributions aux investissements » as stored, or `undefined` when the household has none. */
async function contributionsCategory() {
	return temp.db
		.select({ id: categories.id, color: categories.color, icon: categories.icon })
		.from(categories)
		.where(eq(sql`lower(${categories.name})`, "contributions aux investissements"))
		.get();
}

/** Deletes « Contributions aux investissements », as its owner may: the file's tests share one database. */
async function deleteContributionsCategory() {
	const found = await contributionsCategory();

	if (found !== undefined) {
		await deleteCategory(deps(), found.id, undefined);
	}
}

describe("the investment contributions category", () => {
	it("goes on a proposed contribution's outflow once confirmed, created as Sure's, never on the proposal", async () => {
		await deleteContributionsCategory();
		const { checking: joint } = await openHousehold();
		const pea = await openPea();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });

		const inflow = await add(pea.id, { date: "2026-09-12", amount: toMinorUnits(amount) });

		const [proposal] = await transferRows(outflow);
		expect(proposal).toMatchObject({ kind: "investment_contribution", status: "pending" });
		await expect(contributionsCategory()).resolves.toBeUndefined();
		await expect(categoryOf(outflow)).resolves.toBeNull();

		await confirmTransfer(deps(), proposal?.id ?? "", asUser);

		const created = await contributionsCategory();
		expect(created).toMatchObject({ color: "#0d9488", icon: "trending-up" });
		await expect(categoryOf(outflow)).resolves.toBe(created?.id);
		await expect(categoryOriginOf(outflow)).resolves.toBe("user");
		await expect(categoryOf(inflow)).resolves.toBeNull();

		await rejectTransfer(deps(), proposal?.id ?? "", asUser);
		await expect(categoryOf(outflow)).resolves.toBe(created?.id);
	});

	it("leaves a rejected proposal's outflow without the category, as Sure's", async () => {
		const { checking: joint } = await openHousehold();
		const pea = await openPea();
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await add(pea.id, { date: "2026-09-12", amount: toMinorUnits(amount) });
		const [proposal] = await transferRows(outflow);

		await rejectTransfer(deps(), proposal?.id ?? "", asUser);

		await expect(categoryOf(outflow)).resolves.toBeNull();
	});

	it("goes on a contribution paired by hand, found again case aside and kept once the pair is refused", async () => {
		const { checking: joint } = await openHousehold();
		const pea = await openPea();
		await deleteContributionsCategory();
		const existing = await createCategory(deps(), {
			name: "contributions aux investissements",
			color: "#e99537",
			icon: "tag",
			parentId: null,
		});
		const amount = transferAmount();
		const outflow = await add(joint.id, { date: "2026-09-01", amount: toMinorUnits(-amount) });
		const inflow = await add(pea.id, { date: "2026-09-21", amount: toMinorUnits(amount) });

		const transfer = await matchTransfer(deps(), inflow, outflow, asUser);

		expect(transfer.kind).toBe("investment_contribution");
		await expect(categoryOf(outflow)).resolves.toBe(existing.id);
		await expect(categoryOriginOf(outflow)).resolves.toBe("user");
		await expect(categoryOf(inflow)).resolves.toBeNull();

		// Sure's `Transfer#destroy!` resets the kind alone.
		await rejectTransfer(deps(), transfer.id, asUser);
		await expect(categoryOf(outflow)).resolves.toBe(existing.id);
	});

	it("keeps an outflow's own category, proposed or paired by hand", async () => {
		const { checking: joint } = await openHousehold();
		const pea = await openPea();
		const savings = await newCategory("Épargne");
		const amount = transferAmount();
		const proposed = await add(joint.id, { date: "2026-09-10", amount: toMinorUnits(-amount) });
		await updateTransaction(deps(), proposed, { categoryId: savings }, asUser);
		await add(pea.id, { date: "2026-09-10", amount: toMinorUnits(amount) });
		const other = transferAmount();
		const byHand = await add(joint.id, { date: "2026-09-01", amount: toMinorUnits(-other) });
		await updateTransaction(deps(), byHand, { categoryId: savings }, asUser);
		const inflow = await add(pea.id, { date: "2026-09-21", amount: toMinorUnits(other) });

		await matchTransfer(deps(), byHand, inflow, asUser);

		await expect(transferRows(proposed)).resolves.toMatchObject([
			{ kind: "investment_contribution" },
		]);
		await expect(categoryOf(proposed)).resolves.toBe(savings);
		await expect(categoryOf(byHand)).resolves.toBe(savings);
		await expect(categoryOriginOf(byHand)).resolves.toBe("user");
	});

	it("is created again after the owner deleted it", async () => {
		const { checking: joint } = await openHousehold();
		const pea = await openPea();
		const first = await contributionOf(joint.id, pea.id);
		const deleted = await categoryOf(first.outflow);

		await deleteContributionsCategory();
		await expect(categoryOf(first.outflow)).resolves.toBeNull();
		const second = await contributionOf(joint.id, pea.id);

		const created = await contributionsCategory();
		expect(created).toMatchObject({ color: "#0d9488", icon: "trending-up" });
		expect(created?.id).not.toBe(deleted);
		await expect(categoryOf(second.outflow)).resolves.toBe(created?.id);
	});

	it("goes on no other kind, an investment to investment move included", async () => {
		await deleteContributionsCategory();
		const { checking: joint, livret, card } = await openHousehold();
		const pea = await openPea();
		const otherPea = await openPea({ name: "PEA-PME" });
		const wallet = await openChecking({ name: "Portefeuille", type: "crypto", subtype: "wallet" });
		const loan = await openLoan();
		const pairs = [
			[joint.id, livret.id],
			[joint.id, card.id],
			[joint.id, loan.id],
			[pea.id, otherPea.id],
			[pea.id, wallet.id],
		] as const;

		const outflows: string[] = [];

		await oneByOne(pairs, async ([from, to]) => {
			const amount = transferAmount();
			const outflow = await add(from, { date: "2026-09-10", amount: toMinorUnits(-amount) });
			await add(to, { date: "2026-09-10", amount: toMinorUnits(amount) });
			await expect(transferRows(outflow)).resolves.toHaveLength(1);
			outflows.push(outflow);
		});

		await expect(Promise.all(outflows.map(categoryOf))).resolves.toEqual([
			null,
			null,
			null,
			null,
			null,
		]);
		await expect(contributionsCategory()).resolves.toBeUndefined();
	});
});
