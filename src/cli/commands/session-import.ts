import { basename, resolve } from 'path';
import { getGitTopLevel, getWorktreeRoot, resolveOmcPath } from '../../lib/worktree-paths.js';
import {
  discoverClaudeSessions,
  discoverCodexSessions,
  type DiscoveredSession,
} from '../../features/session-import/discover.js';
import { queuePendingImport } from '../../features/session-import/pending.js';
import { importSessionFile, SessionImportError, type SessionImportResult } from '../../features/session-import/service.js';
import type { ImportProviderOption } from '../../features/session-import/types.js';

export interface SessionImportCommandOptions {
  cwd: string;
  provider?: ImportProviderOption;
  conversationId?: string;
  discover?: 'codex' | 'claude';
  nextSession?: boolean;
  json?: boolean;
}

const USAGE = [
  'Usage: omc session import <file> [--provider codex|claude|claude-ai] [--conversation <id>] [--json]',
  '       omc session import --discover codex|claude [--json]',
].join('\n');

const USAGE_CODES = new Set(['unsupported_format', 'format_mismatch', 'conversation_required', 'invalid_request']);

/**
 * The state root the session-start hook reads imports from (scripts/lib/state-root.mjs): the worktree root, or the git
 * toplevel under OMC_STATE_DIR. Not the directory the command ran in, so a queue from a subdirectory lands where the hook looks.
 */
function stateRootOf(cwd: string): string {
  return (process.env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
}

/** With --json, stdout is one JSON object: the queue state is a field of it, not a line after it. */
function printResult(result: SessionImportResult, json: boolean | undefined, queued: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ...result, queued }));
    return;
  }
  console.log(
    `Imported ${result.provider} session (${result.format}): ${result.messages} messages, ${result.redactions} redactions, ${result.quarantined} quarantined.`,
  );
  console.log(`Document: ${result.documentPath}`);
  console.log(`Provenance: ${result.provenancePath}`);
  if (result.quarantinePath) console.log(`Quarantine: ${result.quarantinePath}`);
  if (queued) console.log('Queued: the next fresh session start (not resume, clear or compact) points to this import.');
}

function printDiscovered(sessions: DiscoveredSession[], json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(sessions));
    return;
  }
  if (sessions.length === 0) {
    console.log('No sessions found for this directory.');
    return;
  }
  for (const session of sessions) console.log(`${session.modified}  ${session.sessionId}  ${session.path}`);
}

/** `omc session import <file>` or `omc session import --discover <kind>`: returns the process exit code. */
export async function sessionImportCommand(
  file: string | undefined,
  options: SessionImportCommandOptions,
): Promise<number> {
  if (options.discover !== undefined) {
    if (file !== undefined) {
      console.error(USAGE);
      return 2;
    }
    const sessions =
      options.discover === 'codex' ? discoverCodexSessions(options.cwd) : discoverClaudeSessions(options.cwd);
    printDiscovered(sessions, options.json);
    return 0;
  }
  if (!file) {
    console.error(USAGE);
    return 2;
  }
  try {
    const importsDir = resolveOmcPath('imports', stateRootOf(options.cwd));
    const result = importSessionFile(resolve(options.cwd, file), {
      importsDir,
      provider: options.provider,
      conversationId: options.conversationId,
    });
    const queued = options.nextSession === true;
    if (queued) queuePendingImport(importsDir, basename(result.documentPath));
    printResult(result, options.json, queued);
    return 0;
  } catch (error) {
    if (error instanceof SessionImportError) {
      console.error(error.message);
      return USAGE_CODES.has(error.code) ? 2 : 1;
    }
    throw error;
  }
}
