import { describe, expect, it } from "vitest";

import { hiddenSankeyLabels, sankeyLabelOnRight } from "@/lib/sankey-labels";

const node = (index: number, x0: number, y0: number, y1: number, value: number) => ({
	index,
	x0,
	x1: x0 + 15,
	y0,
	y1,
	value,
});

describe("hiddenSankeyLabels", () => {
	it("keeps the more prominent of two close labels in a column, whichever sits above", () => {
		const nodes = [node(0, 100, 0, 10, 5), node(1, 100, 12, 40, 50)];

		expect(hiddenSankeyLabels(nodes, { height: 400, minSpacing: 28 })).toEqual(new Set([0]));
	});

	it("keys columns by x, so nodes of different columns never compete for spacing", () => {
		const nodes = [node(0, 100, 0, 20, 5), node(1, 300, 0, 20, 50)];

		expect(hiddenSankeyLabels(nodes, { height: 400, minSpacing: 28 })).toEqual(new Set());
	});

	it("asks less spacing in a tall chart", () => {
		const nodes = [node(0, 100, 0, 30, 500), node(1, 100, 30, 40, 40)];

		expect(hiddenSankeyLabels(nodes, { height: 700, minSpacing: 28 })).toEqual(new Set());
		expect(hiddenSankeyLabels(nodes, { height: 400, minSpacing: 28 })).toEqual(new Set([1]));
	});

	it("hides a label that would cover another node's bar", () => {
		const nodes = [node(0, 0, 100, 200, 60), node(1, 120, 100, 200, 100)];
		const labelBoxes = new Map([
			[0, { x: 21, y: 140, width: 130, height: 30 }],
			[1, { x: 141, y: 140, width: 60, height: 30 }],
		]);

		expect(hiddenSankeyLabels(nodes, { height: 400, minSpacing: 28, labelBoxes })).toEqual(
			new Set([0]),
		);
	});

	it("hides a label that would cover a more prominent label of another column", () => {
		const nodes = [node(0, 0, 100, 200, 60), node(1, 300, 100, 200, 100)];
		const labelBoxes = new Map([
			[0, { x: 21, y: 140, width: 200, height: 30 }],
			[1, { x: 180, y: 140, width: 115, height: 30 }],
		]);

		expect(hiddenSankeyLabels(nodes, { height: 400, minSpacing: 28, labelBoxes })).toEqual(
			new Set([0]),
		);
	});

	it("lets a smaller neighbour keep its label when a prominent one is hidden for crossing a bar", () => {
		const nodes = [node(0, 0, 0, 100, 100), node(1, 0, 110, 120, 10), node(2, 120, 20, 80, 40)];
		const labelBoxes = new Map([
			[0, { x: 21, y: 40, width: 150, height: 30 }],
			[1, { x: 21, y: 105, width: 50, height: 30 }],
			[2, { x: 141, y: 40, width: 40, height: 30 }],
		]);

		expect(hiddenSankeyLabels(nodes, { height: 400, minSpacing: 28, labelBoxes })).toEqual(
			new Set([0]),
		);
	});
});

describe("sankeyLabelOnRight", () => {
	const nodes = [
		{ id: "income_1", layer: 0, x0: 0 },
		{ id: "cash_flow_node", layer: 1, x0: 300 },
		{ id: "surplus_node", layer: 2, x0: 600 },
		{ id: "expense_2", layer: 2, x0: 600 },
		{ id: "expense_sub_3", layer: 3, x0: 900 },
	];

	it("faces the chart's middle", () => {
		const onRight = sankeyLabelOnRight(nodes, 1000);

		expect(onRight(nodes[0]!)).toBe(true);
		expect(onRight(nodes[1]!)).toBe(true);
		expect(onRight(nodes[3]!)).toBe(false);
		expect(onRight(nodes[4]!)).toBe(false);
	});

	it("puts the surplus on its right unless it is in the last column", () => {
		expect(sankeyLabelOnRight(nodes, 1000)(nodes[2]!)).toBe(true);
		expect(sankeyLabelOnRight(nodes.slice(0, 4), 1000)(nodes[2]!)).toBe(false);
	});
});
