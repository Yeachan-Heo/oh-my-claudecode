import { readClaudeAgents, type ClaudeAgentsError, type ClaudeAgentsRead } from '../../../scripts/lib/jev-pool.mjs';

/** Runs a command and returns the rows it prints, or `{ error }` when they cannot be read. Tests substitute it. */
export type CommandRunner = (argv: string[]) => ClaudeAgentsRead | ClaudeAgentsError;

const AGENTS_ARGV = ['claude', 'agents', '--json', '--all'];
const AGENTS_TIMEOUT_MS = 5_000;

const runClaudeAgents: CommandRunner = (argv) => readClaudeAgents({ argv, timeoutMs: AGENTS_TIMEOUT_MS });

/**
 * The ids of the background sessions that have no process, so a resume can continue them. A session with a pid is still running
 * and is left out. Null when the list cannot be read: an unreadable list is never taken for an empty one.
 */
export async function listResumableSessions(runner: CommandRunner = runClaudeAgents): Promise<Set<string> | null> {
  let read: ReturnType<CommandRunner>;
  try {
    read = runner([...AGENTS_ARGV]);
  } catch {
    return null;
  }
  if ('error' in read) return null;
  const ids = new Set<string>();
  for (const row of read.agents) {
    if (typeof row !== 'object' || row === null) continue;
    const { kind, pid, sessionId } = row as Record<string, unknown>;
    if (kind === 'background' && (pid === undefined || pid === null) && typeof sessionId === 'string' && sessionId !== '') {
      ids.add(sessionId);
    }
  }
  return ids;
}
