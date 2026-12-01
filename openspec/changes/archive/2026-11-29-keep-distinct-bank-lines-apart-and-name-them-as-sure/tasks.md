## 1. Distinct references

- [x] 1.1 Test and change `withoutRepeats` and `contentKey` in `client.ts` to Sure's `distinct_booked_reference?` grouping.
- [x] 1.2 Test and change `groupLines` in `ingest.ts` so a line dropped by an earlier sync comes back once, in either order, and a re-issued reference alone still finds its entry.

## 2. Names and merchants

- [x] 2.1 Test and change `labelOf` to Sure's `descriptive_remittance_name` order, « payee - description ».
- [x] 2.2 Skip the holder, the line's own side, in known-merchant matching, the merchant candidate and the payee.
- [x] 2.3 Test that `keyLabelOf` and a re-read line's keys stay unchanged.

## 3. Delivery

- [x] 3.1 Update the « Label » and « Key for deduplication » rows of `docs/sure-parity.md`, run the verification gate, sync and archive the change.
