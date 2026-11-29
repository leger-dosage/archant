# Send a PSU address only when it is public

## Why

A bank that requires `Psu-Ip-Address` receives the browser's address as Archant stored it. An instance reached over a LAN or a VPN stores a private address: behind Tailscale, a tailnet address in 100.64.0.0/10. Sure found that HypoVereinsbank answers such an address with `FORMAT_ERROR: PSU IP Address field not valid`, so every balance and transaction read of that bank fails. Sure now sends the header only for a public address (commit `a12a125ff`, #4304).

## What changes

- `psuHeaders` in `packages/api/src/connectors/enable-banking/client.ts` sends `Psu-Ip-Address` only when the stored address is globally reachable, as Sure's `NetworkAddress.public?`: not private, loopback, link-local, unspecified, carrier-grade NAT, benchmarking, documentation, multicast, broadcast or any other IANA special-purpose range that is not globally reachable, and not unparseable. An IPv6 address that carries an IPv4 one (IPv4-mapped, IPv4-translated, IPv4-compatible, NAT64, 6to4) is judged as that IPv4 address.
- The address is still stored and cleared as before: filtering where the header is built also covers rows already stored, as in Sure.

## Capabilities

### New capabilities

### Modified capabilities

- `bank-sync`

## Impact

`packages/api/src/connectors/enable-banking/client.ts`, a new `packages/api/src/lib/network-address.ts`, their specs, the sync and bank connection specs that send an address, `docs/security-model.md`, `docs/architecture.md` and `docs/sure-parity.md`.
