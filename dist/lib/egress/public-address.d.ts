/**
 * Which resolved addresses the egress proxy may dial. An address is global unless it lies in a range that is private,
 * loopback, link-local, shared, documentation, reserved or multicast. The IPv4 ranges follow the networks that Python's
 * ipaddress module reports as not global. The IPv6 list also refuses every prefix that carries an IPv4 address
 * (mapped, NAT64, 6to4, Teredo), so a refused range never reaches a private host through a gateway.
 */
/** True for a literal IPv4 or IPv6 address outside every non-global range. Anything else is not global. */
export declare function isGlobalAddress(address: string): boolean;
