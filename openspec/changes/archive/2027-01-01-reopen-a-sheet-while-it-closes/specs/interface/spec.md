## MODIFIED Requirements

### Requirement: Dialog dismissal

Archant SHALL support closing an open dialog or drawer with Escape, and a drawer or a popover with a press outside it. A press that reopens a drawer or a popover while it is still closing SHALL leave it open.

#### Scenario: Dismissing a transaction drawer

- **GIVEN** a transaction drawer with no unsaved changes
- **WHEN** a member presses Escape
- **THEN** the drawer closes and focus returns to its opener.

#### Scenario: Dismissing a transaction editor with unsaved changes

- **GIVEN** a transaction creation dialog or edit drawer with unsaved changes
- **WHEN** a member presses Escape
- **THEN** the editor asks for confirmation before discarding the edits and closing.

#### Scenario: Reopening a drawer while it closes

- **GIVEN** a bill's drawer playing its closing animation
- **WHEN** a member clicks or taps the bill again
- **THEN** the drawer opens and stays open.

#### Scenario: Reopening the transaction filters while they close

- **GIVEN** the transaction filters' popover playing its closing animation
- **WHEN** a member clicks or taps an active filter's chip
- **THEN** the popover opens on that filter and stays open.

#### Scenario: Pressing outside an open drawer

- **GIVEN** an open bill drawer, reopened while it was closing or not
- **WHEN** a member clicks or taps outside it
- **THEN** the drawer closes.
