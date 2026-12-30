/**
 * Keeps an SSH reverse forward alive from a remote host to the loopback proxy of proxy.ts. The ssh child gets fixed
 * options. When it exits, the supervisor waits and starts it again, while the proxy keeps running. With the cleanup
 * switch, a stale sshd listener that the remote side still holds on the forwarded port is ended after the tunnel
 * exits, but only when it belongs to the same user and is named sshd or sshd-session.
 *
 * Ported from examples/ssh_reverse_proxy_supervisor.py of LoopX (Apache-2.0); see the NOTICE file. The cleanup looks
 * for the listener as the remote account first, then with `sudo -n`. The remote host needs lsof, and ss or nc.
 */
export type EgressLog = (line: string) => void;
export interface EgressTunnelConfig {
    /** An ssh config alias. assertSshAlias checks it before ssh runs. */
    sshHost: string;
    localPort: number;
    remotePort: number;
    retryDelayMs: number;
    /** Seconds between keep-alive probes of the ssh connection. */
    serverAliveInterval: number;
    serverAliveCountMax: number;
    cleanupStaleListener: boolean;
}
export interface EgressTunnelRun {
    signal: AbortSignal;
    log?: EgressLog;
    /** Called once the proxy listens, before the first ssh starts. */
    onReady?: () => void;
}
/** Throws unless the alias is a plain config alias. A leading dash would be read by ssh as an option. */
export declare function assertSshAlias(alias: string): void;
/** The ssh arguments of the reverse forward. The alias comes after "--", so it can never be read as an option. */
export declare function buildSshTunnelArgs(config: EgressTunnelConfig): string[];
/**
 * Starts the proxy and the tunnel loop, and returns when the signal aborts. The proxy stays up while ssh reconnects.
 * Returns 98 when the local port cannot be bound.
 */
export declare function runEgressTunnel(config: EgressTunnelConfig, run: EgressTunnelRun): Promise<number>;
/**
 * Ends the sshd process that still listens on the remote port after the tunnel exited. The remote script refuses any
 * other owner and any process that is not sshd or sshd-session. Returns the script's exit code, or null when ssh
 * produced none.
 */
export declare function cleanupStaleRemoteListener(config: EgressTunnelConfig, log: EgressLog): Promise<number | null>;
