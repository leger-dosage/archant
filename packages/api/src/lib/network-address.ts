import { BlockList, isIP } from "node:net";

type Subnet = readonly [address: string, prefix: number];

/**
 * IANA's special-purpose IPv4 ranges that are not globally reachable, as
 * Sure's `NetworkAddress.public?` reads them: Ruby's `private?`,
 * `loopback?` and `link_local?`, then its `NON_PUBLIC_NETWORKS`.
 */
const IPV4_RANGES: readonly Subnet[] = [
	["10.0.0.0", 8],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["0.0.0.0", 8],
	// Carrier-grade NAT, which Tailscale hands its devices.
	["100.64.0.0", 10],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	// Benchmarking, which a VPN can assign.
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
];

const IPV6_RANGES: readonly Subnet[] = [
	["fc00::", 7],
	["::1", 128],
	["fe80::", 10],
	["::", 128],
	["64:ff9b:1::", 48],
	["100::", 64],
	["2001:2::", 48],
	["2001:db8::", 32],
	["ff00::", 8],
];

/**
 * IPv6 prefixes whose last 32 bits are an IPv4 address: IPv4-mapped,
 * IPv4-translated, IPv4-compatible and NAT64. Such an address reaches the
 * IPv4 one it carries, so it is judged as that address.
 */
const IPV4_EMBEDDING_PREFIXES = ["::ffff:", "::ffff:0:", "::", "64:ff9b::"];

/** 6to4 carries its IPv4 address in bits 16 to 47, right after `2002::/16`. */
function sixToFour(address: string): string {
	const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);

	return `2002:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}::`;
}

const NON_PUBLIC = new BlockList();

for (const [address, prefix] of IPV4_RANGES) {
	NON_PUBLIC.addSubnet(address, prefix, "ipv4");

	for (const embedding of IPV4_EMBEDDING_PREFIXES) {
		NON_PUBLIC.addSubnet(`${embedding}${address}`, 96 + prefix, "ipv6");
	}

	NON_PUBLIC.addSubnet(sixToFour(address), 16 + prefix, "ipv6");
}

for (const [address, prefix] of IPV6_RANGES) {
	NON_PUBLIC.addSubnet(address, prefix, "ipv6");
}

/**
 * Whether `address` is globally reachable, Sure's `NetworkAddress.public?`.
 * Anything unreadable is not. An IPv6 zone index names an interface of this
 * machine, never part of the address; Ruby's `IPAddr` refuses one on IPv4.
 */
export function isPublicAddress(address: string): boolean {
	const bare = address.includes(":") ? address.replace(/%.*$/, "") : address;
	const family = isIP(bare);

	if (family === 0) {
		return false;
	}

	return !NON_PUBLIC.check(bare, family === 4 ? "ipv4" : "ipv6");
}
