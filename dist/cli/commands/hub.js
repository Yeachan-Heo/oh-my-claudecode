import { SECRET_MIN_LENGTH, createHubServer, isLoopbackHost } from '../../hub/server.js';
/**
 * `omc hub serve`: the browser hub for the session coordinator (docs/COORDINATOR.md). It refuses to start unless
 * OMC_HUB=1; a non-loopback host or a public URL needs OMC_HUB_SECRET. Every refusal happens before the port opens.
 */
export const HUB_HELP = `Usage: omc hub serve [--host 127.0.0.1] [--port 8788] [--public-url <url>]

  Serve the browser hub for the session coordinator. Needs OMC_HUB=1.
  OMC_HUB_SECRET (at least ${SECRET_MIN_LENGTH} characters) is required for a non-loopback host or --public-url.
  Changes need OMC_COORDINATOR_MCP_MUTATIONS=1. See docs/COORDINATOR.md.`;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8788;
/** The options of `serve`, or the reason they are not valid. */
function parseServeArgs(args) {
    const options = { host: DEFAULT_HOST, port: DEFAULT_PORT };
    for (let index = 0; index < args.length; index += 2) {
        const flag = args[index];
        const value = args[index + 1];
        if (value === undefined)
            return `${flag} needs a value`;
        if (flag === '--host') {
            options.host = value;
        }
        else if (flag === '--port') {
            const port = Number(value);
            if (!Number.isInteger(port) || port < 1 || port > 65535)
                return '--port must be a number from 1 to 65535';
            options.port = port;
        }
        else if (flag === '--public-url') {
            let url;
            try {
                url = new URL(value);
            }
            catch {
                return '--public-url is not a URL';
            }
            if (url.protocol !== 'https:' && url.protocol !== 'http:')
                return '--public-url must be http or https';
            options.publicUrl = url;
        }
        else {
            return `unknown option ${flag}`;
        }
    }
    return options;
}
export async function hubCommand(subcommand, args = [], env = process.env) {
    if (subcommand !== 'serve') {
        console.error(HUB_HELP);
        return subcommand === undefined || subcommand === 'help' || subcommand === '--help' ? 0 : 2;
    }
    if (env.OMC_HUB !== '1') {
        console.error('omc hub serve is off: set OMC_HUB=1 to serve the hub');
        return 1;
    }
    const parsed = parseServeArgs(args);
    if (typeof parsed === 'string') {
        console.error(`omc hub serve: ${parsed}`);
        console.error(HUB_HELP);
        return 2;
    }
    const secret = env.OMC_HUB_SECRET;
    if (secret !== undefined && secret.length < SECRET_MIN_LENGTH) {
        console.error(`OMC_HUB_SECRET must be at least ${SECRET_MIN_LENGTH} characters`);
        return 1;
    }
    if (secret !== undefined && !/^[A-Za-z0-9_-]+$/.test(secret)) {
        console.error('OMC_HUB_SECRET may use only letters, digits, "_" and "-": the first visit sends it in a URL');
        return 1;
    }
    if ((!isLoopbackHost(parsed.host) || parsed.publicUrl !== undefined) && secret === undefined) {
        console.error('a non-loopback --host or a --public-url needs OMC_HUB_SECRET');
        return 1;
    }
    const server = createHubServer({ env, secret, publicUrl: parsed.publicUrl });
    try {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(parsed.port, parsed.host, () => resolve());
        });
    }
    catch (error) {
        console.error(`omc hub serve: cannot listen on ${parsed.host}:${parsed.port} (${error.code ?? 'error'})`);
        return 1;
    }
    console.error(`omc hub listening on ${parsed.host}:${parsed.port}`);
    return 0;
}
