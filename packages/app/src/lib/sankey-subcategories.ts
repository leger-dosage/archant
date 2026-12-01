type Graph<Node extends { id: string }, Link extends { source: number; target: number }> = {
	nodes: readonly Node[];
	links: readonly Link[];
};

/**
 * Sure's `withoutSankeySubcategories`: the chart without its sub-category
 * column. A category's amount already holds its sub-categories', so no total
 * changes; on a narrow chart the freed column is the difference between
 * labels that fit and labels that are hidden. A sub-category netted against
 * its parent's sign is linked to the centre: a column of its own, kept.
 */
export function withoutSankeySubcategories<
	Node extends { id: string },
	Link extends { source: number; target: number },
>(graph: Graph<Node, Link>): Graph<Node, Link> {
	const centre = graph.nodes.findIndex((node) => node.id === "cash_flow_node");

	if (centre < 0) {
		return graph;
	}

	const besideCentre = new Set(
		graph.links.flatMap((link) =>
			link.source === centre ? [link.target] : link.target === centre ? [link.source] : [],
		),
	);
	const kept = graph.nodes.flatMap((node, index) =>
		!node.id.includes("_sub_") || besideCentre.has(index) ? [index] : [],
	);

	if (kept.length === graph.nodes.length) {
		return graph;
	}

	const reindexed = new Map(kept.map((index, position) => [index, position]));

	return {
		nodes: kept.flatMap((index) => graph.nodes[index] ?? []),
		links: graph.links.flatMap((link) => {
			const source = reindexed.get(link.source);
			const target = reindexed.get(link.target);

			return source === undefined || target === undefined ? [] : [{ ...link, source, target }];
		}),
	};
}
