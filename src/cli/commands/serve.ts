/**
 * `omc serve`: the agent behind a local HTTP API on 127.0.0.1. Needs OMC_ACP_AGENT=1 and OMC_SERVE_TOKEN.
 */
import { Command } from 'commander';
import { startServe } from '../../acp/agent/http.js';
import { integerOption } from '../utils/integer-option.js';

export function serveCommand(): Command {
  return new Command('serve')
    .description('Serve OMC over a local HTTP API on 127.0.0.1 (requires OMC_ACP_AGENT=1 and OMC_SERVE_TOKEN)')
    .option('--port <port>', 'Port to listen on (0 picks a free port)', integerOption(0, 65535), 8765)
    .action(async (options: { port: number }) => {
      try {
        const server = await startServe({ port: options.port });
        console.log(`omc serve listening on http://127.0.0.1:${server.port}`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
}
