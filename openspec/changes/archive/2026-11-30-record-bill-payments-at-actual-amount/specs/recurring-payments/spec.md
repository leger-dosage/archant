## ADDED Requirements

### Requirement: Record a payment at its actual amount

Archant SHALL record a payment linked to a transaction at the transaction's amount when it is the occurrence's only payment, the transaction pays nothing else, and the amount is within the bill's tolerance band. The band SHALL be the larger of 7.5 % and the tolerance the bill learned, never past 25 %, and the same band SHALL decide matching, this amount and whether a single payment pays the occurrence. Payments of an ended bill SHALL not count against their transaction.

#### Scenario: A single payment inside the band

- **WHEN** a 46,80 € transaction pays a 40,00 € occurrence that the bill's learned tolerance covers and that nothing else pays
- **THEN** the payment is 46,80 € and the occurrence is paid.

#### Scenario: A partial or accumulated payment

- **WHEN** the occurrence already has a confirmed payment, or the transaction already pays another occurrence, or the amount is outside the band
- **THEN** the payment is bounded by what the occurrence still needs and what the transaction has left.

#### Scenario: A manual attach that teaches the band

- **WHEN** the owner attaches, without typing an amount, a transaction 8 % above the expected amount as the occurrence's only payment
- **THEN** the bill learns a tolerance of 8,0 % rounded up and the payment is the whole transaction.
- **AND** an amount the owner typed is kept as typed.

#### Scenario: A transaction that paid an ended bill

- **WHEN** the owner ends a detected bill and attaches one of its transactions to another bill
- **THEN** the transaction's whole amount is available and it is offered among the candidates.
- **AND** a transaction an active bill already spent is still refused.
