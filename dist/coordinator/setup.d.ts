/**
 * `omc session-coordinator setup` and its --check and --smoke. Registration is printed, not written, for Claude (the
 * MCP registry of OMC would copy the entry into ~/.claude.json, so the coordinator stays out of it). For Codex the table
 * goes to stdout by default; with write it replaces the block between the coordinator's own markers in config.toml.
 */
export declare const CODEX_BEGIN = "# BEGIN OMC SESSION COORDINATOR";
export declare const CODEX_END = "# END OMC SESSION COORDINATOR";
export interface SetupOptions {
    client: 'codex' | 'claude';
    write?: boolean;
    check?: boolean;
    smoke?: boolean;
}
export interface SetupResult {
    exitCode: number;
    lines: string[];
}
/** The absolute bundle path: bridge/session-coordinator-mcp.cjs in the package this module belongs to. */
export declare function bundlePath(fromDir?: string): string;
export declare function runSetup(options: SetupOptions, env?: NodeJS.ProcessEnv, bundle?: string): Promise<SetupResult>;
