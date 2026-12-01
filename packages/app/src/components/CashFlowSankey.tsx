import type { DashboardCashFlowData } from "@/hooks/useDashboardCashFlow";
import type { SankeyLink, SankeyNode } from "d3-sankey";
import type { MouseEvent as ReactMouseEvent } from "react";

import { useNavigate } from "@tanstack/react-router";
import { sankey, sankeyCenter } from "d3-sankey";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { UNCATEGORISED } from "@archant/api/schemas/transactions";
import { toMinorUnits } from "@archant/data/money";

import { Button } from "@/components/ui/button";
import { formatMoney } from "@/lib/format-money";
import { intlLocale } from "@/lib/locale";
import { hiddenSankeyLabels, sankeyLabelOnRight } from "@/lib/sankey-labels";
import { withoutSankeySubcategories } from "@/lib/sankey-subcategories";
import { sankeyNodeHasChildren, zoomSankey } from "@/lib/sankey-zoom";

type FlowNode = DashboardCashFlowData["sankey"]["nodes"][number];

type FlowLink = DashboardCashFlowData["sankey"]["links"][number];

/** A node and a link as d3-sankey lays them out; `layer` is its column, which its types omit. */
type LaidOutNode = SankeyNode<FlowNode & { index: number; layer?: number }, { index: number }>;
type LaidOutLink = SankeyLink<FlowNode & { index: number; layer?: number }, { index: number }>;

/** What the pointer rests on: a node, or a link, by index. */
type Hovered = { kind: "node"; index: number } | { kind: "link"; index: number } | null;

type Tooltip = { x: number; y: number; context: string; amount: number; share: number };

// Sure's `sankey_chart_controller` constants.
const NODE_WIDTH = 15;
const NODE_PADDING = 20;
const MIN_NODE_PADDING = 4;
const MAX_PADDING_RATIO = 0.4;
const EXTENT_MARGIN = 16;
const HOVER_OPACITY = 0.4;
const LINK_OPACITY = 0.1;
const CORNER_RADIUS = 8;
const MIN_LABEL_SPACING = 28;
/** Below this width the sub-category column goes: five columns on a phone leave about 60 px between bars. */
const SUBCATEGORY_MIN_WIDTH = 640;

/** Sure's shares, `percentage.round(1)`. */
const shareFormat = new Intl.NumberFormat(intlLocale, {
	style: "percent",
	maximumFractionDigits: 1,
});

/** Sure's `calculateNodePadding`: many nodes share the height rather than overflow it. */
function nodePadding(nodeCount: number, height: number): number {
	const available = (height - EXTENT_MARGIN * 2) * MAX_PADDING_RATIO;

	return Math.max(
		MIN_NODE_PADDING,
		Math.min(NODE_PADDING, Math.floor(available / Math.max(nodeCount - 1, 1))),
	);
}

/** Sure's `nodePath`: a source's left corners rounded, a target's right ones. */
function nodePath(
	x: number,
	y: number,
	width: number,
	height: number,
	side: "left" | "right" | null,
) {
	const r = Math.max(0, Math.min(CORNER_RADIUS, height / 2));
	const [x0, y0, x1, y1] = [x, y, x + width, y + height];

	if (side === null || height < r * 2) {
		return `M ${x0},${y0} L ${x1},${y0} L ${x1},${y1} L ${x0},${y1} Z`;
	}

	return side === "left"
		? `M ${x0 + r},${y0} L ${x1},${y0} L ${x1},${y1} L ${x0 + r},${y1} Q ${x0},${y1} ${x0},${y1 - r} L ${x0},${y0 + r} Q ${x0},${y0} ${x0 + r},${y0} Z`
		: `M ${x0},${y0} L ${x1 - r},${y0} Q ${x1},${y0} ${x1},${y0 + r} L ${x1},${y1 - r} Q ${x1},${y1} ${x1 - r},${y1} L ${x0},${y1} Z`;
}

/** Sure's `isNavigableCategoryNode`: the centre and the surplus open no list. */
const isCategoryNode = (node: FlowNode) => node.kind === "income" || node.kind === "expense";

/** A link's end once laid out: d3-sankey swaps its index for the node. */
const laidOutEnd = (end: LaidOutLink["source"]) => (typeof end === "object" ? end : undefined);

/** Sure's `d3.linkHorizontal`: a curve from the source's right edge to the target's left one. */
function linkPath(link: LaidOutLink) {
	const [x0, x1] = [laidOutEnd(link.source)?.x1 ?? 0, laidOutEnd(link.target)?.x0 ?? 0];
	const middle = (x0 + x1) / 2;

	return `M${x0},${link.y0} C${middle},${link.y0} ${middle},${link.y1} ${x1},${link.y1}`;
}

