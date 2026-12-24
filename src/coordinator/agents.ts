import { readClaudeAgents } from '../../scripts/lib/jev-pool.mjs';
import { CoordinatorError } from './envelope.js';

/** One row of `claude agents --json` as the host wrote it; the fields below are the documented ones. */
export interface HostAgent {
  id?: string;
  sessionId?: string;
  name?: string;
  state?: string;
  status?: string;
  waitingFor?: unknown;
  cwd?: string;
  [field: string]: unknown;
}

/**
 * Reads the host's session list through the shared reader (scripts/lib/jev-pool.mjs), so the coordinator and the
 * session pool read `claude agents --json` the same way. The starter is the claude command (OMC_JEV_SESSION_STARTER, else `claude`).
 */
export function readHostAgents(starter: string, env: NodeJS.ProcessEnv = process.env): HostAgent[] {
  const read = readClaudeAgents({ argv: [starter, 'agents', '--json'], env }) as { agents?: unknown[]; error?: string };
  if (read.error !== undefined) throw new CoordinatorError('host_read_failed', `claude agents --json: ${read.error}`);
  return (read.agents ?? []).filter((row): row is HostAgent => row !== null && typeof row === 'object');
}
