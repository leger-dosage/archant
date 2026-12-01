# transfers

## Purpose

Record internal transfers and confirm suggestions from the transfer matcher.

## Requirements

### Requirement: Manual transfers

Archant SHALL let an administrator link opposite transactions or create both sides of a transfer between accounts.

#### Scenario: Viewing a linked transfer

- **WHEN** a member opens either side of a transfer
- **THEN** the transfer shows both accounts and the paired amounts.

### Requirement: Suggested transfers

Archant SHALL suggest eligible matches without confirming them for the administrator, and SHALL count a suggestion nowhere as a transfer until it is confirmed.

#### Scenario: Confirming a match

- **WHEN** the administrator accepts a suggested pair
- **THEN** both entries represent a single internal transfer and leave income and expense totals.
- **AND** each side stops being one-time, and a contribution's outflow without a category takes « Contributions aux investissements ».

#### Scenario: A suggestion counts as its two lines

- **GIVEN** a pending transfer between two lines
- **WHEN** budgets, reports, the dashboard, the list's totals and filters, rules, recurring detection, the export or an assistant read them
- **THEN** each line counts, filters and classifies as the standard transaction it was, with its own category, as Sure's `d55eac220`.
- **AND** the list still offers « Confirmer la correspondance » and « Rejeter la correspondance » on both rows.
- **AND** the inflow of a proposed loan payment or contribution still shows its outflow's category, read-only, as Sure's status-blind `category_set_on_transfer_outflow?`.

#### Scenario: Confirming gives what a transfer takes

- **GIVEN** a pending contribution whose outflow has no category and is flagged one-time
- **WHEN** the administrator confirms it
- **THEN** its outflow takes « Contributions aux investissements » and neither side stays one-time, as Sure's `Transfer#confirm!`.

#### Scenario: Rejecting a suggestion

- **WHEN** the administrator rejects or dissociates a pending transfer
- **THEN** neither line changes: a one-time flag or a category set on it stays.

#### Scenario: A rule settles the pair

- **GIVEN** a rule expecting a line's other side in an account
- **WHEN** the matcher pairs the line with a candidate in that account
- **THEN** the transfer is written confirmed, as Sure's « set as transfer » rule confirms the transfer it makes.

#### Scenario: Someone can resolve every suggestion

- **GIVEN** two accounts that no member who is not a guest can both edit
- **WHEN** the matcher runs
- **THEN** it proposes no pair between them, as Sure's `2c700c0f9`.
- **AND** the picker lists only counterparts in accounts the member can edit.

#### Scenario: Transfers older than statuses stay confirmed

- **GIVEN** a database upgraded from before migration 0065, which gave every transfer then existing `pending`, hand-paired ones included
- **WHEN** migration 0118 runs
- **THEN** every pending transfer created before 0065 was written is confirmed, and its sides take what confirming gives: neither stays one-time, and a contribution's outflow without a category takes « Contributions aux investissements », created in the household's language when missing.
- **AND** a transfer created after that moment keeps its status, so a proposal still waits for review.

### Requirement: Split lines that are transfer sides

Archant SHALL keep a split whole while one of its lines is a side of a confirmed transfer.

#### Scenario: Changing a split with a transferred line

- **GIVEN** a split one of whose lines is a side of a confirmed transfer
- **WHEN** a member unsplits it, replaces its lines or deletes its parent, on its own or through an assistant
- **THEN** Archant refuses with `SPLIT_PART_TRANSFERRED` and writes nothing, as Sure's `bc0718059`.
- **AND** a bulk deletion deletes the other selected rows and skips that split, saying how many it skipped.
- **AND** a pending transfer on a line does not block: it goes with the line.
