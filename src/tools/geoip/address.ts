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

/** The 16-bit groups of hex text, where a dotted IPv4 tail (`::ffff:1.2.3.4`) counts as its two groups. */
function toGroups(parts: string[]): number[] {
  return parts.flatMap((part) => {
    if (!part.includes('.')) return [parseInt(part, 16)];
    const [a, b, c, d] = part.split('.').map(Number);
    return [(a << 8) | b, (c << 8) | d];
  });
}

/** The eight 16-bit groups of an IPv6 address written with `::` or in full. The address must be valid. */
function ipv6Groups(ip: string): number[] {
  const zone = ip.indexOf('%');
  const address = zone === -1 ? ip : ip.slice(0, zone);
  const [head, tail] = address.split('::');
  const headGroups = head ? toGroups(head.split(':')) : [];
  const tailGroups = tail ? toGroups(tail.split(':')) : [];
  const zeros = Array.from({ length: 8 - headGroups.length - tailGroups.length }, () => 0);
  return [...headGroups, ...zeros, ...tailGroups];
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

/** The IPv4 address an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`, in any spelling) holds, or undefined. */
function mappedIPv4(groups: number[]): string | undefined {
  if (!groups.slice(0, 5).every((group) => group === 0) || groups[5] !== 0xffff) return undefined;
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
}

/** True when the address must not be looked up. The address must already be a valid IPv4 or IPv6 address. */
export function isNonPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return isNonPublicIPv4(ip);
  const groups = ipv6Groups(ip);
  const mapped = mappedIPv4(groups);
  if (mapped !== undefined) return isNonPublicIPv4(mapped);
  return isNonPublicIPv6(groups);
}

/** The address a database is asked for: the IPv4 address of an IPv4-mapped IPv6 address, any other address as it is. */
export function unmappedAddress(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  return mappedIPv4(ipv6Groups(ip)) ?? ip;
}
