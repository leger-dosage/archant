import { describe, expect, it } from "vitest";

import { toMinorUnits } from "@archant/data/money";

import { decimalOf, formatMoney, sureDecimalText } from "./sure-money.ts";

const money = (amount: number, currency: string) => ({ amount: toMinorUnits(amount), currency });

describe("formatMoney", () => {
	it("writes Sure's French Money#format, grouped with no-break spaces", () => {
		expect(formatMoney(money(0, "EUR"))).toBe("0,00 €");
		expect(formatMoney(money(123_456, "EUR"))).toBe("1 234,56 €");
		expect(formatMoney(money(-123_456, "EUR"))).toBe("-1 234,56 €");
		expect(formatMoney(money(123_456_789, "EUR"))).toBe("1 234 567,89 €");
		expect(formatMoney(money(5, "EUR"))).toBe("0,05 €");
	});

	it("takes the currency's decimals and Sure's symbol, a dollar other than the US one prefixed", () => {
		expect(formatMoney(money(1235, "JPY"))).toBe("1 235 ¥");
		expect(formatMoney(money(1050, "CAD"))).toBe("10,50 CA$");
		expect(formatMoney(money(1050, "USD"))).toBe("10,50 $");
		expect(formatMoney(money(1500, "USN"))).toBe("15,00 USN");
		expect(formatMoney(money(1500, "XYZ"))).toBe("15,00 XYZ");
	});
});

describe("decimalOf", () => {
	it("writes a BigDecimal as Rails' JSON does, one decimal kept", () => {
		expect(decimalOf(money(12_550, "EUR"))).toBe("125.5");
		expect(decimalOf(money(12_500, "EUR"))).toBe("125.0");
		expect(decimalOf(money(0, "EUR"))).toBe("0.0");
		expect(decimalOf(money(-1234, "EUR"))).toBe("-12.34");
		expect(decimalOf(money(1500, "TND"))).toBe("1.5");
		expect(decimalOf(money(1235, "JPY"))).toBe("1235.0");
	});
});

describe("sureDecimalText", () => {
	it("refuses a text far longer than any amount, whatever it holds", () => {
		expect(sureDecimalText(`0.${"0".repeat(61)}1`)).toBe(`0.${"0".repeat(61)}1`);
		expect(sureDecimalText(`0.${"0".repeat(62)}1`)).toBeNull();
	});
});
