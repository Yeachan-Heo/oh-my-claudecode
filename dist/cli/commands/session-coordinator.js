import { readRegistry } from '../../coordinator/registry.js';
import { runSetup } from '../../coordinator/setup.js';
/**
 * `omc session-coordinator serve|status`. `serve` runs the stdio MCP server; `status` prints the registry of the sessions
 * the coordinator knows (no host call). Returns the exit code.
 */
export const SESSION_COORDINATOR_HELP = `Usage: omc session-coordinator <serve|status>

  serve    Run the session coordinator as an MCP server on stdio (for an external controller)
  status   Print the sessions in the coordinator registry as JSON
  setup    Print or write the registration for a client: setup --client codex|claude [--write] [--check] [--smoke]

Change tools run only with OMC_COORDINATOR_MCP_MUTATIONS=1. See docs/COORDINATOR.md.`;
export async function sessionCoordinatorCommand(subcommand, args = []) {
    if (subcommand === 'serve') {
        const { runSessionCoordinatorServer } = await import('../../mcp/session-coordinator.js');
        await runSessionCoordinatorServer();
        return 0;
    }
    if (subcommand === 'status') {
        console.log(JSON.stringify(readRegistry(), null, 2));
        return 0;
    }
    if (subcommand === 'setup') {
        const flags = new Set(args);
        const client = args.includes('--client') ? args[args.indexOf('--client') + 1] : undefined;
        // --check and --smoke probe the host and need no client; a registration needs one.
        const probe = flags.has('--check') || flags.has('--smoke');
        const clientKnown = client === 'codex' || client === 'claude';
        if ((client !== undefined && !clientKnown) || (!probe && !clientKnown)) {
            console.error('usage: omc session-coordinator setup --client codex|claude [--write] [--check] [--smoke]');
            return 2;
        }
        const result = await runSetup({ client: client === 'codex' ? 'codex' : 'claude', write: flags.has('--write'), check: flags.has('--check'), smoke: flags.has('--smoke') });
        result.lines.forEach((line) => console.log(line));
        return result.exitCode;
    }
    console.error(SESSION_COORDINATOR_HELP);
    return subcommand === undefined || subcommand === '--help' || subcommand === 'help' ? 0 : 2;
}
