import { basename, dirname } from 'path';
import { readBashCalls, type BashCall } from '../../../scripts/lib/transcript-reader.mjs';
import { parseSinceSpec } from '../../features/session-history-search/index.js';
import {
  discoverTotals, formatDiscover, rewritableVerdicts, type DiscoverReport,
} from '../../features/session-history-search/discover.js';
import {
  listSessionTranscripts, lookupSession, runSessionCommand, subagentFiles, timeOf,
  type LoggerLike, type SessionTranscriptRef, type TranscriptScope,
} from '../../features/session-history-search/transcript.js';

export interface SessionDiscoverOptions extends TranscriptScope {
  session?: string;
  since?: string;
  // false for --no-rtk: rtk is not asked, so the rewritable fields are null.
  rtk?: boolean;
  json?: boolean;
}

// Prints the Bash command families of the sessions in the scope (or of one --session), the bytes of their results and how many
// commands rtk would rewrite. Subagent transcripts are counted apart as podagenci. Returns the exit code: 0, or 1 for an unknown
// session, scope or --since value.
export async function sessionDiscoverCommand(options: SessionDiscoverOptions, logger: LoggerLike = console): Promise<number> {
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
      // Subagent transcripts are listed as sessions too; they are read with their parent session below.
      refs = listSessionTranscripts(options).filter((ref) => basename(dirname(ref.file)) !== 'subagents');
    }
    const main: BashCall[] = [];
    const subagents: BashCall[] = [];
    for (const ref of refs) {
      main.push(...await readBashCalls(ref.file));
      for (const sub of subagentFiles(ref)) subagents.push(...await readBashCalls(sub.file, { agent: sub.agent }));
    }
    const mainCalls = main.filter((call) => inSince(call, sinceEpoch));
    const subagentCalls = subagents.filter((call) => inSince(call, sinceEpoch));
    const verdicts = options.rtk === false ? null : rewritableVerdicts(mainCalls);
    const report: DiscoverReport = {
      sessions: refs.length,
      ...discoverTotals(mainCalls, verdicts),
      podagenci: {
        commands: subagentCalls.length,
        resultBytes: subagentCalls.reduce((sum, call) => sum + call.resultBytes, 0),
      },
    };
    logger.log(options.json ? JSON.stringify(report, null, 2) : formatDiscover(report));
    return 0;
  });
}

function inSince(call: BashCall, sinceEpoch: number | undefined): boolean {
  if (sinceEpoch === undefined || call.ts === null) return true;
  return timeOf(call.ts) >= sinceEpoch;
}
