import type { IsoDate } from "../dates.ts";

import type { AccountType } from "@archant/data/account-types";
import type { MinorUnits } from "@archant/data/money";

/**
 * How an account reads its bank balance, Sure's `prefer_available_balance?`
 * and `credit_card_debt`: `card_available_credit` for a card whose balance is
 * its remaining credit, `card_debt` for any other card, `standard` otherwise.
 * The toggle counts only on a card: it stays set when the bank account is
 * linked to another type.
 */
export type BalanceReading = "standard" | "card_debt" | "card_available_credit";

/** A booked line the bank just listed, by its `entry_reference`. */
export type Booking = { reference: string; date: IsoDate };

/**
 * What chooses among an account's bank balances. `depository` and
 * `creditLimit` settle a type the bank lists twice at different amounts,
 * Sure's `resolve_same_type_balances`, with `bookings`, the booked lines
 * read just before, which date each balance's `last_committed_transaction`.
 */
export type BalanceContext = {
	reading: BalanceReading;
	depository: boolean;
	creditLimit: MinorUnits | null;
	bookings: readonly Booking[];
};

export const STANDARD_BALANCE: BalanceContext = {
	reading: "standard",
	depository: false,
	creditLimit: null,
	bookings: [],
};

export function balanceContext(
	type: AccountType,
	bankAccount: { treatBalanceAsAvailableCredit: boolean; creditLimit: MinorUnits | null },
	bookings: readonly Booking[],
): BalanceContext {
	let reading: BalanceReading = "standard";

	if (type === "credit_card") {
		reading = bankAccount.treatBalanceAsAvailableCredit ? "card_available_credit" : "card_debt";
	}

	return {
		reading,
		depository: type === "depository",
		creditLimit: bankAccount.creditLimit,
		bookings,
	};
}
