import type { Money } from "@archant/data/money";
import { isCurrencyCode, minorUnitsOf, toDecimalString } from "@archant/data/money";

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

/**
 * An amount as Rails writes a `BigDecimal` to JSON, `BigDecimal#to_s` in its
 * `F` format: trailing zeros dropped, one decimal kept, so `"125.5"`,
 * `"125.0"`, `"0.0"`.
 */
export function decimalOf(money: Money): string {
	const exact = toDecimalString(money);

	if (!exact.includes(".")) {
		return `${exact}.0`;
	}

	const trimmed = exact.replace(/0+$/u, "");

	return trimmed.endsWith(".") ? `${trimmed}0` : trimmed;
}

/** A decimal text as Sure's `BigDecimal(value.to_s)` reads it: a sign, digits, a fraction. */
const DECIMAL_TEXT = /^([+-]?)(\d*)(?:\.(\d+))?$/u;

/** Far above any amount. Dropping the trailing zeros of a longer text takes seconds. */
const MAX_DECIMAL_LENGTH = 64;

/**
 * Sure's `amount`, a JSON number read through `String(number)` or a decimal
 * string, as a plain decimal text: `"-12.5"`, `"0.5"`, `"175000"`. Built
 * from the digits, never through a float. `null` for anything Sure would not
 * read as a number.
 */
export function sureDecimalText(value: string | number): string | null {
	const text = String(value).trim();
	const match = text.length > MAX_DECIMAL_LENGTH ? null : DECIMAL_TEXT.exec(text);
	const [, sign = "", integer = "", fraction = ""] = match ?? [];

	if (match === null || (integer === "" && fraction === "")) {
		return null;
	}

	const kept = fraction.replace(/0+$/u, "");
	const digits = `${integer.replace(/^0+(?=\d)/u, "") || "0"}${kept === "" ? "" : `.${kept}`}`;

	return sign === "-" && !/^[0.]+$/u.test(digits) ? `-${digits}` : digits;
}

/** Sure's names for an amount's direction; each sets its sign whatever the one given. */
export const SURE_NATURES = ["income", "expense", "inflow", "outflow"] as const;

export type SureNature = (typeof SURE_NATURES)[number];

/**
 * An amount in Sure's sign, positive for money out, as the ledger's decimal
 * text (AD-5): negated, or with `type`, its magnitude signed as `type` says.
 * `null` for anything Sure would not read as a number.
 */
export function ledgerAmount(value: string | number, type?: SureNature): string | null {
	const text = sureDecimalText(value);

	if (text === null) {
		return null;
	}

	const digits = text.replace(/^-/u, "");
	const moneyIn =
		type === "income" || type === "inflow"
			? true
			: type === "expense" || type === "outflow"
				? false
				: text.startsWith("-");

	return moneyIn || /^[0.]+$/u.test(digits) ? digits : `-${digits}`;
}
