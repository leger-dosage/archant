# Design

## Where the filter sits

Sure filters in `build_psu_headers`, the one place the address leaves the server, and keeps both writes of `last_psu_ip` and its daily cleanup unchanged. Archant does the same in `psuHeaders`: rows stored before this change are covered without a migration, and the storage contract in `AGENTS.md` stays as it is.

## How an address is judged

`isPublicAddress` in `packages/api/src/lib/network-address.ts` answers it with one `net.BlockList` from Node, no dependency. It holds IANA's special-purpose IPv4 ranges that are not globally reachable, the IPv6 ones, and each IPv4 range again under every IPv6 prefix that embeds an IPv4 address (`::ffff:0:0/96`, `::ffff:0:0:0/96`, `::/96`, `64:ff9b::/96`, `2002::/16`), so an embedded address is judged as Sure's `embedded_ipv4` judges it without parsing IPv6 by hand. The ranges are Sure's: Ruby's `private?`, `loopback?` and `link_local?` plus `NetworkAddress::NON_PUBLIC_NETWORKS`. An IPv6 zone index (`fe80::1%eth0`) is dropped before the check, as Ruby's `IPAddr` reads it; on IPv4 it makes the address unreadable, as in Ruby. A bracketed IPv6 address or a CIDR network, which Ruby's `IPAddr` reads and `node:net` does not, counts as unreadable and is not sent: the stored address comes from the TCP peer or `X-Forwarded-For`, which carry neither form.
