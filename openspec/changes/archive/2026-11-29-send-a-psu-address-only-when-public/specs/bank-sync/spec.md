## ADDED Requirements

### Requirement: The browser's address on bank data calls

Archant SHALL send a bank that requires the `Psu-Ip-Address` header alone the browser's stored address only when that address is globally reachable, and no PSU header otherwise.

#### Scenario: A private or special-purpose address is stored

- **WHEN** a sync reads a bank that requires `Psu-Ip-Address` alone and the stored address is private, loopback, link-local, carrier-grade NAT, another special-purpose range, an IPv6 address embedding one of these, or unreadable
- **THEN** its balance and transaction calls carry no `Psu-Ip-Address` header.

#### Scenario: A public address is stored

- **WHEN** a sync reads a bank that requires `Psu-Ip-Address` alone and the stored address is public, IPv4 or IPv6
- **THEN** its balance and transaction calls carry that address as `Psu-Ip-Address`.
