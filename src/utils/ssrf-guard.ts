/**
 * SSRF Guard - URL validation to prevent Server-Side Request Forgery
 *
 * Validates URLs to ensure they don't point to:
 * - Private IP ranges (10.x.x.x, 172.16-31.x.x, 192.168.x.x)
 * - Loopback (127.x.x.x, localhost)
 * - Link-local (169.254.x.x)
 * - Multicast (224-239.x.x.x)
 * - Reserved/documentations ranges
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface SSRFValidationResult {
  allowed: boolean;
  reason?: string;
}

// Private/internal IP patterns
const BLOCKED_HOST_PATTERNS = [
  // Exact matches
  /^localhost$/i,
  /^127\.[0-9]+\.[0-9]+\.[0-9]+$/, // Loopback
  /^10\.[0-9]+\.[0-9]+\.[0-9]+$/, // Class A private
  /^172\.(1[6-9]|2[0-9]|3[0-1])\.[0-9]+\.[0-9]+$/, // Class B private
  /^192\.168\.[0-9]+\.[0-9]+$/, // Class C private
  /^169\.254\.[0-9]+\.[0-9]+$/, // Link-local
  /^(0|22[4-9]|23[0-9])\.[0-9]+\.[0-9]+\.[0-9]+$/, // Multicast, reserved
  /^\[?::1\]?$/, // IPv6 loopback
  /^\[?f[cd][0-9a-f]{2}:/i, // IPv6 unique local FC00::/7 (RFC 4193)
  /^\[?fe[89ab][0-9a-f]:/i, // IPv6 link-local FE80::/10 (RFC 4291)
  /^\[?::\]?$/, // IPv6 unspecified
  /^\[?ff[0-9a-f]{2}:/i, // IPv6 multicast FF00::/8
  /^\[?::ffff:/i, // IPv6-mapped IPv4 (all private ranges accessible via this prefix)
  /^\[?0{0,4}:{0,2}ffff:/i, // IPv6-mapped IPv4 expanded forms
];

// Non-public address ranges for resolved addresses. The name patterns above miss several of them (CGNAT, the
// documentation and benchmark ranges, 240.0.0.0/4, NAT64, 6to4 and the IPv4-compatible and IPv4-mapped prefixes).
// IPv6 addresses that embed an IPv4 address are refused as a whole prefix, so the embedded address is not read.
const NON_PUBLIC_IPV4_RANGES: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT, includes 100.100.100.200 (cloud metadata on some providers)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];
const NON_PUBLIC_IPV6_RANGES: ReadonlyArray<[string, number]> = [
  ['::', 96], // IPv4-compatible, includes ::
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // NAT64 local-use (RFC 8215)
  ['100::', 64], // discard
  ['2001::', 32], // Teredo, embeds an IPv4 address
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation, RFC 9637
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
];
/** The dotted IPv4 text as a number, for a value that isIP has already accepted as IPv4. */
function ipv4ToNumber(address: string): number {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

/**
 * The eight 16-bit groups of an IPv6 address, or null when the text is not one. An embedded dotted IPv4 tail is
 * converted to its two groups first.
 */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const value = ipv4ToNumber(tail[1]);
    const high = Math.floor(value / 65536).toString(16);
    const low = (value % 65536).toString(16);
    text = `${text.slice(0, text.length - tail[1].length)}${high}:${low}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const parts = [...head, ...new Array<string>(fill).fill('0'), ...rest];
  if (parts.length !== 8) return null;
  return parts.map((part) => Number.parseInt(part, 16));
}

const NON_PUBLIC_IPV4 = NON_PUBLIC_IPV4_RANGES.map(([network, prefix]) => ({
  base: ipv4ToNumber(network),
  size: 2 ** (32 - prefix),
}));
const NON_PUBLIC_IPV6 = NON_PUBLIC_IPV6_RANGES.map(([network, prefix]) => ({
  base: ipv6Groups(network) ?? [],
  prefix,
}));

function inIpv6Range(groups: number[], base: number[], prefix: number): boolean {
  let remaining = prefix;
  for (let index = 0; index < 8 && remaining > 0; index += 1) {
    const bits = Math.min(16, remaining);
    const size = 2 ** (16 - bits);
    if (Math.floor(groups[index] / size) !== Math.floor(base[index] / size)) return false;
    remaining -= bits;
  }
  return true;
}

/** True for an address outside the public internet, or for a value that is not an IP address at all. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4ToNumber(address);
    return NON_PUBLIC_IPV4.some((range) => Math.floor(value / range.size) === Math.floor(range.base / range.size));
  }
  if (family === 6) {
    const groups = ipv6Groups(address);
    if (!groups) return true;
    return NON_PUBLIC_IPV6.some((range) => inIpv6Range(groups, range.base, range.prefix));
  }
  return true;
}

// Blocked URL schemes
const ALLOWED_SCHEMES = ['https:', 'http:'];

// Paths that could access cloud metadata
const DANGEROUS_PATHS = [
  '/metadata',
  '/meta-data',
  '/latest/meta-data',
  '/computeMetadata',
];

/**
 * Validate a URL to prevent SSRF attacks
 * @param urlString The URL to validate
 * @returns SSRFValidationResult indicating if URL is safe
 */
export function validateUrlForSSRF(urlString: string): SSRFValidationResult {
  if (!urlString || typeof urlString !== 'string') {
    return { allowed: false, reason: 'URL is empty or invalid' };
  }

  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { allowed: false, reason: 'Invalid URL format' };
  }

  // Only allow http/https
  if (!ALLOWED_SCHEMES.includes(parsed.protocol)) {
    return { allowed: false, reason: `Protocol '${parsed.protocol}' is not allowed` };
  }

  // Get hostname (remove port if present)
  const hostname = parsed.hostname.toLowerCase();

  // Check against blocked patterns
  for (const pattern of BLOCKED_HOST_PATTERNS) {
    if (pattern.test(hostname)) {
      return {
        allowed: false,
        reason: `Hostname '${hostname}' resolves to a blocked internal/private address`,
      };
    }
  }

  if (/^0x[0-9a-f]+$/i.test(hostname)) {
    return {
      allowed: false,
      reason: `Hostname '${hostname}' looks like a hex-encoded IP address`,
    };
  }

  // Block pure decimal IP notation (e.g., 2130706433 = 127.0.0.1)
  if (/^\d+$/.test(hostname) && hostname.length > 3) {
    return {
      allowed: false,
      reason: `Hostname '${hostname}' looks like a decimal-encoded IP address`,
    };
  }

  // Block octal IP notation (segments starting with 0, e.g., 0177.0.0.1 = 127.0.0.1)
  if (/^0\d+\./.test(hostname)) {
    return {
      allowed: false,
      reason: `Hostname '${hostname}' looks like an octal-encoded IP address`,
    };
  }

  // Block URLs with credentials (user:pass@host)
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'URLs with embedded credentials are not allowed' };
  }

  // Block specific dangerous paths that could access cloud metadata
  const pathLower = parsed.pathname.toLowerCase();
  for (const dangerous of DANGEROUS_PATHS) {
    if (pathLower.startsWith(dangerous)) {
      return {
        allowed: false,
        reason: `Path '${parsed.pathname}' is blocked (cloud metadata access)`,
      };
    }
  }

  return { allowed: true };
}

export interface AnthropicBaseUrlOptions {
  /**
   * A single loopback port that may be used as ANTHROPIC_BASE_URL (for example a
   * local forwarding proxy started by the user). Integer 1-65535.
   */
  allowLoopbackPort?: number;
}

/**
 * True when the URL is exactly http://127.0.0.1:<port> or http://localhost:<port> with the
 * given port, no credentials and no cloud metadata path. Nothing else qualifies.
 */
export function isAllowedLoopbackProxyUrl(urlString: string, port: number | undefined): boolean {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') return false;
  if ((parsed.port || '80') !== String(port)) return false; // protocol is http here: an empty port is the default 80
  if (parsed.username || parsed.password) return false;
  const pathLower = parsed.pathname.toLowerCase();
  return !DANGEROUS_PATHS.some((dangerous) => pathLower.startsWith(dangerous));
}

/**
 * Validate ANTHROPIC_BASE_URL for safe usage
 * This is a convenience function that also enforces HTTPS preference.
 *
 * With `options.allowLoopbackPort` a plain-HTTP loopback address on exactly that port is
 * accepted (and not warned about); every other input is validated as without the option.
 */
export function validateAnthropicBaseUrl(
  urlString: string,
  options?: AnthropicBaseUrlOptions,
): SSRFValidationResult {
  if (isAllowedLoopbackProxyUrl(urlString, options?.allowLoopbackPort)) {
    return { allowed: true };
  }
  const result = validateUrlForSSRF(urlString);
  if (!result.allowed) {
    return result;
  }

  // Prefer HTTPS but don't block HTTP for local development
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { allowed: false, reason: 'Invalid URL' };
  }

  // Log warning for HTTP (non-HTTPS) in production contexts
  if (parsed.protocol === 'http:') {
    console.warn('[SSRF Guard] Warning: Using HTTP instead of HTTPS for ANTHROPIC_BASE_URL');
  }

  return { allowed: true };
}

export interface ServiceUrlOptions {
  /** Accept plain http:// only when the host is localhost, 127.0.0.1 or ::1. */
  allowLoopbackHttp?: boolean;
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Validate the base URL of a service the operator configures (for example a memory server). https:// is accepted for
 * any host. http:// is accepted only for a loopback host, and only with `allowLoopbackHttp`. Other schemes are refused.
 */
export function validateServiceUrl(urlString: string, options: ServiceUrlOptions = {}): SSRFValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { allowed: false, reason: 'is not a valid URL' };
  }
  if (parsed.protocol === 'https:') return { allowed: true };
  if (parsed.protocol !== 'http:') {
    return { allowed: false, reason: 'must start with https:// (or http:// for a loopback host)' };
  }
  if (options.allowLoopbackHttp && LOOPBACK_HOSTS.includes(parsed.hostname)) return { allowed: true };
  return { allowed: false, reason: 'must use https:// unless the host is localhost, 127.0.0.1 or ::1' };
}

/** Resolves a host name to the addresses it currently maps to. */
export type AddressResolver = (hostname: string) => Promise<string[]>;

export interface PublicHttpUrlResult {
  allowed: boolean;
  reason?: string;
  /** Addresses checked after name resolution (the IP literal itself for an IP host). */
  addresses: string[];
}

/** How long a name lookup may take before the guard gives up. dns.lookup has no timeout of its own. */
const DNS_LOOKUP_TIMEOUT_MS = 5_000;

async function resolveHostnameAddresses(hostname: string): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`lookup of ${hostname} took longer than ${DNS_LOOKUP_TIMEOUT_MS} ms`)),
      DNS_LOOKUP_TIMEOUT_MS,
    );
  });
  try {
    const records = await Promise.race([lookup(hostname, { all: true, verbatim: true }), timedOut]);
    return records.map((record) => record.address);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stronger than validateUrlForSSRF: the name-level check runs first, then every
 * address the host name resolves to must pass the blocked-address patterns and the
 * non-public address ranges. Use it before connecting to a URL the caller did not write itself.
 *
 * This is a check at one moment. The caller must connect to the returned addresses (a pinned lookup, not a second
 * resolution of the name), and must run the same check on every redirect target. A name can resolve to other
 * addresses between this check and the connection.
 */
export async function validatePublicHttpUrl(
  urlString: string,
  options: { resolver?: AddressResolver } = {},
): Promise<PublicHttpUrlResult> {
  const named = validateUrlForSSRF(urlString);
  if (!named.allowed) {
    return { allowed: false, reason: named.reason, addresses: [] };
  }

  const hostname = new URL(urlString).hostname.replace(/^\[(.*)\]$/, '$1');
  let addresses: string[];
  if (isIP(hostname) !== 0) {
    addresses = [hostname];
  } else {
    try {
      addresses = await (options.resolver ?? resolveHostnameAddresses)(hostname);
    } catch {
      return { allowed: false, reason: `Hostname '${hostname}' could not be resolved`, addresses: [] };
    }
  }

  if (addresses.length === 0) {
    return { allowed: false, reason: `Hostname '${hostname}' could not be resolved`, addresses };
  }
  for (const address of addresses) {
    if (BLOCKED_HOST_PATTERNS.some((pattern) => pattern.test(address)) || isNonPublicAddress(address)) {
      return {
        allowed: false,
        reason: `Hostname '${hostname}' resolves to a blocked internal/private address`,
        addresses,
      };
    }
  }
  return { allowed: true, addresses };
}

export type PinnedResolution =
  | { allowed: true; address: string; family: 4 | 6 }
  | { allowed: false; reason: string };

// Blocked IPv4 networks as [network, prefix length]: this network, private, shared (100.64.0.0/10), loopback, link-local
// (cloud metadata), private, IETF protocol assignments, private, benchmarking, multicast, reserved and broadcast.
const BLOCKED_IPV4_NETWORKS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function isBlockedIPv4(address: string): boolean {
  const value = ipv4ToNumber(address);
  return BLOCKED_IPV4_NETWORKS.some(([network, bits]) => {
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((ipv4ToNumber(network) & mask) >>> 0);
  });
}

/**
 * True when an address (IPv4 or IPv6, as text) is not a public address a request may reach: loopback, private, link-local,
 * shared (100.64.0.0/10), multicast, reserved, or an IPv6 address outside 2000::/3. An IPv6 address that embeds an IPv4 address
 * (mapped, NAT64, 6to4) is judged by that IPv4 address. Text that is not an IP address is blocked.
 */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIPv4(address);
  if (family !== 6) return true;
  const groups = ipv6Groups(address);
  if (groups === null) return true;
  const embeddedBlocked = (high: number, low: number) => isBlockedIPv4(`${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`);
  const zeroTo = (end: number) => groups.slice(0, end).every((group) => group === 0);
  if (zeroTo(5) && groups[5] === 0xffff) return embeddedBlocked(groups[6], groups[7]); // ::ffff:a.b.c.d
  if (zeroTo(6)) return true; // ::, ::1 and the deprecated IPv4-compatible ::/96
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return embeddedBlocked(groups[6], groups[7]); // 64:ff9b::/96
  if (groups[0] === 0x2002) return embeddedBlocked(groups[1], groups[2]); // 2002::/16 (6to4)
  if ((groups[0] & 0xe000) !== 0x2000) return true; // outside the global unicast range 2000::/3
  return groups[0] === 0x2001 && groups[1] === 0; // Teredo 2001::/32
}

/**
 * Validates a URL, resolves its host name once and checks every address it resolves to. On success, `address` is the address
 * the connection must be made to: connect there, not to the name, so the name is not resolved a second time. A redirect is a
 * new URL and needs its own call. An IP literal host is checked as it is, without a lookup.
 */
export async function resolvePinnedAddress(urlString: string): Promise<PinnedResolution> {
  const check = validateUrlForSSRF(urlString);
  if (!check.allowed) return { allowed: false, reason: check.reason ?? 'URL is not allowed' };
  const hostname = new URL(urlString).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const literalFamily = isIP(hostname);
  let addresses: Array<{ address: string; family: number }>;
  if (literalFamily !== 0) {
    addresses = [{ address: hostname, family: literalFamily }];
  } else {
    try {
      addresses = await lookup(hostname, { all: true, verbatim: true });
    } catch {
      return { allowed: false, reason: `Hostname '${hostname}' does not resolve` };
    }
  }
  if (addresses.length === 0) return { allowed: false, reason: `Hostname '${hostname}' does not resolve` };
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      return { allowed: false, reason: `Hostname '${hostname}' resolves to a blocked internal/private address (${address})` };
    }
  }
  const [first] = addresses;
  return { allowed: true, address: first.address, family: first.family === 6 ? 6 : 4 };
}
