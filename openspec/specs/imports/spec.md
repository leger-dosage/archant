# imports

## Purpose

Statement, spreadsheet and archive imports with preview and history.

## Requirements

### Requirement: Statement imports

Archant SHALL preview supported OFX, QIF and CSV statement data before publication and classify duplicates and rejected records.

#### Scenario: Importing a statement twice

- **WHEN** an administrator previews a statement whose transactions were already published
- **THEN** the preview identifies duplicates and publication creates no second copy of those transactions.

### Requirement: CSV mapping

Archant SHALL let an administrator map supported columns and save a mapping. It SHALL surface rejected rows before confirmation.

#### Scenario: Reusing a CSV layout

- **WHEN** the next file uses a previously saved layout
- **THEN** the administrator can reuse its mapping and inspect the preview.

### Requirement: Archive and entity imports

Archant SHALL accept supported Sure exports and CSV imports of accounts, categories, merchants, rules and trades.

#### Scenario: Previewing a Sure archive

- **WHEN** an administrator selects a compatible Sure export
- **THEN** they can inspect the import before writing it to the household.

### Requirement: Import history and revert

Archant SHALL record published imports and let administrators revert eligible batches without removing unrelated ledger changes.

#### Scenario: Reverting out of order

- **WHEN** an administrator reverts an earlier batch after publishing a later one
- **THEN** the ledger retains the later batch's independent changes.

### Requirement: Import statements on narrow screens

Archant SHALL let administrators complete the statement import on narrow screens.

#### Scenario: Import a statement

- **GIVEN** a screen narrower than 768 px
- **WHEN** the administrator opens « Importer un fichier »
- **THEN** `ImportDialog.tsx` shows its steps « Fichier », « Colonnes » and « Aperçu » rather than « Disponible sur ordinateur », as Sure's `app/views/imports/*`, which have no width gate; the column mapping and preview stack or scroll inside the dialog, and the administrator can confirm the import.

### Requirement: Mint amounts follow the transaction type

Archant SHALL read a Mint CSV row's amount as a magnitude and take its direction from `Transaction Type` alone, as Sure's `MintImport` since `cd7a0e43c`: `credit` is an inflow, anything else an outflow. An amount written without a leading zero SHALL read in the chosen number format.

#### Scenario: A signed debit

- **WHEN** an administrator imports a Mint row of `-8.55` typed `debit`
- **THEN** the transaction is an outflow of 8.55, as for `8.55`.

#### Scenario: An amount without its leading zero

- **WHEN** a Mint row reads `-.50` typed `credit`, or `,50` in the `1.234,56` format
- **THEN** the transaction is an inflow of 0.50.

### Requirement: Formula prefix read back once

Archant SHALL strip exactly one leading apostrophe from a CSV cell when apostrophes are followed by `=`, `+`, `-`, `@`, a tab, a carriage return or a newline, the inverse of the export's escape.

#### Scenario: Two names that differ by an apostrophe

- **WHEN** a categories CSV holds `'=SUM(1)` and `''=SUM(1)`
- **THEN** the import creates `=SUM(1)` and `'=SUM(1)`.
