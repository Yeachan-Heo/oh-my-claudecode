/**
 * A loopback-only HTTPS CONNECT proxy. A client on this machine sends `CONNECT host:443`. The proxy resolves the host,
 * keeps only the addresses that pass the filter (globally routable by default), and tunnels to the first one that
 * accepts a connection, IPv4 before IPv6. Plain requests are refused, except a GET for the local health host, which
 * gets 204 without any network access. Log lines name the error class only, never headers or bodies.
 *
 * Ported from examples/ssh_reverse_proxy_supervisor.py of LoopX (Apache-2.0); see the NOTICE file.
 */
import { type Socket } from 'net';
/** The name the proxy answers itself. It is never resolved, so no query leaves the machine for it. */
export declare const EGRESS_HEALTH_HOST = "reverse-proxy-health.invalid";
export interface ResolvedAddress {
    address: string;
    family: number;
}
export interface EgressProxyOptions {
    /** Loopback port to listen on. 0 picks a free port. */
    port: number;
    /** Resolves a host name. The default is the system resolver. */
    resolve?: (host: string) => Promise<ResolvedAddress[]>;
    /** Decides whether a resolved address may be dialed. The default accepts only globally routable addresses. */
    isAllowedAddress?: (address: string) => boolean;
    /** Opens a TCP connection to an address and port. The default connects directly with a timeout. */
    dial?: (address: string, port: number) => Promise<Socket>;
    /** Receives one line per refused or failed connection, and per server error. */
    log?: (line: string) => void;
}
export interface EgressProxy {
    port: number;
    /** Stops listening and destroys every open connection. */
    close(): Promise<void>;
}
/** Starts the proxy on 127.0.0.1 and resolves once it listens. Rejects when the port cannot be bound. */
export declare function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy>;
