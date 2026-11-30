## Why

Sure fixed four problems that Archant shares. A pinch on a phone can pick a dashboard widget up, and a widget dropped back on its own place in the two-column grid moves beside its neighbour ([Sure #4756](https://github.com/we-promise/sure/pull/4756)). A held widget can only reach the widgets on screen, because a touch drag holds the page still ([Sure #4943](https://github.com/we-promise/sure/pull/4943)). On a narrow screen the cash flow Sankey draws a label across the next column's bar ([Sure #4345](https://github.com/we-promise/sure/pull/4345)), and once a family has sub-categories a childless category is pushed to the last column, its link crossing every parent-to-child link ([Sure #4642](https://github.com/we-promise/sure/pull/4642)).

## What Changes

- A second finger anywhere on the page cancels a pending or active touch hold, on the dashboard and on « Rapports ».
- A widget or section dropped on its own place stays there, shows no drop marker, and saves nothing.
- A held widget or section near the top or bottom edge of the scrolling box scrolls it, faster closer to the edge, and the drop marker follows the rows under the pointer.
- The cash flow Sankey lays its nodes out with Sure's centre alignment, through d3-sankey, the library Sure uses: a sink sits at its depth, a source one column before the nearest node it feeds.
- Its labels follow Sure's shared overlap rule: columns keyed by x, the most prominent node labelled first, and a label hidden when its measured box would cover another node's bar or a more prominent label from another column. A hidden label takes no hover or click, and labels are measured again once the page font has loaded.
- The surplus label goes on its right unless it is in the last column, and a chart narrower than 640 px drops its sub-category column; drill-down still reads the full data.

Sure's other parts of #4756 are already Archant's behaviour or have no counterpart: only the grip starts a mouse drag, so text, links and images inside a widget drag as usual; a refused or failed save already puts the order back and says so; Archant has no account sort mode.

## Capabilities

### Modified Capabilities

- `dashboard`: Reorder gestures and the cash flow Sankey's layout and labels.
- `reports`: The same reorder gestures for report sections.

## Impact

`packages/app/src/components/DashboardWidget.tsx`, `CashFlowSankey.tsx`, new pure helpers under `packages/app/src/lib/`, and the `d3-sankey` dependency in `@archant/app`. No API, schema or migration change.
