import { isLspDaemonEnabled } from './daemon/client.js';
import { closeLspDaemonConnection } from './daemon/ensure.js';
import { disconnectAll } from './client.js';

/** Closes what this process holds for LSP at exit: its lease on the shared daemon, and the language servers it started itself. */
export async function closeLspOnShutdown(): Promise<void> {
  if (isLspDaemonEnabled()) {
    await closeLspDaemonConnection();
  } else {
    await disconnectAll();
  }
}
