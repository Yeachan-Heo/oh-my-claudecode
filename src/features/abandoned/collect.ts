import { readClaudeAgents, type ClaudeAgentsError, type ClaudeAgentsRead } from '../../../scripts/lib/jev-pool.mjs';

/** Runs a command and returns the rows it prints, or `{ error }` when they cannot be read. Tests substitute it. */
export type CommandRunner = (argv: string[]) => ClaudeAgentsRead | ClaudeAgentsError;

const AGENTS_ARGV = ['claude', 'agents', '--json', '--all'];
const AGENTS_TIMEOUT_MS = 5_000;

const runClaudeAgents: CommandRunner = (argv) => readClaudeAgents({ argv, timeoutMs: AGENTS_TIMEOUT_MS });

/** The sessions one read of `claude agents` lists, by id. */
export interface ClaudeSessions {
  /** The sessions with a process: they run now, whatever their kind. */
  running: Set<string>;
  /** The background sessions without a process, so a resume can continue them. */
  resumable: Set<string>;
}

/**
 * The sessions of one read of the list. Null when the list cannot be read: an unreadable list is never taken for an empty one.
 */
export async function listClaudeSessions(runner: CommandRunner = runClaudeAgents): Promise<ClaudeSessions | null> {
  let read: ReturnType<CommandRunner>;
  try {
    read = runner([...AGENTS_ARGV]);
  } catch {
    return null;
  }
  if ('error' in read) return null;
  const running = new Set<string>();
  const resumable = new Set<string>();
  for (const row of read.agents) {
    if (typeof row !== 'object' || row === null) continue;
    const { kind, pid, sessionId } = row as Record<string, unknown>;
    if (typeof sessionId !== 'string' || sessionId === '') continue;
    if (pid !== undefined && pid !== null) running.add(sessionId);
    else if (kind === 'background') resumable.add(sessionId);
  }
  return { running, resumable };
}
