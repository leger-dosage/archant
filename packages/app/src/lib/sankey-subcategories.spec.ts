import { describe, expect, it } from "vitest";

import { withoutSankeySubcategories } from "@/lib/sankey-subcategories";

// Prime → Salaire → centre → Courses → Bio, centre → Loyer, and a refund
// sub-category « Remboursement » netted on the income side against its
// expense parent, linked straight to the centre.
const graph = {
	nodes: [
		{ id: "cash_flow_node" },
		{ id: "income_salaire" },
		{ id: "income_sub_prime" },
		{ id: "expense_courses" },
		{ id: "expense_sub_bio" },
		{ id: "expense_loyer" },
		{ id: "income_sub_remboursement" },
	],
	links: [
		{ source: 2, target: 1, amount: 100 },
		{ source: 1, target: 0, amount: 1000 },
		{ source: 0, target: 3, amount: 300 },
		{ source: 3, target: 4, amount: 50 },
		{ source: 0, target: 5, amount: 600 },
		{ source: 6, target: 0, amount: 20 },
	],
};

describe("withoutSankeySubcategories", () => {
	it("drops the sub-category column and re-indexes the links", () => {
		expect(withoutSankeySubcategories(graph)).toEqual({
			nodes: [
				{ id: "cash_flow_node" },
				{ id: "income_salaire" },
				{ id: "expense_courses" },
				{ id: "expense_loyer" },
				{ id: "income_sub_remboursement" },
			],
			links: [
				{ source: 1, target: 0, amount: 1000 },
				{ source: 0, target: 2, amount: 300 },
				{ source: 0, target: 3, amount: 600 },
				{ source: 4, target: 0, amount: 20 },
			],
		});
	});

	it("leaves a graph without sub-categories or without a centre as it is", () => {
		const flat = { nodes: graph.nodes.slice(0, 2), links: [graph.links[1]!] };
		const zoomed = {
			nodes: graph.nodes.slice(3, 5),
			links: [{ source: 0, target: 1, amount: 50 }],
		};

		expect(withoutSankeySubcategories(flat)).toBe(flat);
		expect(withoutSankeySubcategories(zoomed)).toBe(zoomed);
	});
});
