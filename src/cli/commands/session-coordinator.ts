import { readRegistry } from '../../coordinator/registry.js';

/**
 * `omc session-coordinator serve|status`. `serve` runs the stdio MCP server; `status` prints the registry of the sessions
 * the coordinator knows (no host call). Returns the exit code.
 */
export const SESSION_COORDINATOR_HELP = `Usage: omc session-coordinator <serve|status>

  serve    Run the session coordinator as an MCP server on stdio (for an external controller)
  status   Print the sessions in the coordinator registry as JSON

Change tools run only with OMC_COORDINATOR_MCP_MUTATIONS=1. See docs/COORDINATOR.md.`;

export async function sessionCoordinatorCommand(subcommand: string | undefined): Promise<number> {
  if (subcommand === 'serve') {
    const { runSessionCoordinatorServer } = await import('../../mcp/session-coordinator.js');
    await runSessionCoordinatorServer();
    return 0;
  }
  if (subcommand === 'status') {
    console.log(JSON.stringify(readRegistry(), null, 2));
    return 0;
  }
  console.error(SESSION_COORDINATOR_HELP);
  return subcommand === undefined || subcommand === '--help' || subcommand === 'help' ? 0 : 2;
}
