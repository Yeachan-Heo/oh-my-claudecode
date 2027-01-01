/**
 * `omc doctor cache` - the SessionStart context of the last runs: which sections change between runs and where they stand, and
 * the share of the first turn of the last sessions of this project that is read from the prompt cache.
 *
 * The runs are the fingerprint lines of scripts/lib/start-fingerprint.mjs. The sessions are the transcripts of this project,
 * read with the session transcript reader (scripts/lib/transcript-reader.mjs).
 */

import { statSync } from 'fs';
import { basename, resolve } from 'path';
import { readTranscript } from '../../../scripts/lib/transcript-reader.mjs';
import {
  readStartFingerprintRuns,
  sectionReport,
  startFingerprintPath,
  type SectionEntry,
} from '../../../scripts/lib/start-fingerprint.mjs';
import { buildCurrentProjectTargets } from '../../features/session-history-search/index.js';
import { isSessionTranscript, type SessionTranscriptRef } from '../../features/session-history-search/transcript.js';
import { getOmcRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import { colors } from '../utils/formatting.js';

const DEFAULT_RUNS = 10;
const DEFAULT_SESSIONS = 10;

export interface DoctorCacheOptions {
  json?: boolean;
  /** How many of the last start runs the section table covers. */
  runs?: number;
  /** How many of the last sessions of this project the first-turn table covers. */
  sessions?: number;
}

export interface FirstTurnCache {
  session: string;
  read: number;
  creation: number;
  /** Share of the cached input that was read rather than written: read / (read + creation). Null when neither is counted. */
  share: number | null;
}

export interface CacheReport {
  file: string;
  runs: number;
  sections: SectionEntry[];
  warnings: string[];
  firstTurns: FirstTurnCache[];
}

export function cacheShare(read: number, creation: number): number | null {
  const total = read + creation;
  return total > 0 ? read / total : null;
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// A count option: a positive whole number, or the default when the value is missing or not one.
function limitOf(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

// The usage of the first assistant row of a session, main thread only. Null when the session has no such row.
async function firstTurnOf(ref: SessionTranscriptRef): Promise<FirstTurnCache | null> {
  const { entries } = await readTranscript(ref.file);
  const row = entries.find((entry) => entry.role === 'assistant' && entry.usage !== null && entry.agent === null && !entry.isSidechain);
  if (!row?.usage) return null;
  const read = countOf(row.usage.cache_read_input_tokens);
  const creation = countOf(row.usage.cache_creation_input_tokens);
  return { session: ref.sessionId, read, creation, share: cacheShare(read, creation) };
}

// The newest sessions of the project at cwd first. The project is the one the doctor is pointed at, so its transcripts are
// read directly rather than through the working directory trust of the session tools. Subagent transcripts are not sessions:
// they are filtered before the limit, so they take no place in it.
function newestSessions(cwd: string, limit: number): SessionTranscriptRef[] {
  return buildCurrentProjectTargets(resolveToWorktreeRoot(resolve(cwd)))
    .filter((target) => target.sourceType === 'project-transcript' && isSessionTranscript(target.filePath))
    .map((target) => ({ sessionId: basename(target.filePath, '.jsonl'), file: target.filePath }))
    .map((ref) => ({ ref, mtime: statSync(ref.file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit)
    .map((item) => item.ref);
}

function renderReport(report: CacheReport): string {
  const lines = [colors.bold(`Start context: last ${report.runs} run(s) (${report.file})`)];
  if (report.sections.length === 0) lines.push('  no start runs recorded yet; recording is turned on by OMC_START_FINGERPRINT=1');
  for (const section of report.sections) {
    const state = section.variable ? colors.yellow('variable') : colors.green('stable');
    lines.push(`  ${section.marker}  ${section.changed} of ${section.windowRuns} runs changed  ${section.bytes} bytes  position ${section.position}  ${state}`);
  }
  for (const warning of report.warnings) lines.push(colors.yellow(`  warning: ${warning}`));
  lines.push(colors.bold('First turn cache read (last sessions of this project)'));
  if (report.firstTurns.length === 0) lines.push('  no session with a usage row');
  for (const turn of report.firstTurns) {
    const share = turn.share === null ? 'n/a' : `${Math.round(turn.share * 100)}%`;
    lines.push(`  ${turn.session}  read ${turn.read}  created ${turn.creation}  share ${share}`);
  }
  return lines.join('\n');
}

/** `omc doctor cache`. Always exits 0: the report describes the start context, it does not gate anything. */
export async function doctorCacheCommand(options: DoctorCacheOptions, cwd: string = process.cwd()): Promise<number> {
  const file = startFingerprintPath(getOmcRoot(resolveToWorktreeRoot(cwd)));
  const runs = readStartFingerprintRuns(file).slice(-limitOf(options.runs, DEFAULT_RUNS));
  const sections = sectionReport(runs);
  const firstTurns: FirstTurnCache[] = [];
  for (const ref of newestSessions(cwd, limitOf(options.sessions, DEFAULT_SESSIONS))) {
    const turn = await firstTurnOf(ref);
    if (turn) firstTurns.push(turn);
  }
  const report: CacheReport = {
    file,
    runs: runs.length,
    sections: sections.sections,
    warnings: sections.warnings,
    firstTurns,
  };
  console.log(options.json ? JSON.stringify(report, null, 2) : renderReport(report));
  return 0;
}
