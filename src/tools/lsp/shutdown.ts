import { disconnectAll } from './client.js';
import { isLspDaemonEnabled } from './daemon/client.js';
import { closeLspDaemonConnection } from './daemon/ensure.js';

/**
 * Closes what this process holds for LSP at exit: its lease on the shared daemon, and the language servers that the local tools
 * started. The local tools answer when the daemon is unavailable, so they can start servers even with OMC_LSP_DAEMON=1.
 * Both run, and one failing does not stop the other.
 */
export async function closeLspOnShutdown(): Promise<void> {
  const lease = isLspDaemonEnabled() ? closeLspDaemonConnection() : Promise.resolve();
  await Promise.allSettled([lease, disconnectAll()]);
}
