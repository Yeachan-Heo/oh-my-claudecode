/**
 * Entry file of the session coordinator bundle bridge/session-coordinator-mcp.cjs. It starts the stdio server only when it
 * is the entry point (argv[1] names this bundle). Importing session-coordinator.ts (the CLI, the tests) starts nothing.
 */
import { hardenWindowsExeSearch } from '../utils/windows-search.js';
import { isEntryPoint, runSessionCoordinatorServer } from './session-coordinator.js';

hardenWindowsExeSearch();

if (isEntryPoint(process.argv[1], import.meta.url) && process.env.NODE_ENV !== 'test') {
  runSessionCoordinatorServer().catch((error) => {
    console.error('Failed to start session coordinator:', error);
    process.exit(1);
  });
}
