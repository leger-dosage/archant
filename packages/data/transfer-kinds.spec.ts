import { describe, expect, it } from "vitest";

import { toMinorUnits } from "./money.ts";
import { categorySetOnOutflow, countedTransfer } from "./transfer-kinds.ts";

describe("categorySetOnOutflow", () => {
	it("holds for the inflow of a spent kind alone", () => {
		expect(categorySetOnOutflow(toMinorUnits(50000), null)).toBe(false);
		expect(categorySetOnOutflow(toMinorUnits(50000), { kind: "loan_payment" })).toBe(true);
		expect(categorySetOnOutflow(toMinorUnits(50000), { kind: "investment_contribution" })).toBe(
			true,
		);
		expect(categorySetOnOutflow(toMinorUnits(-50000), { kind: "loan_payment" })).toBe(false);
		expect(categorySetOnOutflow(toMinorUnits(50000), { kind: "internal_move" })).toBe(false);
	});
});

describe("countedTransfer", () => {
	it("counts a confirmed transfer and no proposal", () => {
		const transfer = { kind: "internal_move" as const, status: "confirmed" as const };

		expect(countedTransfer(transfer)).toBe(transfer);
		expect(countedTransfer({ ...transfer, status: "pending" })).toBeNull();
		expect(countedTransfer(null)).toBeNull();
	});
});
