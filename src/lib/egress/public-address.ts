/**
 * Which resolved addresses the egress proxy may dial. An address is global unless it lies in a range that is private,
 * loopback, link-local, shared, documentation, reserved or multicast. The IPv4 ranges follow the networks that Python's
 * ipaddress module reports as not global. The IPv6 list also refuses every prefix that carries an IPv4 address
 * (mapped, NAT64, 6to4, Teredo), so a refused range never reaches a private host through a gateway.
 */

import { BlockList, isIP } from 'net';

const NOT_GLOBAL_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const NOT_GLOBAL_IPV6: ReadonlyArray<readonly [string, number]> = [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

const blockedIpv4 = new BlockList();
const blockedIpv6 = new BlockList();
for (const [network, prefix] of NOT_GLOBAL_IPV4) blockedIpv4.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of NOT_GLOBAL_IPV6) blockedIpv6.addSubnet(network, prefix, 'ipv6');

/** True for a literal IPv4 or IPv6 address outside every non-global range. Anything else is not global. */
export function isGlobalAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blockedIpv4.check(address, 'ipv4');
    case 6:
      return !blockedIpv6.check(address, 'ipv6');
    default:
      return false;
  }
}
