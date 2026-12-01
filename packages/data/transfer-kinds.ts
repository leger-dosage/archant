import type { MinorUnits } from "./money.ts";

/**
 * What a transfer is, derived from the two accounts' types as in Sure. Kept out
 * of the schema module so the pure domain and the interface can read it
 * without reaching for the table.
 */
export const TRANSFER_KINDS = [
	"internal_move",
	"credit_card_payment",
	"loan_payment",
	"investment_contribution",
] as const;

export type TransferKind = (typeof TRANSFER_KINDS)[number];

/**
 * Kinds whose outflow still counts as an expense: a loan repayment or an
 * investment contribution leaves the household's spending money for good.
 * `countsInCashFlow` and its SQL twin are built from it.
 */
export const EXPENSE_TRANSFER_KINDS = [
	"loan_payment",
	"investment_contribution",
] as const satisfies readonly TransferKind[];

const expenseKinds: ReadonlySet<TransferKind> = new Set(EXPENSE_TRANSFER_KINDS);

/**
 * Whether a transfer of this kind takes a category on its outflow, as Sure's
 * `Transfer#categorizable?`: a loan payment or a contribution is spending, a
 * move between one's own accounts or a card payment is not.
 */
export function takesCategory(kind: TransferKind): boolean {
	return expenseKinds.has(kind);
}

/**
 * Whether a row is the inflow of a loan payment or an investment
 * contribution, whose category belongs to its outflow, as Sure's
 * `7e1d93613`: the interface shows the outflow's, disabled, and the API
 * refuses one, since a category picked here would look saved but count in
 * no budget. A proposal's included: Sure's `category_set_on_transfer_outflow?`
 * reads the transfer, never its status.
 */
export function categorySetOnOutflow(
	amount: MinorUnits,
	transfer: { kind: TransferKind } | null,
): boolean {
	return transfer !== null && amount > 0 && expenseKinds.has(transfer.kind);
}

/**
 * Sure's `Transfer#status`: the matcher proposes a transfer `pending`, the
 * owner confirms it or pairs two lines by hand, `confirmed`.
 */
export const TRANSFER_STATUSES = ["pending", "confirmed"] as const;

export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

/**
 * The transfer a row counts as, `null` for a proposal: Sure's
 * `Transaction#transfer?` since `d55eac220`, where only a confirmed transfer
 * gives its two lines transfer kinds. Until the owner confirms it, a pending
 * transfer leaves both lines the standard transactions they were, in every
 * total, filter and category; only the list reads it, to offer the proposal.
 */
export function countedTransfer<Transfer extends { status: TransferStatus }>(
	transfer: Transfer | null,
): Transfer | null {
	return transfer?.status === "confirmed" ? transfer : null;
}
