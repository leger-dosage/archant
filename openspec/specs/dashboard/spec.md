# dashboard

## Purpose

Household net worth, balances, cash flow and investment widgets.

## Requirements

### Requirement: Net worth and cash flow

Archant SHALL display historical net worth, income and expenses, and account balances grouped by type. The cash flow Sankey SHALL place each node at its depth from the sources, a source one column before the nearest node it feeds, and SHALL hide a label that would sit too close to a more prominent one in its column, cover another node's bar, or cover a more prominent label of another column. A chart narrower than 640 px SHALL leave out its sub-category column.

#### Scenario: Choosing a dashboard period

- **WHEN** a member selects an available period
- **THEN** the dashboard redraws its period-dependent figures for the selected range.

#### Scenario: A category without sub-categories beside one with them

- **WHEN** the period has an expense category with sub-categories and another without
- **THEN** both categories sit in the column after the centre, and only the sub-categories reach the last column.

#### Scenario: A label that would run into the next column

- **WHEN** a label's measured box would cover another node's bar
- **THEN** that label is hidden until its node is hovered, and it takes no hover or click from the bar under it.

#### Scenario: A phone-width chart

- **WHEN** the Sankey is narrower than 640 px
- **THEN** it draws the categories without their sub-categories, with the same totals, and a category still zooms onto its sub-categories.

### Requirement: Dashboard layout

Archant SHALL let the household administrator reorder, collapse or hide supported dashboard sections and restore the default layout. A reorder SHALL start only from a deliberate hold or a grip drag, SHALL leave the order unsaved when the widget lands where it was, and SHALL scroll the page while the held widget rests near its top or bottom edge.

#### Scenario: Reopening a rearranged dashboard

- **WHEN** the administrator returns to the dashboard after saving its layout
- **THEN** the saved order and visibility are used.

#### Scenario: Pinching the dashboard

- **WHEN** a second finger touches the page while a widget is being held
- **THEN** the hold ends and no widget moves.

#### Scenario: Dropping a widget on its own place

- **WHEN** the administrator drops a dragged widget over its own place
- **THEN** it stays there and no layout is saved.

#### Scenario: Holding a widget near the bottom edge

- **WHEN** a held widget rests near the bottom edge of the page
- **THEN** the page scrolls until the widget leaves the edge, the gesture ends or the page ends, and the drop marker follows the widget under the pointer.
