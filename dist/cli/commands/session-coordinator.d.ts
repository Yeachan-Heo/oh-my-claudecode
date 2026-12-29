/**
 * `omc session-coordinator serve|status`. `serve` runs the stdio MCP server; `status` prints the registry of the sessions
 * the coordinator knows (no host call). Returns the exit code.
 */
export declare const SESSION_COORDINATOR_HELP = "Usage: omc session-coordinator <serve|status>\n\n  serve    Run the session coordinator as an MCP server on stdio (for an external controller)\n  status   Print the sessions in the coordinator registry as JSON\n  setup    Print or write the registration for a client: setup --client codex|claude [--write] [--check] [--smoke]\n\nChange tools run only with OMC_COORDINATOR_MCP_MUTATIONS=1. See docs/COORDINATOR.md.";
export declare function sessionCoordinatorCommand(subcommand: string | undefined, args?: string[]): Promise<number>;
