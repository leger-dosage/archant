## 1. Reorder gestures

- [x] 1.1 Add unit tests for the edge-scroll step: zones, easing, sides, a box out of view and the visual viewport.
- [x] 1.2 Add `lib/drag-autoscroll.ts` and drive it from `useDashboardSortable` and `useTouchHold` for mouse drags and touch holds; stop it on drop, end and unmount, and place the drop marker again after each scrolled frame.
- [x] 1.3 Cancel a pending or active touch hold on a second finger anywhere on the page.
- [x] 1.4 Make a drop over the dragged widget's own box land nowhere, and save nothing when the order does not change.
- [x] 1.5 Add end-to-end tests in `dashboard-layout.spec.ts`: a self-drop saves nothing, a pinch picks nothing up and drops a picked-up widget where it was, and a touch hold at the bottom edge scrolls the page; each puts Sure's default layout back.

## 2. Cash flow Sankey

- [x] 2.1 Add unit tests and helpers for the label rule, the label side and the narrow-chart sub-category filter.
- [x] 2.2 Lay `CashFlowSankey` out with d3-sankey's centre alignment, measure the labels, hide those the rule rejects without taking pointer events, measure again once fonts load, and drop the sub-category column below 640 px.
- [x] 2.3 Add an end-to-end test in `dashboard.spec.ts` for the phone-width chart without its sub-category column, check the existing Sankey tests, and capture the dashboard at phone and desktop widths, before and after.

## 3. Delivery

- [x] 3.1 Update `docs/sure-parity.md`, run the verification gate, self-review, and sync and archive the change.
