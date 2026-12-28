/**
 * `omc egress-tunnel`: a loopback HTTPS CONNECT proxy on this machine, and an SSH reverse forward that gives a remote
 * host an outbound HTTPS path through it (src/lib/egress). The command runs only when OMC_EGRESS_TUNNEL=1 is set.
 */
import { Command, InvalidArgumentError } from 'commander';
import { assertSshAlias, runEgressTunnel } from '../../lib/egress/supervisor.js';
import { integerOption } from '../utils/integer-option.js';
function parseSshAlias(value) {
    try {
        assertSshAlias(value);
    }
    catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
    }
    return value;
}
/** Stops on the first SIGINT or SIGTERM. Both listeners are one-shot, and the process exits after the run anyway. */
function stopOnSignal() {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    return controller.signal;
}
export function egressTunnelCommand(options = {}) {
    return new Command('egress-tunnel')
        .description('Run a loopback HTTPS proxy and keep an SSH reverse forward to a remote host alive (needs OMC_EGRESS_TUNNEL=1)')
        .requiredOption('--ssh-host <alias>', 'ssh config alias of the remote host', parseSshAlias)
        .requiredOption('--local-port <n>', 'local loopback port of the proxy', integerOption(1024, 65535))
        .option('--remote-port <n>', 'remote loopback port; defaults to --local-port', integerOption(1024, 65535))
        .option('--retry-delay <seconds>', 'pause before ssh is started again', integerOption(1, 3600), 5)
        .option('--server-alive-interval <seconds>', 'ssh keep-alive interval', integerOption(1, 3600), 30)
        .option('--server-alive-count-max <n>', 'missed keep-alive probes before ssh drops the connection', integerOption(1, 100), 3)
        .option('--cleanup-stale-listener', 'after the tunnel exits, end a same-user sshd that still holds the remote port')
        .action(async (parsed) => {
        if (process.env.OMC_EGRESS_TUNNEL !== '1') {
            console.error('omc egress-tunnel is off: set OMC_EGRESS_TUNNEL=1 to run it');
            process.exitCode = 1;
            return;
        }
        const remotePort = parsed.remotePort ?? parsed.localPort;
        const config = {
            sshHost: parsed.sshHost,
            localPort: parsed.localPort,
            remotePort,
            retryDelayMs: parsed.retryDelay * 1000,
            serverAliveInterval: parsed.serverAliveInterval,
            serverAliveCountMax: parsed.serverAliveCountMax,
            cleanupStaleListener: parsed.cleanupStaleListener === true,
        };
        const code = await runEgressTunnel(config, {
            signal: options.signal ?? stopOnSignal(),
            onReady: () => console.log(`export HTTPS_PROXY=http://127.0.0.1:${remotePort}`),
        });
        if (code !== 0)
            process.exitCode = code;
    });
}
