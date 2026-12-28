export declare const CHANNEL_SERVER_NAME = "omc-channel";
export interface ChannelServerEntry {
    command: string;
    args: string[];
    env: Record<string, string>;
}
/** Directory of the running module: __dirname in the esbuild bundle (bridge/cli.cjs), the file URL in dist/ and src/. */
export declare function runningModuleDir(): string;
/**
 * The .mcp.json entry for the omc-channel server, or null when its bundle is missing. The bundle is
 * bridge/channel-mcp.cjs of the package: beside the module in the esbuild bundle, and in the bridge/ of an
 * ancestor from dist/ or src/. argv[1] is the bin shim (bin/oh-my-claudecode.js), so it is not used.
 * `sources` are the names that OMC_CHANNEL_SOURCES lists in the server process. OMC_CHANNEL is not set here: the shell that
 * starts Claude Code exports it, and `omc channel launch` adds it to its private config.
 */
export declare function channelServerEntry(sources: readonly string[], moduleDir?: string): ChannelServerEntry | null;
