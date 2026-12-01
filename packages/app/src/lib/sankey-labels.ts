/** A laid-out node, as d3-sankey places it. */
type LabelledNode = {
	index: number;
	x0: number;
	x1: number;
	y0: number;
	y1: number;
	value: number;
};

type Box = { x: number; y: number; width: number; height: number };

/** Two boxes closer than this touch. */
const CLEARANCE = 2;

function overlaps(a: Box, b: Box) {
	return (
		a.x < b.x + b.width + CLEARANCE &&
		b.x < a.x + a.width + CLEARANCE &&
		a.y < b.y + b.height + CLEARANCE &&
		b.y < a.y + a.height + CLEARANCE
	);
}

/**
 * Sure's `hiddenSankeyLabels`. Labels are given out in prominence order, the
 * largest node first, so a small node never hides a large category's label
 * by sitting above it. A label is kept when it clears the spacing from every
 * kept label of its column, keyed by x, and, given its measured box, covers
 * neither another node's bar nor a kept label of another column: on a narrow
 * chart a label runs across the gap into the next column. One pass applies
 * both checks, so a label refused for crossing a bar never keeps a smaller
 * neighbour hidden.
 */
export function hiddenSankeyLabels(
	nodes: readonly LabelledNode[],
	{
		height,
		minSpacing,
		labelBoxes,
	}: { height: number; minSpacing: number; labelBoxes?: ReadonlyMap<number, Box> },
): Set<number> {
	const hidden = new Set<number>();
	const large = height > 600;
	const spacing = large ? minSpacing * 0.7 : minSpacing;
	const bars = nodes.map((node) => ({
		node,
		x: node.x0,
		y: node.y0,
		width: node.x1 - node.x0,
		height: node.y1 - node.y0,
	}));
	const keptByColumn = new Map<number, number[]>();
	const keptBoxes: { column: number; box: Box }[] = [];
	const middle = (node: LabelledNode) => (node.y0 + node.y1) / 2;

	for (const node of nodes.toSorted((a, b) => b.value - a.value || middle(a) - middle(b))) {
		const column = Math.round(node.x0);
		const kept = keptByColumn.get(column) ?? [];
		const spaced =
			(large && node.y1 - node.y0 > spacing * 1.5) ||
			kept.every((y) => Math.abs(middle(node) - y) >= spacing);
		const box = labelBoxes?.get(node.index);
		const clear =
			box === undefined ||
			!(
				bars.some((bar) => bar.node !== node && overlaps(box, bar)) ||
				keptBoxes.some((each) => each.column !== column && overlaps(box, each.box))
			);

		if (spaced && clear) {
			keptByColumn.set(column, [...kept, middle(node)]);

			if (box !== undefined) {
				keptBoxes.push({ column, box });
			}
		} else {
			hidden.add(node.index);
		}
	}

	return hidden;
}

/**
 * Sure's `sankeyLabelOnRight`: a label faces the chart's middle, so neither
 * edge cuts it off. The surplus sits beside the centre, where a label facing
 * the middle would share the gap with the centre's and lose to it, so its
 * label goes on its right, where nothing flows out of it, unless that is
 * the chart's edge.
 */
export function sankeyLabelOnRight<
	Node extends { id: string; layer?: number | undefined; x0?: number | undefined },
>(nodes: readonly Node[], width: number): (node: Node) => boolean {
	const lastColumn = Math.max(...nodes.map((node) => node.layer ?? 0));

	return (node) =>
		(node.id === "surplus_node" && (node.layer ?? 0) < lastColumn) || (node.x0 ?? 0) < width / 2;
}
