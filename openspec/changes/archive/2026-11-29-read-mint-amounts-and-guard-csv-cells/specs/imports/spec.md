## ADDED Requirements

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
