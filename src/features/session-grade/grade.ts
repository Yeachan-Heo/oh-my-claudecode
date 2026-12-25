import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { basename, dirname, join } from 'path';
import { readTranscript, type TranscriptEntry, type TranscriptRead } from '../../../scripts/lib/transcript-reader.mjs';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { runGraders, type GradeSource, type GraderOutcome, type Grader } from './graders.js';

// The grading rules follow loom's guide docs/guides/grade-runs-from-ci.md (Apache-2.0): a verdict is stored per
// session, the same verdict again changes nothing, another verdict replaces the stored one, and a session that is
// still open is skipped.
//
// A grade record per session lives at <omc root>/grades/<session id>.json. It holds the last graders run
// (with the SHA-256 of the session and of the grader file) and the last external verdict (CI).
// A session is its main transcript and the subagent transcripts beside it (<session>/subagents/agent-*.jsonl).
// A session changed within the active window is skipped: it may still be running.
export const DEFAULT_ACTIVE_WINDOW_SECONDS = 120;

// Version of the grader rules. A record stored by other rules holds results the current rules would not give, so it is graded again.
export const GRADER_RULES_VERSION = 3;

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface SessionRef {
  sessionId: string;
  file: string;
}

export interface StoredGraders {
  transcriptSha256: string;
  gradersSha256: string;
  rules: number;
  passed: boolean;
  results: GraderOutcome[];
  gradedAt: string;
}

export type Verdict = 'pass' | 'fail';

export interface ExternalGrade {
  grade: Verdict;
  source: string;
  ref: string;
  reason: string | null;
  gradedAt: string;
}

export interface GradeRecord {
  sessionId: string;
  graders: StoredGraders | null;
  external: ExternalGrade | null;
}

export interface SessionGradeResult {
  sessionId: string;
  status: 'graded' | 'unchanged' | 'skipped_active' | 'unreadable';
  // Set for a graders run: whether every grader passed.
  passed?: boolean;
  graders?: GraderOutcome[];
  // Set for an external verdict.
  grade?: Verdict;
  message?: string;
}

export interface GradeTiming {
  now: number;
  activeWindowSeconds: number;
}

export function assertSessionId(sessionId: string): void {
  if (!SESSION_ID.test(sessionId)) throw new Error(`invalid session id: ${sessionId}`);
}

function recordPath(gradesDir: string, sessionId: string): string {
  return join(gradesDir, `${sessionId}.json`);
}

export function readGradeRecord(gradesDir: string, sessionId: string): GradeRecord {
  assertSessionId(sessionId);
  const file = recordPath(gradesDir, sessionId);
  const empty: GradeRecord = { sessionId, graders: null, external: null };
  if (!existsSync(file)) return empty;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    // A damaged or foreign file counts as no record: the session is graded again and the file is replaced.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return empty;
    return { ...(parsed as GradeRecord), sessionId };
  } catch {
    return empty;
  }
}

function writeGradeRecord(gradesDir: string, record: GradeRecord): void {
  atomicWriteJsonSync(recordPath(gradesDir, record.sessionId), record);
}

// The entries of all transcripts in time order. The sort is stable: an entry without a timestamp takes the time of the entry
// before it in its file, so it stays after that entry, and entries of equal time keep the order of the files.
function entriesInTimeOrder(reads: TranscriptRead[]): TranscriptEntry[] {
  const timed: Array<{ entry: TranscriptEntry; time: number }> = [];
  for (const read of reads) {
    let time = Number.NEGATIVE_INFINITY;
    for (const entry of read.entries) {
      const parsed = entry.ts === null ? Number.NaN : Date.parse(entry.ts);
      if (!Number.isNaN(parsed)) time = parsed;
      timed.push({ entry, time });
    }
  }
  timed.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return timed.map(({ entry }) => entry);
}

// The main transcript first, then the subagent transcripts of the session in name order.
function sessionFilesOf(file: string): string[] {
  const dir = join(dirname(file), basename(file, '.jsonl'), 'subagents');
  const subagents = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^agent-.*\.jsonl$/.test(entry.name))
      .map((entry) => join(dir, entry.name))
      .sort()
    : [];
  return [file, ...subagents];
}

