## Why

Sure changed how its Bills overview counts and lists bills after the commit Archant last compared against (`00dd977fb`). Four of those commits apply to Archant's Bills page, which still follows the older behaviour:

- `1a166684a` (#4106) dates a snoozed bill by its snoozed date in the month's rows and the paid total.
- `69f2d485c` (#4562) counts « next 7 days » across the month's end, from today through the next six days.
- `5accbf24b` (#4581) keeps ended series out of the default all-bills list, labelled « Current bills », points the empty state at the ended filter, and keeps only non-ended subscriptions in the price-change list.
- `bd169ff35` (#3675) keeps detected income out of the Bills suggestion strip and reviews it in Settings › Recurring under income wording.

## What Changes

- `billsOverview` files open and paid occurrences into « Ce mois-ci » and « Après ce mois-ci » by their effective due date, the snoozed one when later, in its query too.
- « À payer sous 7 jours » sums every open, not overdue, occurrence of an active bill due from today through six days on, next month's included, and names its last day.
- `allBills` leaves ended series out unless the « Terminée » filter asks for them; the default option reads « Factures en cours »; an empty list hiding only ended series says so and links to that filter.
- The subscription rollup's price changes keep the subscriptions the member can read that have not ended.
- Bills offers only suggested bills; Settings › Recurring shows suggested income apart, with « Ajouter le revenu » and « Ce n'est pas un revenu ».

## Capabilities

### Modified Capabilities

- `recurring-payments`: the Bills overview's month, totals and suggestions, and the all-bills list.

## Impact

`packages/api/src/services/recurring/bill-overview.ts`, `all-bills.ts`, their specs, the Bills page, `AllBills.tsx`, `RecurringSuggestions.tsx`, Settings › Recurring, both locale files and `docs/sure-parity.md`. No migration.
