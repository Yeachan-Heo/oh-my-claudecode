import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { readTranscript, type TranscriptRead } from '../../../scripts/lib/transcript-reader.mjs';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { runGraders, type GraderOutcome, type Grader } from './graders.js';

// The grading rules follow loom's guide docs/guides/grade-runs-from-ci.md (Apache-2.0): a verdict is stored per
// session, the same verdict again changes nothing, another verdict replaces the stored one, and a session that is
// still open is skipped.
//
// A grade record per session lives at <omc root>/grades/<session id>.json. It holds the last graders run
// (with the SHA-256 of the transcript and of the grader file) and the last external verdict (CI).
// A transcript changed within the active window is skipped: the session may still be running.
export const DEFAULT_ACTIVE_WINDOW_SECONDS = 120;

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface SessionRef {
  sessionId: string;
  file: string;
}

export interface StoredGraders {
  transcriptSha256: string;
  gradersSha256: string;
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

function isActive(file: string, timing: GradeTiming): boolean {
  return timing.now - statSync(file).mtimeMs < timing.activeWindowSeconds * 1000;
}

function sha256Of(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Runs the graders on one session. The record is written only when the transcript or the graders differ from the stored run.
export async function gradeWithGraders(
  ref: SessionRef,
  graders: Grader[],
  gradersSha256: string,
  gradesDir: string,
  timing: GradeTiming,
): Promise<SessionGradeResult> {
  const { sessionId, file } = ref;

  let transcript: TranscriptRead;
  let raw: Buffer;
  try {
    // The file can disappear between the listing and this check (a cleanup of the host): that is unreadable, not a crash.
    if (isActive(file, timing)) return { sessionId, status: 'skipped_active' };
    transcript = await readTranscript(file);
    raw = readFileSync(file);
  } catch (error) {
    return { sessionId, status: 'unreadable', message: messageOf(error) };
  }

  const transcriptSha256 = sha256Of(raw);
  const record = readGradeRecord(gradesDir, sessionId);
  const stored = record.graders;
  if (stored && stored.transcriptSha256 === transcriptSha256 && stored.gradersSha256 === gradersSha256) {
    return { sessionId, status: 'unchanged', passed: stored.passed, graders: stored.results };
  }

  let results: GraderOutcome[];
  try {
    results = runGraders(graders, transcript);
  } catch (error) {
    // A grader that could not run leaves no record: the session stays ungraded and the next run tries again.
    return { sessionId, status: 'unreadable', message: messageOf(error) };
  }
  const passed = results.every((result) => result.passed);
  writeGradeRecord(gradesDir, {
    ...record,
    graders: { transcriptSha256, gradersSha256, passed, results, gradedAt: new Date(timing.now).toISOString() },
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
    active = isActive(file, timing);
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
