/**
 * Entry point of the bundled daemon (bridge/lsp-daemon.cjs):
 *   node lsp-daemon.cjs --socket <path> --pid <path>   run the daemon
 *   node lsp-daemon.cjs --status                       print whether the daemon answers, as JSON
 *
 * The daemon runs the local LSP tools with its own lspClientManager, so each language
 * server starts once for every session that shares this daemon.
 */

import { hardenWindowsExeSearch } from '../../../utils/windows-search.js';
import { disconnectAll } from '../client.js';
import { lspLocalTools } from '../../lsp-tools.js';
import { readLspDaemonStatus, resolveLspDaemonPaths } from './ensure.js';
import { startLspDaemonServer, type LspDaemonTool } from './server.js';

hardenWindowsExeSearch();

function argValue(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index === -1 ? undefined : process.argv[index + 1];
  if (!value) {
    console.error(`lsp-daemon: missing ${name}`);
    process.exit(2);
  }
  return value;
}

async function runDaemon(): Promise<void> {
  const server = await startLspDaemonServer({
    socketPath: argValue('--socket'),
    pidPath: argValue('--pid'),
    tools: lspLocalTools as unknown as LspDaemonTool[],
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

async function printStatus(): Promise<void> {
  const paths = resolveLspDaemonPaths();
  const status = await readLspDaemonStatus(paths);
  console.log(JSON.stringify({ socket: paths.socketPath, ...status }));
}

const failed = (error: unknown): void => {
  console.error(`lsp-daemon: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
};

if (process.argv.includes('--status')) {
  printStatus().then(() => process.exit(0), failed);
} else {
  runDaemon().catch(failed);
}
