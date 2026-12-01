# Tasks

## 1. Tests first

- [x] 1.1 `packages/api/src/lib/network-address.spec.ts` covers every non-public IPv4 and IPv6 range, each embedding, a zone index, unreadable input and public addresses of both families.
- [x] 1.2 `psuHeaders` in `client.spec.ts` sends no header for a private, CGNAT or documentation address, and sends a public one; the sync and bank connection specs that expect a sent address use a public one.

## 2. Implementation

- [x] 2.1 Add `isPublicAddress` in `packages/api/src/lib/network-address.ts`.
- [x] 2.2 `psuHeaders` sends `Psu-Ip-Address` only when `isPublicAddress` holds.

## 3. Documentation

- [x] 3.1 `docs/security-model.md`, `docs/architecture.md` and `docs/sure-parity.md` say only a public address is sent; `docs/sure-parity.md` cites Sure's `a12a125ff`.
- [x] 3.2 Run the verification gate of `AGENTS.md`.
