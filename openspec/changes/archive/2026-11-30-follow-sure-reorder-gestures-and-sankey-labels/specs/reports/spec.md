## MODIFIED Requirements

### Requirement: Report output

Archant SHALL provide report CSV output and a print layout. It SHALL retain the administrator's custom section layout in the interactive view. Reordering a section SHALL follow the dashboard's gestures: a second finger cancels a hold, a section dropped on its own place saves nothing, and a held section near the top or bottom edge scrolls the page.

#### Scenario: Printing a report

- **WHEN** a member opens a report's print layout
- **THEN** the page shows report content without the app shell.

#### Scenario: Dropping a section on its own place

- **WHEN** the administrator drops a dragged section over its own place
- **THEN** it stays there and no layout is saved.
