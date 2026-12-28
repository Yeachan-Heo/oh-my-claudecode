/** True when the address must not be looked up. The address must already be a valid IPv4 or IPv6 address. */
export declare function isNonPublicAddress(ip: string): boolean;
/** The address a database is asked for: the IPv4 address of an IPv4-mapped IPv6 address, any other address as it is. */
export declare function unmappedAddress(ip: string): string;
