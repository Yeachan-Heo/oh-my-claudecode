import { readFileSync } from 'fs';
import { parseSinceSpec } from '../../features/session-history-search/index.js';
import { costOfSession, formatUsage, hookCharsOf, usageOf, type ProviderOf, type SessionReport } from '../../features/session-history-search/usage.js';
import { costOfLoaderOf } from '../../features/usage-ledger/index.js';
import { providerLib } from '../../../scripts/lib/provider-lib.mjs';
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
// With cost, each session also gets its cost at list prices (see costOfSession), the characters of the hook text added to its context
// (see hookCharsOf) and each model its provider (see providerLookupOf).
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
    const priced = options.cost ? { costOf: await costOfLoaderOf(), providerOf: providerLookupOf(logger) } : null;
    const sessions: SessionReport[] = [];
    for (const ref of refs) {
      const loaded = await loadTranscript(ref, subagents, { withHooks: priced !== null });
      const records = recordsOf(loaded.entries, subagents).filter((record) => inSince(record, sinceEpoch));
      const usage = usageOf(ref.sessionId, records);
      sessions.push(priced ? { ...usage, hookChars: hookCharsOf(records), cost: costOfSession(records, priced.costOf, priced.providerOf) } : usage);
    }
    logger.log(options.json ? JSON.stringify({ sessions }, null, 2) : formatUsage(sessions));
    return 0;
  });
}

interface ProfileLoader {
  profilesFilePath(env: NodeJS.ProcessEnv): string;
  stripJsoncComments(content: string): string;
}

const UNREADABLE_PROFILES_WARNING = 'provider profiles file cannot be read: providers are shown as unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Profile names by the model ids their models.*.id name. Only those fields are read; keys and other fields never are.
// Null when the file cannot be read or parsed. A missing file is no profiles.
function profileNamesByModel(profile: ProfileLoader, file: string): Map<string, Set<string>> | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? new Map() : null;
  }
  let doc: unknown;
  try {
    doc = JSON.parse(profile.stripJsoncComments(text));
  } catch {
    // The parser message can quote the file, so the warning is a fixed text and the message is dropped.
    return null;
  }
  const profiles = isRecord(doc) ? doc.profiles : undefined;
  if (!isRecord(profiles)) return null;
  const names = new Map<string, Set<string>>();
  for (const [name, entry] of Object.entries(profiles)) {
    if (!isRecord(entry) || !isRecord(entry.models)) continue;
    for (const tier of Object.values(entry.models)) {
      if (!isRecord(tier) || typeof tier.id !== 'string') continue;
      const set = names.get(tier.id) ?? new Set<string>();
      set.add(name);
      names.set(tier.id, set);
    }
  }
  return names;
}

// Names the provider of a model id: the one profile that names it; 'ambiguous' when several do; 'Anthropic' for a claude-
// id no profile names; else 'unknown'. An unreadable profiles file gives 'unknown' for every model and one warning.
function providerLookupOf(logger: LoggerLike): ProviderOf {
  const profile = providerLib('profile.cjs') as ProfileLoader;
  const names = profileNamesByModel(profile, profile.profilesFilePath(process.env));
  if (names === null) {
    logger.error(UNREADABLE_PROFILES_WARNING);
    return () => 'unknown';
  }
  return (model) => {
    const profiles = names.get(model);
    if (profiles?.size === 1) return [...profiles][0];
    if (profiles !== undefined && profiles.size > 1) return 'ambiguous';
    return model.startsWith('claude-') ? 'Anthropic' : 'unknown';
  };
}

function inSince(record: TranscriptRecord, sinceEpoch: number | undefined): boolean {
  if (sinceEpoch === undefined) return true;
  // A row without a readable time cannot be placed inside the window, so it is left out.
  if (record.ts === null || !Number.isFinite(Date.parse(record.ts))) return false;
  return timeOf(record.ts) >= sinceEpoch;
}
