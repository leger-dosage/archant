# reports

## Purpose

Balance sheet, cash flow and investment reporting, CSV and print.

## Requirements

### Requirement: Report sections

Archant SHALL display the household's balance sheet, cash flow and investment report sections for the selected reporting period.

#### Scenario: Opening reports with investment data

- **WHEN** a member opens the reports page for a period with holdings and investment activity
- **THEN** the investment sections present the available investment figures.

### Requirement: Report output

Archant SHALL provide report CSV output and a print layout. It SHALL retain the administrator's custom section layout in the interactive view. Reordering a section SHALL follow the dashboard's gestures: a second finger cancels a hold, a section dropped on its own place saves nothing, and a held section near the top or bottom edge scrolls the page.

#### Scenario: Printing a report

- **WHEN** a member opens a report's print layout
- **THEN** the page shows report content without the app shell.

#### Scenario: Dropping a section on its own place

- **WHEN** the administrator drops a dragged section over its own place
- **THEN** it stays there and no layout is saved.

### Requirement: Reports filtered by tag

Archant SHALL let members select one or more tags to filter transaction-based report figures and output. The selection SHALL remain active across period changes, print, transaction CSV download and drill-down links.

#### Scenario: Follow a tagged project

- **GIVEN** one transaction has both selected tags and another has only one
- **WHEN** the member views reports with both tags selected
- **THEN** both transactions contribute once to the summary, trends and breakdown. Trades do not contribute to those filtered figures. The previous-period comparison uses the same selection.

#### Scenario: Print or open a breakdown

- **WHEN** the member prints, exports report transactions or opens a category drill-down
- **THEN** the output retains the tag selection, and a drill-down combines the tags with the target category. Net worth, investment sections and overall budget performance retain their household scope.

### Requirement: Biggest expenses

Archant SHALL rank eligible expenses by amount in the selected period, with the current tag selection, in the interactive report and print. The interactive section SHALL support the existing report layout controls.

#### Scenario: See the largest eligible outflows

- **GIVEN** the period contains ordinary expenses, a one-time expense, income, transfers and excluded transactions
- **WHEN** the member opens the section
- **THEN** the list shows up to ten expenses by default, largest first, including and identifying the one-time expense. Income, trades, internal transfers, card payments and excluded transactions are omitted. Eligible loan payments and investment contributions count as expenses regardless of how their sign was stored.

#### Scenario: Select a limit

- **WHEN** the administrator saves a limit of 5, 10 or 25
- **THEN** the interactive and printed reports use that limit after reload. A period without eligible expenses omits the section.

### Requirement: Activity breakdown

Archant SHALL break the period's activity down by category and side as Sure's `build_transactions_breakdown` does, and SHALL write the same rows by month in the CSV output. An entry whose amount is zero SHALL appear on neither side. Trades SHALL contribute only dividends and interest, under « Autres investissements ».

#### Scenario: A zero-amount entry

- **GIVEN** the period holds a 0.00 card authorisation in its own category
- **WHEN** a member opens the reports page or downloads its CSV
- **THEN** that category appears under neither income nor expenses, and every other row is unchanged.

#### Scenario: Trades in the breakdown

- **GIVEN** the period holds a buy, a sale, a dividend and an interest payment on an investment account counted in cash flow
- **WHEN** a member opens the reports page
- **THEN** « Autres investissements » lists the dividend and the interest under income, and neither the buy nor the sale appears in the breakdown.

### Requirement: Disposals on closed accounts

Archant SHALL read the period's sales for the investment card's realised gains from every investment account included in reports, active or closed, and SHALL show the card when the period holds such a sale, even without an active investment account.

#### Scenario: The only brokerage is closed

- **GIVEN** the household's only brokerage account, included in reports, sold a holding during the period and was closed afterwards
- **WHEN** a member opens the reports page for that period
- **THEN** the investment card shows, with that sale and its realised gain in its tax-treatment group.

#### Scenario: A closed account excluded from reports

- **GIVEN** the period's only sale is on a closed account excluded from reports
- **WHEN** a member opens the reports page
- **THEN** the investment card stays hidden.