/**
 * Sure's cash flow Sankey, laid out by d3-sankey as Sure's: income lines
 * flow into the centre, the centre into expense lines and the surplus, links
 * in a gradient of their ends' colours. Centre alignment keeps a sink at its
 * depth and a source one column before the nearest node it feeds, so a
 * category without sub-categories stays beside its siblings. A label faces
 * the chart's middle, its name above its amount; one that would crowd a more
 * prominent label or cover another bar hides until a hover shows it. Below
 * 640 px the sub-category column goes. Hovering a node or a link dims the
 * rest and names it in a tooltip. Clicking a category's label opens its
 * transactions of the period; clicking a node that opens onto others zooms
 * onto them, « Retour à la trésorerie totale » zooming out.
 */
export function CashFlowSankey({
	data,
	height,
	label,
}: {
	data: DashboardCashFlowData;
	height: number;
	/** The sentence that describes the chart to assistive technology. */
	label: string;
}) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const gradientPrefix = useId();
	const [zoomRoot, setZoomRoot] = useState<string | null>(null);
	const [hovered, setHovered] = useState<Hovered>(null);
	const [tooltip, setTooltip] = useState<Tooltip | null>(null);
	const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
	const [width, setWidth] = useState(0);
	// Bumped once the page font replaces the fallback: label boxes depend on it.
	const [fontsLoaded, setFontsLoaded] = useState(false);
	const container = useRef<HTMLDivElement>(null);
	// Chromium hit-tests SVG text on its glyphs alone, so a click between a
	// label's name and its amount reached the link under it: a transparent
	// box the size of each label, measured once drawn, takes the click.
	const labelElements = useRef(new Map<number, SVGTextElement>());
	const [labelBoxes, setLabelBoxes] = useState<ReadonlyMap<number, DOMRect>>(new Map());

	// Drill-down reads the graph before the narrow-chart filter, so a category
	// whose children are all sub-categories still opens on a phone; the
	// zoomed-in view has no centre for the filter to work from.
	const drillable = useMemo(
		() => (zoomRoot === null ? data.sankey : zoomSankey(data.sankey, zoomRoot)),
		[data.sankey, zoomRoot],
	);
	const graph = useMemo(
		() => (width < SUBCATEGORY_MIN_WIDTH ? withoutSankeySubcategories(drillable) : drillable),
		[drillable, width],
	);
	const nameOf = (node: FlowNode) =>
		node.kind === "cash_flow"
			? t("dashboard.cashflowSankey.cashFlow")
			: node.kind === "surplus"
				? t("dashboard.cashflowSankey.surplus")
				: (node.name ?? t("dashboard.uncategorised"));
	const money = (amount: number) =>
		formatMoney({ amount: toMinorUnits(amount), currency: data.currency });

	// Kept between renders: a hover redraws the chart without moving a label,
	// and the labels are measured again only when the layout or the font changes.
	const layout = useMemo(
		() =>
			width > 0 && graph.links.length > 0
				? sankey<FlowNode & { index: number; layer?: number }, { index: number }>()
						.nodeAlign(sankeyCenter)
						.nodeWidth(NODE_WIDTH)
						.nodePadding(nodePadding(graph.nodes.length, height))
						.extent([
							[EXTENT_MARGIN, EXTENT_MARGIN],
							[width - EXTENT_MARGIN, height - EXTENT_MARGIN],
						])({
						nodes: graph.nodes.map((node, index) => ({ ...node, index })),
						links: graph.links.map((link, index) => ({
							index,
							source: link.source,
							target: link.target,
							value: link.amount,
						})),
					})
				: null,
		[graph, width, height],
	);
	const labelOnRight = layout === null ? () => true : sankeyLabelOnRight(layout.nodes, width);

	useLayoutEffect(() => {
		const node = container.current;

		if (node === null) {
			return undefined;
		}

		setWidth(node.clientWidth);
		const observer = new ResizeObserver(() => setWidth(node.clientWidth));
		observer.observe(node);

		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		let current = true;

		if (document.fonts.status === "loading") {
			void document.fonts.ready.then(() => {
				if (current) {
					setFontsLoaded(true);
				}

				return undefined;
			});
		}

		return () => {
			current = false;
		};
	}, []);

	// Every label is drawn, then measured where it lands, before the browser
	// paints: the rule hides those that crowd another or cover a bar.
	useLayoutEffect(() => {
		const boxes = new Map(
			[...labelElements.current].map(([index, text]) => [index, text.getBBox()]),
		);
		const next =
			layout === null
				? new Set<number>()
				: hiddenSankeyLabels(
						layout.nodes.map((node) => ({
							index: node.index,
							x0: node.x0 ?? 0,
							x1: node.x1 ?? 0,
							y0: node.y0 ?? 0,
							y1: node.y1 ?? 0,
							value: node.value ?? 0,
						})),
						{ height, minSpacing: MIN_LABEL_SPACING, labelBoxes: boxes },
					);

		setHidden((current) =>
			current.size === next.size && [...next].every((index) => current.has(index)) ? current : next,
		);

		const sameBox = (a: DOMRect | undefined, b: DOMRect) =>
			a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
		setLabelBoxes((current) =>
			current.size === boxes.size &&
			[...boxes].every(([index, box]) => sameBox(current.get(index), box))
				? current
				: boxes,
		);
	}, [layout, height, fontsLoaded]);

	const connected = (() => {
		if (hovered === null) {
			return null;
		}

		const links = graph.links.flatMap((link, index) =>
			hovered.kind === "link"
				? index === hovered.index
					? [index]
					: []
				: link.source === hovered.index || link.target === hovered.index
					? [index]
					: [],
		);
		const nodes = new Set(
			links.flatMap((index) => {
				const link = graph.links[index];

				return link === undefined ? [] : [link.source, link.target];
			}),
		);

		if (hovered.kind === "node") {
			nodes.add(hovered.index);
		}

		return { links: new Set(links), nodes };
	})();

	const pointAt = (event: ReactMouseEvent) => {
		const box = container.current?.getBoundingClientRect();

		return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
	};

	const showNode = (event: ReactMouseEvent, index: number) => {
		const node = graph.nodes[index];

		if (node !== undefined) {
			setHovered({ kind: "node", index });
			setTooltip({
				...pointAt(event),
				context: nameOf(node),
				amount: node.amount,
				share: node.share,
			});
		}
	};

	const leave = () => {
		setHovered(null);
		setTooltip(null);
	};

	const zoomInto = (node: FlowNode) => {
		if (sankeyNodeHasChildren(drillable, node.id)) {
			setZoomRoot(node.id);
			leave();
		}
	};

	const openTransactions = (node: FlowNode) => {
		if (!isCategoryNode(node)) {
			zoomInto(node);
			return;
		}

		void navigate({
			to: "/transactions",
			search: {
				// A net line holds both signs: its list shows every row it nets.
				category: [node.categoryId ?? UNCATEGORISED],
				from: data.from,
				to: data.to,
			},
		});
	};

	const renderNode = (node: LaidOutNode) => {
		const index = node.index;
		const [x0, x1, y0, y1] = [node.x0 ?? 0, node.x1 ?? 0, node.y0 ?? 0, node.y1 ?? 0];
		const onRight = labelOnRight(node);
		const labelX = onRight ? x1 + 6 : x0 - 6;
		const isSource = graph.links.some((link) => link.source === index);
		const isTarget = graph.links.some((link) => link.target === index);
		const corners = isSource === isTarget ? null : isSource ? "left" : "right";
		const dimmed = connected !== null && !connected.nodes.has(index);
		const labelHidden = hidden.has(index);
		const labelShown = connected === null ? !labelHidden : connected.nodes.has(index);
		const zooms = sankeyNodeHasChildren(drillable, node.id);
		const labelOpens = isCategoryNode(node) || zooms;
		const labelBox = labelBoxes.get(index);

		return (
			<g
				key={`node-${node.id}`}
				data-node={node.id}
				style={{ opacity: dimmed ? HOVER_OPACITY : 1, transition: "opacity 0.3s ease" }}
			>
				<path
					d={nodePath(x0, y0, x1 - x0, y1 - y0, corners)}
					fill={node.color}
					style={{ cursor: zooms ? "pointer" : "default" }}
					onMouseEnter={(event) => showNode(event, index)}
					onMouseMove={(event) => showNode(event, index)}
					onMouseLeave={leave}
					onClick={() => zoomInto(node)}
				/>
				{labelShown && !labelHidden && labelBox !== undefined && (
					<rect
						x={labelBox.x}
						y={labelBox.y}
						width={labelBox.width}
						height={labelBox.height}
						fill="transparent"
						style={{ cursor: labelOpens ? "pointer" : "default" }}
						onMouseEnter={(event) => showNode(event, index)}
						onMouseMove={(event) => showNode(event, index)}
						onMouseLeave={leave}
						onClick={() => openTransactions(node)}
					/>
				)}
				<text
					ref={(element) => {
						if (element !== null) {
							labelElements.current.set(index, element);
						}
					}}
					x={labelX}
					y={(y0 + y1) / 2}
					dy="-0.2em"
					textAnchor={onRight ? "start" : "end"}
					className="fill-foreground text-xs font-medium select-none"
					style={{
						opacity: labelShown ? 1 : 0,
						cursor: labelOpens ? "pointer" : "default",
						// A hidden label can sit over another node's bar: it takes none of
						// that bar's hovers and clicks, even while a hover shows it, which
						// would otherwise put it under the pointer and flicker the hover.
						pointerEvents: labelHidden ? "none" : undefined,
						transition: "opacity 0.2s ease",
					}}
					onMouseEnter={(event) => showNode(event, index)}
					onMouseMove={(event) => showNode(event, index)}
					onMouseLeave={leave}
					onClick={() => openTransactions(node)}
				>
					<tspan>{nameOf(node)}</tspan>
					<tspan
						x={labelX}
						dy="1.2em"
						// Sure's 0.65rem falls under DESIGN.md's 12 px floor for any text.
						className="fill-muted-foreground font-mono text-xs"
					>
						{money(node.amount)}
					</tspan>
				</text>
			</g>
		);
	};

	const renderLink = (laidOut: LaidOutLink) => {
		const index = laidOut.index;
		const link: FlowLink | undefined = graph.links[index];
		const source = link === undefined ? undefined : graph.nodes[link.source];
		const target = link === undefined ? undefined : graph.nodes[link.target];

		if (link === undefined || source === undefined || target === undefined) {
			return null;
		}

		const id = `${gradientPrefix}-link-${index}`;
		const dimmed = connected !== null && !connected.links.has(index);

		return (
			<g key={`link-${index}`}>
				<defs>
					<linearGradient
						id={id}
						gradientUnits="userSpaceOnUse"
						x1={laidOutEnd(laidOut.source)?.x1}
						x2={laidOutEnd(laidOut.target)?.x0}
					>
						<stop offset="0%" stopColor={source.color} stopOpacity={LINK_OPACITY} />
						<stop offset="100%" stopColor={target.color} stopOpacity={LINK_OPACITY} />
					</linearGradient>
				</defs>
				<path
					d={linkPath(laidOut)}
					fill="none"
					stroke={`url(#${CSS.escape(id)})`}
					strokeWidth={Math.max(1, laidOut.width ?? 0)}
					style={{
						opacity: dimmed ? HOVER_OPACITY : 1,
						filter: connected?.links.has(index) ? "saturate(1.3) brightness(1.1)" : "none",
						transition: "opacity 0.3s ease",
					}}
					onMouseEnter={(event) => {
						setHovered({ kind: "link", index });
						setTooltip({
							...pointAt(event),
							context: t("dashboard.cashflowSankey.flow", {
								source: nameOf(source),
								target: nameOf(target),
							}),
							amount: link.amount,
							share: link.share,
						});
					}}
					onMouseMove={(event) =>
						setTooltip((current) => (current === null ? null : { ...current, ...pointAt(event) }))
					}
					onMouseLeave={leave}
				/>
			</g>
		);
	};

	labelElements.current = new Map();

	return (
		<div className="flex h-full flex-col gap-2">
			{zoomRoot !== null && (
				<div className="flex justify-start px-4">
					<Button
						variant="ghost"
						size="icon-sm"
						title={t("dashboard.cashflowSankey.zoomOut")}
						aria-label={t("dashboard.cashflowSankey.zoomOut")}
						onClick={() => {
							setZoomRoot(null);
							leave();
						}}
					>
						<ArrowLeftIcon />
					</Button>
				</div>
			)}
			<div ref={container} role="img" aria-label={label} className="relative min-h-0 flex-1">
				<svg width={width} height={height} className="block">
					{layout !== null && (
						<>
							<g>{layout.links.map(renderLink)}</g>
							<g>{layout.nodes.map(renderNode)}</g>
						</>
					)}
				</svg>
				{tooltip !== null && (
					<div
						role="tooltip"
						className="pointer-events-none absolute z-10 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-md"
						style={{ left: tooltip.x + 10, top: tooltip.y - 10 }}
					>
						<div className="mb-1 max-w-64 truncate text-xs text-muted-foreground">
							{tooltip.context}
						</div>
						<div>
							<span className="font-medium tabular-nums">{money(tooltip.amount)}</span>{" "}
							<span className="text-muted-foreground">({shareFormat.format(tooltip.share)})</span>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
