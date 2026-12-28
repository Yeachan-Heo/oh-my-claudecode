/**
 * `omc egress-tunnel`: a loopback HTTPS CONNECT proxy on this machine, and an SSH reverse forward that gives a remote
 * host an outbound HTTPS path through it (src/lib/egress). The command runs only when OMC_EGRESS_TUNNEL=1 is set.
 */
import { Command } from 'commander';
export interface EgressTunnelCommandOptions {
    /** Stops the tunnel when it aborts. The default is the first SIGINT or SIGTERM. */
    signal?: AbortSignal;
}
export declare function egressTunnelCommand(options?: EgressTunnelCommandOptions): Command;
