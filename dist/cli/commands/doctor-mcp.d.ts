/**
 * `omc doctor mcp` - list the MCP servers of the current directory as `claude mcp list` reports them.
 *
 * The list is read now and stored for the current directory, the same record that the SessionStart notice reads there
 * (OMC_MCP_HEALTH=1). Exit code 1 when a server listed in `mcp.required` is not connected, when the config cannot be read,
 * or when the list cannot be read at all; other failed servers are shown as warnings and keep the exit code at 0.
 */
/** Runs the check for cwd and prints the table. Returns the exit code: 0, or 1 for a required server that is not connected or no list. */
export declare function doctorMcpCommand(cwd?: string): number;
