import { compareRows, formatCompare, summarize } from '../../features/session-history-search/compare.js';
import {
  loadTranscript, lookupSession, recordsOf, runSessionCommand, type LoggerLike, type TranscriptScope,
} from '../../features/session-history-search/transcript.js';

export interface SessionCompareOptions extends TranscriptScope {
  subagents?: boolean;
  json?: boolean;
}

// Prints the differences of two sessions (b minus a). Returns the exit code: 0, or 1 for an unknown session or scope.
export async function sessionCompareCommand(
  idA: string,
  idB: string,
  options: SessionCompareOptions,
  logger: LoggerLike = console,
): Promise<number> {
  return runSessionCommand(logger, async () => {
    const refA = lookupSession(idA, options);
    if (!refA.ok) throw new Error(refA.message);
    const refB = lookupSession(idB, options);
    if (!refB.ok) throw new Error(refB.message);
    const subagents = options.subagents !== false;
    const loadedA = await loadTranscript(refA.ref, subagents);
    const loadedB = await loadTranscript(refB.ref, subagents);
    const summaryA = summarize(idA, recordsOf(loadedA.entries, subagents));
    const summaryB = summarize(idB, recordsOf(loadedB.entries, subagents));
    const rows = compareRows(summaryA, summaryB);
    logger.log(options.json
      ? JSON.stringify({ a: idA, b: idB, rows }, null, 2)
      : formatCompare(idA, idB, rows));
    return 0;
  });
}
