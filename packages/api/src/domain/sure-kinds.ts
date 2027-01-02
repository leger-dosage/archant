import type { TransferKind } from "@archant/data/transfer-kinds";

/**
 * Sure's `Transaction#kind` of each side of a transfer: its outflow says what
 * the movement is, as `Transfer.kind_for_account` decides it, and its inflow
 * is always `funds_movement`, as `Family::DataImporter` writes it.
 */
export const SURE_OUTFLOW_KINDS = {
	internal_move: "funds_movement",
	credit_card_payment: "cc_payment",
	loan_payment: "loan_payment",
	investment_contribution: "investment_contribution",
} as const satisfies Record<TransferKind, string>;

/** Sure's `Transaction.kinds`. */
export const SURE_TRANSACTION_KINDS = [
	"standard",
	...Object.values(SURE_OUTFLOW_KINDS),
	"one_time",
] as const;
