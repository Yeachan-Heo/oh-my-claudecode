/**
 * `omc hub serve`: the browser hub for the session coordinator (docs/COORDINATOR.md). It refuses to start unless
 * OMC_HUB=1; a non-loopback host or a public URL needs OMC_HUB_SECRET. Every refusal happens before the port opens.
 */
export declare const HUB_HELP = "Usage: omc hub serve [--host 127.0.0.1] [--port 8788] [--public-url <url>]\n\n  Serve the browser hub for the session coordinator. Needs OMC_HUB=1.\n  OMC_HUB_SECRET (at least 24 characters) is required for a non-loopback host or --public-url.\n  Changes need OMC_COORDINATOR_MCP_MUTATIONS=1. See docs/COORDINATOR.md.";
export declare function hubCommand(subcommand: string | undefined, args?: string[], env?: NodeJS.ProcessEnv): Promise<number>;
