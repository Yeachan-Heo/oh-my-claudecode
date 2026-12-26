import { parseSinceSpec } from '../../features/session-history-search/index.js';
import { costOfSession, formatUsage, usageOf, type SessionReport } from '../../features/session-history-search/usage.js';
import { costOfLoaderOf } from '../../features/usage-ledger/index.js';
import {
  listSessionTranscripts, loadTranscript, lookupSession, recordsOf, runSessionCommand, timeOf,
  type LoggerLike, type SessionTranscriptRef, type TranscriptRecord, type TranscriptScope,
} from '../../features/session-history-search/transcript.js';

export interface SessionUsageOptions extends TranscriptScope {
  session?: string;
  since?: string;
  subagents?: boolean;
  json?: boolean;
  cost?: boolean;
}

// Prints the token usage of one session (--session) or of every session in the scope, per session and model.
// With cost, each session also gets its cost at list prices (see costOfSession).
// Returns the exit code: 0, or 1 for an unknown session, scope or --since value.
export async function sessionUsageCommand(options: SessionUsageOptions, logger: LoggerLike = console): Promise<number> {
  const sinceEpoch = options.since === undefined ? undefined : parseSinceSpec(options.since);
  if (options.since !== undefined && sinceEpoch === undefined) {
    logger.error(`Invalid --since value: ${options.since}`);
    return 1;
  }
  return runSessionCommand(logger, async () => {
    let refs: SessionTranscriptRef[];
    if (options.session !== undefined) {
      const lookup = lookupSession(options.session, options);
      if (!lookup.ok) throw new Error(lookup.message);
      refs = [lookup.ref];
    } else {
      refs = listSessionTranscripts(options);
    }
    const subagents = options.subagents !== false;
    const costOf = options.cost ? await costOfLoaderOf() : null;
    const sessions: SessionReport[] = [];
    for (const ref of refs) {
      const loaded = await loadTranscript(ref, subagents);
      const records = recordsOf(loaded.entries, subagents).filter((record) => inSince(record, sinceEpoch));
      const usage = usageOf(ref.sessionId, records);
      sessions.push(costOf ? { ...usage, cost: costOfSession(records, costOf) } : usage);
    }
    logger.log(options.json ? JSON.stringify({ sessions }, null, 2) : formatUsage(sessions));
    return 0;
  });
}

function inSince(record: TranscriptRecord, sinceEpoch: number | undefined): boolean {
  if (sinceEpoch === undefined) return true;
  // A row without a readable time cannot be placed inside the window, so it is left out.
  if (record.ts === null || !Number.isFinite(Date.parse(record.ts))) return false;
  return timeOf(record.ts) >= sinceEpoch;
}
