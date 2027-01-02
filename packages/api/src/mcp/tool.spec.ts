import { describe, expect, it } from "vitest";

import { toMinorUnits } from "@archant/data/money";

import { decimalOf, percentage, percentDecimal } from "./tool.ts";

const money = (amount: number, currency: string) => ({ amount: toMinorUnits(amount), currency });

describe("percentage", () => {
	it("writes Rails' French number_to_percentage, rounded half up", () => {
		expect(percentage(12.345, 0)).toBe("12%");
		expect(percentage(12.345, 1)).toBe("12,3%");
		expect(percentage(12.345, 3)).toBe("12,345%");
		expect(percentage(1.005, 2)).toBe("1,01%");
		expect(percentage(0.125, 2)).toBe("0,13%");
		expect(percentage(-12.35, 1)).toBe("-12,4%");
		expect(percentage(1234.5, 0)).toBe("1235%");
		expect(percentage(0, 1)).toBe("0,0%");
	});

	it("writes a ratio over zero as Ruby's Float#to_s, which Rails keeps", () => {
		expect(percentage(Number.POSITIVE_INFINITY, 0)).toBe("Inf%");
		expect(percentage(Number.NEGATIVE_INFINITY, 1)).toBe("-Inf%");
		expect(percentage(Number.NaN, 1)).toBe("NaN%");
	});
});

describe("percentDecimal", () => {
	it("rounds the exact ratio half up and writes it as Rails writes a BigDecimal", () => {
		// 201 over 20 000 is 1,005 %, which a float rounds down to 1,00.
		expect(percentDecimal(201, 20_000, 2)).toBe("1.01");
		expect(percentDecimal(1, 8, 1)).toBe("12.5");
		expect(percentDecimal(-3, 100, 1)).toBe("-3.0");
		expect(percentDecimal(5, 5, 1)).toBe("100.0");
		expect(percentDecimal(-1, 3, 1)).toBe("-33.3");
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
