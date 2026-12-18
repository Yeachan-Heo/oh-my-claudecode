/**
 * Entry point of the bundled daemon (bridge/lsp-daemon.cjs):
 *   node lsp-daemon.cjs --socket <path> --pid <path>
 *
 * The daemon runs the local LSP tools with its own lspClientManager, so each language
 * server starts once for every session that shares this daemon.
 */

import { disconnectAll } from '../client.js';
import { lspTools } from '../../lsp-tools.js';
import { startLspDaemonServer, type LspDaemonTool } from './server.js';

function argValue(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (!value) {
    console.error(`lsp-daemon: missing ${name}`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  const server = await startLspDaemonServer({
    socketPath: argValue('--socket'),
    pidPath: argValue('--pid'),
    tools: lspTools as unknown as LspDaemonTool[],
    onExit: async () => {
      await disconnectAll();
      process.exit(0);
    },
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => {
      void server.close();
    });
  }
}

main().catch((error: unknown) => {
  console.error(`lsp-daemon: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
