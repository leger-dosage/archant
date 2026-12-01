import { describe, expect, it } from "vitest";

import { toMinorUnits } from "@archant/data/money";

import { postedBalance } from "./posted-balance.ts";

const checking = { type: "depository" } as const;
const pending = [
	{ amount: toMinorUnits(-3601), currency: "EUR" },
	{ amount: toMinorUnits(1000), currency: "EUR" },
	{ amount: toMinorUnits(-500), currency: "USD" },
];
const balance = (pendingCounted: "available" | "expected" | null) => ({
	amount: toMinorUnits(8099),
	currency: "EUR",
	pendingCounted,
});

describe("postedBalance", () => {
	it("adds back only the pending money out to an available balance", () => {
		expect(postedBalance(checking, balance("available"), pending, true)).toEqual({
			amount: 11700,
			pendingTotal: 4601,
		});
	});

	it("takes the pending lines off both ways from an expected balance", () => {
		expect(postedBalance(checking, balance("expected"), pending, true)).toEqual({
			amount: 10700,
			pendingTotal: 4601,
		});
	});

	it("leaves the total unknown when the pending lines are not all known", () => {
		expect(postedBalance(checking, balance("available"), pending, false)).toEqual({
			amount: 11700,
			pendingTotal: null,
		});
		expect(postedBalance(checking, balance("available"), [], false)).toEqual({
			amount: 8099,
			pendingTotal: null,
		});
	});

	it("keeps a booked balance, and a liability's, as the bank gives it", () => {
		expect(postedBalance(checking, balance(null), pending, false)).toEqual({
			amount: 8099,
			pendingTotal: 0,
		});
		expect(postedBalance({ type: "credit_card" }, balance("available"), pending, true)).toEqual({
			amount: 8099,
			pendingTotal: 0,
		});
	});

	it("counts nothing pending as a zero total", () => {
		expect(postedBalance(checking, balance("expected"), [], true)).toEqual({
			amount: 8099,
			pendingTotal: 0,
		});
	});
});
