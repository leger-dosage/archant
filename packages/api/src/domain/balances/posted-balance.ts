import type { AccountType } from "@archant/data/account-types";
import { classificationOf } from "@archant/data/account-types";
import type { MinorUnits, Money } from "@archant/data/money";
import { toMinorUnits } from "@archant/data/money";

/**
 * The pending lines a bank balance already counts, Sure's
 * `AVAILABLE_BALANCE_TYPES` and `EXPECTED_BALANCE_TYPES`: `available`, an
 * interim available one, counts pending money out; `expected` counts pending
 * lines both ways; `null`, any other type, counts none.
 */
export type PendingCounted = "available" | "expected" | null;

/** A pending line the bank lists, signed as the ledger's lines: money in above zero. */
export type PendingAmount = Money;

/**
 * The bank's balance as the ledger anchors it, and `pendingTotal`, the size of
 * every pending line in its currency, Sure's `pending_total`: zero when the
 * balance counts no pending line, `null` when the lines it counts are not all
 * known.
 */
export type PostedBalance = { amount: MinorUnits; pendingTotal: MinorUnits | null };

/**
 * Sure's `pending_balance_adjustment`: balances are computed from posted
 * entries only (AD-17), so an asset's interim available or expected balance,
 * which already counts pending lines, gets them added back before it becomes
 * the anchor, or every earlier day is off by them (Revolut reports only its
 * interim available balance). An available balance leaves pending money in
 * out, so only pending money out is added back; an expected one counts both
 * ways. Booked balances and liabilities stay as the bank gives them. With
 * pending lines not asked for (`includePending` off), or a read cut short,
 * the lines are not all known: what was read is added back, and the total is
 * unknown.
 */
export function postedBalance(
	account: { type: AccountType },
	balance: { amount: MinorUnits; currency: string; pendingCounted: PendingCounted },
	pending: readonly PendingAmount[],
	complete: boolean,
): PostedBalance {
	if (balance.pendingCounted === null || classificationOf(account.type) !== "asset") {
		return { amount: balance.amount, pendingTotal: toMinorUnits(0) };
	}

	const lines = pending.filter((line) => line.currency === balance.currency);
	const counted = lines.filter((line) => balance.pendingCounted === "expected" || line.amount < 0);
	const amount = counted.reduce<number>((total, line) => total - line.amount, balance.amount);
	const size = lines.reduce<number>((total, line) => total + Math.abs(line.amount), 0);

	return {
		amount: toMinorUnits(amount),
		pendingTotal: complete ? toMinorUnits(size) : null,
	};
}