// The session is active while any of its files changed within the window.
function isActive(files: string[], timing: GradeTiming): boolean {
  const newest = Math.max(...files.map((file) => statSync(file).mtimeMs));
  return timing.now - newest < timing.activeWindowSeconds * 1000;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface SessionRead {
  source: GradeSource;
  sha256: string;
}

// Reads the main transcript and its subagent transcripts. The hash covers the bytes of all of them, so a change in any file is graded again.
async function readSession(files: string[]): Promise<SessionRead> {
  const reads = await Promise.all(files.map((file, index) => readTranscript(file, { agent: index === 0 ? null : basename(file, '.jsonl') })));
  const digest = createHash('sha256');
  for (const file of files) digest.update(readFileSync(file));
  return {
    source: {
      entries: entriesInTimeOrder(reads),
      lastAssistantText: reads[0].lastAssistantText,
      filesTouched: [...new Set(reads.flatMap((read) => read.filesTouched))],
    },
    sha256: digest.digest('hex'),
  };
}

// Runs the graders on one session. The record is written only when the session or the graders differ from the stored run.
export async function gradeWithGraders(
  ref: SessionRef,
  graders: Grader[],
  gradersSha256: string,
  gradesDir: string,
  timing: GradeTiming,
): Promise<SessionGradeResult> {
  const { sessionId, file } = ref;

  let session: SessionRead;
  try {
    const files = sessionFilesOf(file);
    // A file can disappear between the listing and this check (a cleanup of the host): that is unreadable, not a crash.
    if (isActive(files, timing)) return { sessionId, status: 'skipped_active' };
    session = await readSession(files);
  } catch (error) {
    return { sessionId, status: 'unreadable', message: messageOf(error) };
  }

  const record = readGradeRecord(gradesDir, sessionId);
  const stored = record.graders;
  if (
    stored &&
    stored.transcriptSha256 === session.sha256 &&
    stored.gradersSha256 === gradersSha256 &&
    stored.rules === GRADER_RULES_VERSION
  ) {
    return { sessionId, status: 'unchanged', passed: stored.passed, graders: stored.results };
  }

  let results: GraderOutcome[];
  try {
    results = runGraders(graders, session.source);
  } catch (error) {
    // A grader that could not run leaves no record: the session stays ungraded and the next run tries again.
    return { sessionId, status: 'unreadable', message: messageOf(error) };
  }
  const passed = results.every((result) => result.passed);
  // The record is read again before it is written: an external verdict stored while the graders ran must survive.
  writeGradeRecord(gradesDir, {
    ...readGradeRecord(gradesDir, sessionId),
    graders: {
      transcriptSha256: session.sha256,
      gradersSha256,
      rules: GRADER_RULES_VERSION,
      passed,
      results,
      gradedAt: new Date(timing.now).toISOString(),
    },
  });
  return { sessionId, status: 'graded', passed, graders: results };
}

export interface ExternalVerdict {
  grade: Verdict;
  source: string;
  ref: string;
  reason: string | null;
}

// Stores an external verdict (CI). The same verdict, source, ref and reason again changes nothing; another one replaces the stored one.
export function recordExternalGrade(
  ref: SessionRef,
  verdict: ExternalVerdict,
  gradesDir: string,
  timing: GradeTiming,
): SessionGradeResult {
  const { sessionId, file } = ref;
  let active: boolean;
  try {
    active = isActive(sessionFilesOf(file), timing);
  } catch (error) {
    return { sessionId, status: 'unreadable', message: messageOf(error) };
  }
  if (active) return { sessionId, status: 'skipped_active' };

  const record = readGradeRecord(gradesDir, sessionId);
  const stored = record.external;
  if (
    stored &&
    stored.grade === verdict.grade &&
    stored.source === verdict.source &&
    stored.ref === verdict.ref &&
    stored.reason === verdict.reason
  ) {
    return { sessionId, status: 'unchanged', grade: stored.grade };
  }

  writeGradeRecord(gradesDir, {
    ...record,
    external: { ...verdict, gradedAt: new Date(timing.now).toISOString() },
  });
  return { sessionId, status: 'graded', grade: verdict.grade };
}

// Exit code of a grade run: 1 when a grader failed; 2 when nothing was recorded or a transcript could not be read; 0 otherwise.
export function gradeExitCode(results: SessionGradeResult[]): number {
  if (results.some((result) => result.passed === false)) return 1;
  const recorded = results.some((result) => result.status === 'graded' || result.status === 'unchanged');
  const unreadable = results.some((result) => result.status === 'unreadable');
  return recorded && !unreadable ? 0 : 2;
}
