import type { Money } from "@archant/data/money";
import { isCurrencyCode, minorUnitsOf } from "@archant/data/money";

import { CURRENCY_SYMBOLS } from "./currency-symbols.ts";

const NBSP = "\u00A0";

/** How many decimals an amount in this code carries: two outside ISO 4217. */
export function decimalsOf(currency: string): number {
	return isCurrencyCode(currency) ? minorUnitsOf(currency) : 2;
}

/**
 * Sure's `get_symbol`: the currency's symbol, prefixed with the code's first
 * two letters when it is a dollar other than the US one, so « CA$ ».
 */
function symbolOf(currency: string): string {
	const symbol = isCurrencyCode(currency) ? CURRENCY_SYMBOLS[currency] : undefined;

	if (symbol === undefined) {
		return currency;
	}

	return symbol === "$" && currency !== "USD" ? `${currency.slice(0, 2)}${symbol}` : symbol;
}

/**
 * Sure's `Money#format` in its `:fr` locale, « 1 234,56 € », built from the
 * minor units' digits: `Intl` groups French digits with U+202F, where Sure's
 * locale writes U+00A0.
 */
export function formatMoney(money: Money): string {
	const decimals = decimalsOf(money.currency);
	const digits = String(Math.abs(money.amount)).padStart(decimals + 1, "0");
	const whole = decimals === 0 ? digits : digits.slice(0, -decimals);
	const fraction = decimals === 0 ? "" : `,${digits.slice(-decimals)}`;
	const grouped = whole.replace(/\B(?=(?:\d{3})+$)/gu, NBSP);

	return `${money.amount < 0 ? "-" : ""}${grouped}${fraction}${NBSP}${symbolOf(money.currency)}`;
}
