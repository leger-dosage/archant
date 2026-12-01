import { describe, expect, it } from "vitest";

import { isPublicAddress } from "./network-address.ts";

describe("isPublicAddress", () => {
	it.each([
		["10.1.2.3", "private"],
		["172.16.5.4", "private"],
		["172.31.255.255", "private"],
		["192.168.1.10", "private"],
		["127.0.0.1", "loopback"],
		["169.254.10.20", "link-local"],
		["0.0.0.0", "unspecified"],
		["100.64.0.1", "carrier-grade NAT"],
		["100.101.102.103", "a Tailscale address"],
		["100.127.255.255", "carrier-grade NAT"],
		["192.0.0.8", "IETF protocol assignments"],
		["192.0.2.1", "documentation"],
		["198.18.0.1", "benchmarking"],
		["198.19.255.255", "benchmarking"],
		["198.51.100.7", "documentation"],
		["203.0.113.7", "documentation"],
		["224.0.0.1", "multicast"],
		["240.0.0.1", "reserved"],
		["255.255.255.255", "broadcast"],
		["::1", "IPv6 loopback"],
		["::", "IPv6 unspecified"],
		["fd7a:115c:a1e0::1", "a Tailscale IPv6 address"],
		["fc00::1", "unique local"],
		["fe80::1", "IPv6 link-local"],
		["fe80::1%eth0", "IPv6 link-local with a zone index"],
		["2001:db8::1", "IPv6 documentation"],
		["100::1", "discard-only"],
		["2001:2::1", "IPv6 benchmarking"],
		["64:ff9b:1::1", "local-use NAT64"],
		["ff02::1", "IPv6 multicast"],
		["::ffff:10.0.0.1", "a private IPv4-mapped address"],
		["::ffff:100.64.0.1", "a carrier-grade NAT IPv4-mapped address"],
		["::ffff:0:192.168.1.1", "a private IPv4-translated address"],
		["::10.0.0.1", "a private IPv4-compatible address"],
		["64:ff9b::a00:1", "a private NAT64 address"],
		["64:ff9b::127.0.0.1", "a loopback NAT64 address"],
		["2002:c0a8:101::1", "a private 6to4 address"],
		["2002:6440:1::1", "a carrier-grade NAT 6to4 address"],
		["", "empty"],
		["not an address", "unreadable"],
		["10.0.0.0/8", "a network"],
		["300.1.1.1", "out of range"],
		["8.8.8.8%eth0", "IPv4 with a zone index"],
	])("refuses %s, %s", (address) => {
		expect(isPublicAddress(address)).toBe(false);
	});

	it.each([
		["8.8.8.8", "IPv4"],
		["100.63.255.255", "just below carrier-grade NAT"],
		["100.128.0.0", "just above carrier-grade NAT"],
		["172.32.0.1", "just above the 172.16 private range"],
		["2001:4860:4860::8888", "IPv6"],
		["2a01:cb00::1", "IPv6"],
		["::ffff:8.8.8.8", "a public IPv4-mapped address"],
		["64:ff9b::808:808", "a public NAT64 address"],
		["2002:808:808::1", "a public 6to4 address"],
	])("accepts %s, %s", (address) => {
		expect(isPublicAddress(address)).toBe(true);
	});
});
