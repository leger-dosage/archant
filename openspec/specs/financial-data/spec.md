# financial-data

## Purpose

Household export, financial reset and sample data.

## Requirements

### Requirement: Export archive

Archant SHALL let administrators download a ZIP of the household's financial data in Sure's export format, including attachment data and checksums.

#### Scenario: Exporting the household

- **WHEN** an administrator requests an export
- **THEN** the downloaded archive contains the financial records and the exported receipt files.

### Requirement: Financial data reset

Archant SHALL let administrators clear financial data after confirmation and optionally load a fictional household.

#### Scenario: Loading sample data

- **WHEN** an administrator confirms a reset with sample data
- **THEN** the old financial data is cleared and the sample household is seeded in the household's data language.

### Requirement: Spreadsheet-safe export cells

Archant SHALL prefix with an apostrophe each CSV text cell of the export and the reports CSV that a spreadsheet would run as a formula, including one already starting with apostrophes before the trigger, and leave a plain signed number as written, as Sure's `CsvSanitizer` since `402ae5b62`. Every cell SHALL be quoted. `all.ndjson` SHALL keep the text exact.

#### Scenario: Names that differ by an apostrophe

- **WHEN** the household has categories `=SUM(1)` and `'=SUM(1)`
- **THEN** `categories.csv` writes `'=SUM(1)` and `''=SUM(1)`, and `all.ndjson` writes both names as they are.

#### Scenario: A separator inside a name

- **WHEN** a category is named `Food;=1+1`
- **THEN** `categories.csv` writes it quoted, so a spreadsheet splitting on `;` keeps it in one cell.
