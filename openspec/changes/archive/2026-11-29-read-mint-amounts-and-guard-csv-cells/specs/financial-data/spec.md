## ADDED Requirements

### Requirement: Spreadsheet-safe export cells

Archant SHALL prefix with an apostrophe each CSV text cell of the export and the reports CSV that a spreadsheet would run as a formula, including one already starting with apostrophes before the trigger, and leave a plain signed number as written, as Sure's `CsvSanitizer` since `402ae5b62`. Every cell SHALL be quoted. `all.ndjson` SHALL keep the text exact.

#### Scenario: Names that differ by an apostrophe

- **WHEN** the household has categories `=SUM(1)` and `'=SUM(1)`
- **THEN** `categories.csv` writes `'=SUM(1)` and `''=SUM(1)`, and `all.ndjson` writes both names as they are.

#### Scenario: A separator inside a name

- **WHEN** a category is named `Food;=1+1`
- **THEN** `categories.csv` writes it quoted, so a spreadsheet splitting on `;` keeps it in one cell.
