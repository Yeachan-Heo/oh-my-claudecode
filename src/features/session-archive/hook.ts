import { readFileSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { archiveTranscripts, listTranscripts, readArchiveMeta } from './store.js';

const DAY_MS = 86_400_000;
const DEFAULT_CLEANUP_PERIOD_DAYS = 30;
// Transcripts are archived this many days before the host's own cleanup would remove them.
const SAFETY_MARGIN_DAYS = 7;

export interface SessionArchiveHookResult {
  enabled: boolean;
  archived: number;
  errors: string[];
}

// `cleanupPeriodDays` from the Claude Code settings file, or the host default when unset or invalid.
export function cleanupPeriodDays(): number {
  try {
    const settings = JSON.parse(readFileSync(join(getClaudeConfigDir(), 'settings.json'), 'utf-8')) as {
      cleanupPeriodDays?: unknown;
    };
    const value = settings.cleanupPeriodDays;
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : DEFAULT_CLEANUP_PERIOD_DAYS;
  } catch {
    return DEFAULT_CLEANUP_PERIOD_DAYS;
  }
}

// Opt-in SessionStart work (OMC_SESSION_ARCHIVE=1). Copies old transcripts into the archive and never changes or removes them.
export function runSessionArchiveHook(now: number = Date.now()): SessionArchiveHookResult {
  if (process.env.OMC_SESSION_ARCHIVE !== '1') return { enabled: false, archived: 0, errors: [] };

  const retentionDays = Math.max(1, cleanupPeriodDays() - SAFETY_MARGIN_DAYS);
  const cutoff = now - retentionDays * DAY_MS;
  const result: SessionArchiveHookResult = { enabled: true, archived: 0, errors: [] };
  for (const transcript of listTranscripts()) {
    if (transcript.mtimeMs >= cutoff) continue;
    const existing = readArchiveMeta(transcript.project, transcript.sessionId);
    if (existing && existing.bytes === transcript.size && existing.sourceMtimeMs === transcript.mtimeMs) continue;
    try {
      archiveTranscripts([transcript]);
      result.archived += 1;
    } catch (error) {
      result.errors.push(`${transcript.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}
