import { loadTranscript, lookupSession, recordsOf, runSessionCommand, type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
import { formatTurns, turnsOf } from '../../features/session-history-search/turns.js';

export interface SessionTurnsOptions extends TranscriptScope {
  subagents?: boolean;
  json?: boolean;
}

// Prints one line per user turn of one session. Returns the exit code: 0, or 1 for an unknown session or scope.
export async function sessionTurnsCommand(
  sessionId: string,
  options: SessionTurnsOptions,
  logger: LoggerLike = console,
): Promise<number> {
  const lookup = lookupSession(sessionId, options);
  if (!lookup.ok) {
    logger.error(lookup.message);
    return 1;
  }
  return runSessionCommand(logger, async () => {
    const subagents = options.subagents !== false;
    const loaded = await loadTranscript(lookup.ref, subagents);
    const report = turnsOf(recordsOf(loaded.entries, subagents));
    if (options.json) {
      logger.log(JSON.stringify({ sessionId, ...report }, null, 2));
      return 0;
    }
    const lines = [formatTurns(report)];
    if (loaded.skipped > 0) {
      lines.push(`Skipped ${loaded.skipped} malformed transcript line${loaded.skipped === 1 ? '' : 's'}.`);
    }
    logger.log(lines.filter((line) => line !== '').join('\n'));
    return 0;
  });
}
