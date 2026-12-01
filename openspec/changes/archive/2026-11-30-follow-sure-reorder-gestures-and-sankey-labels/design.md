## Context

Sure's commits `7367a14b3` (#4756), `bd27ee12e` (#4943), `9bed45e90` (#4345) and `5226e08b2` (#4642). Archant's dashboard and « Rapports » share `useDashboardSortable` and `useTouchHold` in `DashboardWidget.tsx`. The cash flow Sankey is `CashFlowSankey.tsx`, drawn with recharts' `Sankey`.

## Decisions

- **Second finger.** `useTouchHold` restarted its hold timer on a second finger, so a pinch held long enough picked the widget up. While a hold is pending or active, a capture-phase `touchstart` listener on the document cancels it when two fingers touch, as Sure's module-level listener. A cancelled active hold drops nothing.
- **Self-drop.** `landing` ignores the dragged widget, so under the `nearest` rule a pointer over its own place picks its nearest neighbour. A pointer inside the dragged widget's box now lands nowhere: no marker, and the drop saves nothing. A drop whose order equals the current one saves nothing either, as Sure's `moveDraggedTo` reports.
- **Edge scrolling.** A port of Sure's `DragAutoscroll` to `lib/drag-autoscroll.ts`: the nearest scrolling ancestor, an 80 px zone, eased up to 20 px a frame, the visible part of the box through `visualViewport`, nothing beside or outside the box. The step computation is a pure function with unit tests. `useDashboardSortable` drives it: a mouse drag follows `dragover` on the whole document; a touch hold starts it where the finger rests when the hold activates, then follows its moves; drop, end and unmount stop it. Each scrolled frame places the drop marker again under the pointer.
- **Centre alignment needs d3-sankey.** recharts' `Sankey` offers only `left` and `justify` alignment, and positions the nodes itself. `d3-sankey` is what Sure draws with, BSD-3-Clause, about 28 million weekly downloads; its `sankeyCenter` gives Sure's columns, and its layout gives Sure's node positions. `CashFlowSankey` keeps its own SVG drawing, gradients, hover, zoom and label clicks, and takes positions from `sankey().nodeAlign(sankeyCenter)` with Sure's node width, padding and extent. Its width comes from a `ResizeObserver` on the container rather than recharts' `ResponsiveContainer`. The links use Sure's `linkHorizontal` curve, computed by hand: `d3-shape` comes in with d3-sankey but a two-point Bézier needs no import.
- **Labels.** `lib/sankey-labels.ts` ports `hiddenSankeyLabels` and `sankeyLabelOnRight`. Every label is drawn, then measured in a layout effect before the browser paints, again whenever the layout or the page font changes; the rule runs on those boxes. `lib/sankey-subcategories.ts` ports `withoutSankeySubcategories`, applied below 640 px of chart width and never to the data drill-down reads.

## Risks / Trade-offs

- The node positions change for every household, towards Sure's. The end-to-end tests that find a node by its label keep passing only if that label stays shown; they run at desktop width, where the rule changes little.
- A touch test cannot run on a real phone in CI. Dispatched `TouchEvent`s in Chromium cover the pinch and the edge scrolling, as Sure's system tests do.

## Migration Plan

None. The interface changes alone.
