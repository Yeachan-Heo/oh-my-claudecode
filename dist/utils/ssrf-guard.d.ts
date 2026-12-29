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
export interface SSRFValidationResult {
    allowed: boolean;
    reason?: string;
}
/** True for an address outside the public internet, or for a value that is not an IP address at all. */
export declare function isNonPublicAddress(address: string): boolean;
/**
 * Validate a URL to prevent SSRF attacks
 * @param urlString The URL to validate
 * @returns SSRFValidationResult indicating if URL is safe
 */
export declare function validateUrlForSSRF(urlString: string): SSRFValidationResult;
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
export declare function isAllowedLoopbackProxyUrl(urlString: string, port: number | undefined): boolean;
/**
 * Validate ANTHROPIC_BASE_URL for safe usage
 * This is a convenience function that also enforces HTTPS preference.
 *
 * With `options.allowLoopbackPort` a plain-HTTP loopback address on exactly that port is
 * accepted (and not warned about); every other input is validated as without the option.
 */
export declare function validateAnthropicBaseUrl(urlString: string, options?: AnthropicBaseUrlOptions): SSRFValidationResult;
export interface ServiceUrlOptions {
    /** Accept plain http:// only when the host is localhost, 127.0.0.1 or ::1. */
    allowLoopbackHttp?: boolean;
}
/**
 * Validate the base URL of a service the operator configures (for example a memory server). https:// is accepted for
 * any host. http:// is accepted only for a loopback host, and only with `allowLoopbackHttp`. Other schemes are refused.
 */
export declare function validateServiceUrl(urlString: string, options?: ServiceUrlOptions): SSRFValidationResult;
/** Resolves a host name to the addresses it currently maps to. */
export type AddressResolver = (hostname: string) => Promise<string[]>;
export interface PublicHttpUrlResult {
    allowed: boolean;
    reason?: string;
    /** Addresses checked after name resolution (the IP literal itself for an IP host). */
    addresses: string[];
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
export declare function validatePublicHttpUrl(urlString: string, options?: {
    resolver?: AddressResolver;
}): Promise<PublicHttpUrlResult>;
export type PinnedResolution = {
    allowed: true;
    address: string;
    family: 4 | 6;
} | {
    allowed: false;
    reason: string;
};
/**
 * True when an address (IPv4 or IPv6, as text) is not a public address a request may reach: loopback, private, link-local,
 * shared (100.64.0.0/10), multicast, reserved, or an IPv6 address outside 2000::/3. An IPv6 address that embeds an IPv4 address
 * (mapped, NAT64, 6to4) is judged by that IPv4 address. Text that is not an IP address is blocked.
 */
export declare function isBlockedAddress(address: string): boolean;
/**
 * Validates a URL, resolves its host name once and checks every address it resolves to. On success, `address` is the address
 * the connection must be made to: connect there, not to the name, so the name is not resolved a second time. A redirect is a
 * new URL and needs its own call. An IP literal host is checked as it is, without a lookup.
 */
export declare function resolvePinnedAddress(urlString: string): Promise<PinnedResolution>;
