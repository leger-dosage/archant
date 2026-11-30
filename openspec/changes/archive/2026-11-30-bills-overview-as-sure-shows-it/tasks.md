## 1. Overview

- [x] 1.1 Add `bill-overview.spec.ts` cases: a bill snoozed into next month, paid this month or next; the seven-day window across the month's end with a second occurrence of one series; overdue rows left out of it.
- [x] 1.2 Read the effective due date in `billsOverview`'s query, split and paid filter; compute `dueSoon` and `dueSoonUntil` as Sure's.
- [x] 1.3 Show the window's last day under « À payer sous 7 jours ».

## 2. All bills

- [x] 2.1 Add `all-bills.spec.ts` cases: ended series hidden by default and by payment filters, shown by « Terminée », `endedHidden`, and the rollup's price changes limited to non-ended subscriptions in scope.
- [x] 2.2 Implement them in `allBills` and `subscriptionRollup`; « Factures en cours » and the empty state's link in `AllBills.tsx`.

## 3. Suggestions

- [x] 3.1 Offer only bill suggestions on Bills; show income suggestions apart in Settings › Recurring with income wording.

## 4. Delivery

- [x] 4.1 Update the browser journeys the change touches, both locale files and `docs/sure-parity.md`; run the verification gate; capture the changed screens in both languages; sync and archive the change.
