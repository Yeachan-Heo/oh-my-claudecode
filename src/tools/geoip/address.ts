/**
 * Address rules of ip_lookup. An address that is private, loopback, link-local, shared, multicast or reserved is never
 * in a public geolocation database, so the tool answers not-found for it without a lookup.
 */
import { isIP } from 'node:net';

function isNonPublicIPv4(ip: string): boolean {
  const [first, second] = ip.split('.').map(Number);
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first >= 224
  );
}

/** The eight 16-bit groups of an IPv6 address written with `::` or in full. The address must be valid. */
function ipv6Groups(ip: string): number[] {
  const [head, tail] = ip.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const zeros = Array.from({ length: 8 - headGroups.length - tailGroups.length }, () => '0');
  return [...headGroups, ...zeros, ...tailGroups].map((group) => parseInt(group, 16));
}

function isNonPublicIPv6(groups: number[]): boolean {
  const unspecifiedOrLoopback = groups.slice(0, 7).every((group) => group === 0) && groups[7] <= 1;
  const first = groups[0];
  return (
    unspecifiedOrLoopback ||
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

/** True when the address must not be looked up. The address must already be a valid IPv4 or IPv6 address. */
export function isNonPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isNonPublicIPv4(ip);
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (dotted) return isNonPublicIPv4(dotted[1]);
  const groups = ipv6Groups(ip);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isNonPublicIPv4(
      [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.'),
    );
  }
  return isNonPublicIPv6(groups);
}
