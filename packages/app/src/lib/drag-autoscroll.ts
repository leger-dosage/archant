/** The part of a box on screen, in the pointer's coordinates. */
type Bounds = { top: number; bottom: number; left: number; right: number };

/**
 * Pixels to scroll this frame, Sure's `DragAutoscroll#stepFor`: none away
 * from the edges, up to `maxStep` at an edge of the box's visible part or
 * past it, eased so the speed is easy to control near the zone's inner end.
 * A pointer beside the box, over a sidebar next to it, is near no edge.
 */
export function autoscrollStep(
	{ top, bottom, left, right }: Bounds,
	x: number,
	y: number,
	{ edge = 80, maxStep = 20 }: { edge?: number; maxStep?: number } = {},
): number {
	// Scrolled out of view by the page around it: no edges to hold near.
	if (bottom <= top || x < left || x > right) {
		return 0;
	}

	const zone = Math.min(edge, (bottom - top) / 4);
	const strength = (depth: number) => Math.min(depth / zone, 1) ** 2;

	if (y < top + zone) {
		return -Math.ceil(maxStep * strength(top + zone - y));
	}

	if (y > bottom - zone) {
		return Math.ceil(maxStep * strength(y - (bottom - zone)));
	}

	return 0;
}

/** The screen is the visual viewport, which pinch zoom or an on-screen keyboard can shrink. */
function screenBounds(): Bounds {
	const viewport = window.visualViewport;

	return viewport === null
		? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
		: {
				top: viewport.offsetTop,
				bottom: viewport.offsetTop + viewport.height,
				left: viewport.offsetLeft,
				right: viewport.offsetLeft + viewport.width,
			};
}

function visibleBounds(scroller: Element): Bounds {
	const screen = screenBounds();

	if (scroller === document.scrollingElement) {
		return screen;
	}

	const box = scroller.getBoundingClientRect();

	return {
		top: Math.max(box.top, screen.top),
		bottom: Math.min(box.bottom, screen.bottom),
		left: Math.max(box.left, screen.left),
		right: Math.min(box.right, screen.right),
	};
}

function scrollParent(element: Element): Element | null {
	for (let node = element.parentElement; node !== null; node = node.parentElement) {
		if (
			/auto|scroll/u.test(getComputedStyle(node).overflowY) &&
			node.scrollHeight > node.clientHeight
		) {
			return node;
		}
	}

	return document.scrollingElement;
}

/**
 * Sure's `DragAutoscroll`: while a held item rests near the top or bottom of
 * the box that scrolls it, that box scrolls, so the item can go past what is
 * on screen. A mouse wheel does nothing during a native drag in most
 * browsers, and a touch drag holds the page still. The scrolling runs once a
 * frame, so it carries on under a still pointer; `onScroll` places the drop
 * again as the rows move under it.
 */
export function createDragAutoscroll(onScroll: (x: number, y: number) => void) {
	let scroller: Element | null = null;
	let point: { x: number; y: number } | null = null;
	let frame: number | null = null;

	const step = () => {
		frame = null;

		if (scroller === null || point === null) {
			return;
		}

		const pixels = autoscrollStep(visibleBounds(scroller), point.x, point.y);

		if (pixels === 0) {
			return;
		}

		const before = scroller.scrollTop;
		scroller.scrollTop = before + pixels;

		// At the end of the content already.
		if (scroller.scrollTop === before) {
			return;
		}

		onScroll(point.x, point.y);
		frame = requestAnimationFrame(step);
	};

	return {
		update: (element: Element, x: number, y: number) => {
			scroller ??= scrollParent(element);
			point = { x, y };
			frame ??= requestAnimationFrame(step);
		},
		stop: () => {
			if (frame !== null) {
				cancelAnimationFrame(frame);
			}

			frame = null;
			scroller = null;
			point = null;
		},
	};
}
