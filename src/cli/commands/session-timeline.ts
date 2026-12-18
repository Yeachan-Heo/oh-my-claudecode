import { loadTranscript, lookupSession, recordsOf, runSessionCommand, type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
import { formatTimeline, timelineOf } from '../../features/session-history-search/timeline.js';

export interface SessionTimelineOptions extends TranscriptScope {
  subagents?: boolean;
  json?: boolean;
}

// Prints the timeline of one session. Returns the exit code: 0, or 1 for an unknown session or scope.
export async function sessionTimelineCommand(
  sessionId: string,
  options: SessionTimelineOptions,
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
    const events = timelineOf(recordsOf(loaded.entries, subagents));
    if (options.json) {
      logger.log(JSON.stringify(events, null, 2));
      return 0;
    }
    const lines = [formatTimeline(events)];
    if (loaded.skipped > 0) {
      lines.push(`Skipped ${loaded.skipped} malformed transcript line${loaded.skipped === 1 ? '' : 's'}.`);
    }
    logger.log(lines.filter((line) => line !== '').join('\n'));
    return 0;
  });
}
