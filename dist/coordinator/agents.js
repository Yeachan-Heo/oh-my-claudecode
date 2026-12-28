import { readClaudeAgents } from '../../scripts/lib/jev-pool.mjs';
import { CoordinatorError } from './envelope.js';
/**
 * Reads the host's session list through the shared reader (scripts/lib/jev-pool.mjs), so the coordinator and the
 * session pool read `claude agents --json` the same way. The starter is the claude command (OMC_JEV_SESSION_STARTER, else `claude`).
 */
export function readHostAgents(starter, env = process.env) {
    const read = readClaudeAgents({ argv: [starter, 'agents', '--json'], env });
    if (read.error !== undefined)
        throw new CoordinatorError('host_read_failed', `claude agents --json: ${read.error}`);
    return (read.agents ?? []).filter((row) => row !== null && typeof row === 'object');
}
