import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { parseSinceSpec } from '../../features/session-history-search/index.js';
import {
  listSessionTranscripts,
  lookupSession,
  messageOf,
  runSessionCommand,
  type LoggerLike,
  type TranscriptScope,
} from '../../features/session-history-search/transcript.js';
import { parseGraders, type Grader } from '../../features/session-grade/graders.js';
import {
  DEFAULT_ACTIVE_WINDOW_SECONDS,
  gradeExitCode,
  gradeWithGraders,
  readGradeRecord,
  recordExternalGrade,
  type ExternalVerdict,
  type SessionGradeResult,
  type SessionRef,
} from '../../features/session-grade/grade.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot, resolveToWorktreeRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';

export interface SessionGradeOptions extends TranscriptScope {
  graders?: string;
  grade?: string;
  source?: string;
  ref?: string;
  reason?: string;
  all?: boolean;
  since?: string;
  activeWindow?: number;
  json?: boolean;
  out?: string;
}

// What the run does with every session: judge its transcript with graders, or store an external verdict.
type GradeRequest =
  | { mode: 'graders'; graders: Grader[]; gradersSha256: string }
  | { mode: 'external'; verdict: ExternalVerdict };

export function gradesDirOf(workingDirectory: string | undefined): string {
  return join(getOmcRoot(resolveToWorktreeRoot(validateWorkingDirectory(workingDirectory))), 'grades');
}

function listGraderFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort()
    .map((name) => join(dir, name));
}

// Graders of one file, or of every JSON file of a directory in name order. The hash covers the bytes read.
function loadGraders(path: string): { graders: Grader[]; sha256: string } {
  const files = statSync(path).isDirectory() ? listGraderFiles(path) : [path];
  if (files.length === 0) throw new Error(`no grader files in ${path}`);
  const hash = createHash('sha256');
  const graders: Grader[] = [];
  for (const file of files) {
    const raw = readFileSync(file);
    hash.update(raw).update('\u0000');
    try {
      graders.push(...parseGraders(JSON.parse(raw.toString('utf-8'))));
    } catch (error) {
      throw new Error(`${file}: ${messageOf(error)}`);
    }
  }
  if (graders.length === 0) throw new Error(`no graders in ${path}`);
  return { graders, sha256: hash.digest('hex') };
}

function requestOf(options: SessionGradeOptions): GradeRequest {
  if (options.graders !== undefined && options.grade !== undefined) throw new Error('use either --graders or --grade, not both');
  if (options.grade !== undefined) {
    const grade = options.grade === 'pass' ? 'pass' : options.grade === 'fail' ? 'fail' : undefined;
    if (grade === undefined) throw new Error('--grade must be pass or fail');
    if (!options.source || !options.ref) throw new Error('--grade needs --source <name> and --ref <url>');
    return { mode: 'external', verdict: { grade, source: options.source, ref: options.ref, reason: options.reason ?? null } };
  }
  if (options.graders === undefined) throw new Error('give --graders <file or directory> or --grade pass|fail');
  const loaded = loadGraders(options.graders);
  return { mode: 'graders', graders: loaded.graders, gradersSha256: loaded.sha256 };
}

function sinceEpochOf(since: string): number {
  const epoch = parseSinceSpec(since);
  if (epoch === undefined) throw new Error(`invalid --since: ${since}`);
  return epoch;
}

// The sessions of this run: one by id or transcript path, or every project transcript changed since --since with --all.
// Subagent transcripts sit under <session>/subagents and are not sessions of their own.
function refsOf(target: string | undefined, options: SessionGradeOptions): SessionRef[] {
  const scope: TranscriptScope = { workingDirectory: options.workingDirectory };
  if (options.all) {
    if (target !== undefined) throw new Error('give either a session or --all, not both');
    if (options.grade !== undefined) throw new Error('--grade records one session: give its id or path');
    if (options.since === undefined) throw new Error('--all needs --since <duration or date>');
    const since = sinceEpochOf(options.since);
    return listSessionTranscripts(scope).filter(
      (ref) => basename(dirname(ref.file)) !== 'subagents' && statSync(ref.file).mtimeMs >= since,
    );
  }
  if (options.since !== undefined) throw new Error('--since goes with --all');
  if (target === undefined) throw new Error('give a session id or path, or --all --since <duration>');
  if (target.endsWith('.jsonl') && existsSync(target)) {
    return [{ sessionId: basename(target, '.jsonl'), file: resolve(target) }];
  }
  const lookup = lookupSession(target, scope);
  if (!lookup.ok) throw new Error(lookup.message);
  return [lookup.ref];
}

function idsWith(results: SessionGradeResult[], status: SessionGradeResult['status']): string[] {
  return results.filter((result) => result.status === status).map((result) => result.sessionId);
}

function formatResult(result: SessionGradeResult): string {
  switch (result.status) {
    case 'graded': {
      if (result.graders === undefined) return `${result.sessionId}: graded ${result.grade}`;
      const failed = result.graders.filter((grader) => !grader.passed);
      const head = `${result.sessionId}: graded, ${result.graders.length - failed.length} of ${result.graders.length} graders passed`;
      return [head, ...failed.map((grader) => `  FAIL ${grader.type}: ${grader.detail}`)].join('\n');
    }
    case 'unchanged':
      return `${result.sessionId}: unchanged`;
    case 'skipped_active':
      return `${result.sessionId}: skipped, the transcript changed within the active window`;
    case 'unreadable':
      return `${result.sessionId}: unreadable transcript: ${result.message}`;
  }
}

// Grades one session, or every session of --all, and prints the result. Returns the exit code of gradeExitCode.
export async function sessionGradeCommand(
  target: string | undefined,
  options: SessionGradeOptions,
  logger: LoggerLike = console,
): Promise<number> {
  return runSessionCommand(logger, async () => {
    const request = requestOf(options);
    const refs = refsOf(target, options);
    const timing = { now: Date.now(), activeWindowSeconds: options.activeWindow ?? DEFAULT_ACTIVE_WINDOW_SECONDS };
    const gradesDir = gradesDirOf(options.workingDirectory);

    const results: SessionGradeResult[] = [];
    for (const ref of refs) {
      results.push(request.mode === 'graders'
        ? await gradeWithGraders(ref, request.graders, request.gradersSha256, gradesDir, timing)
        : recordExternalGrade(ref, request.verdict, gradesDir, timing));
    }

    const report = {
      graded: idsWith(results, 'graded'),
      unchanged: idsWith(results, 'unchanged'),
      skipped_active: idsWith(results, 'skipped_active'),
      results,
    };
    const json = JSON.stringify(report, null, 2);
    if (options.out) atomicWriteFileSync(resolve(options.out), `${json}\n`);
    if (options.json) {
      logger.log(json);
    } else {
      logger.log(results.length === 0 ? 'no sessions to grade' : results.map(formatResult).join('\n'));
    }
    return gradeExitCode(results);
  });
}

export interface SessionGradesOptions {
  json?: boolean;
  workingDirectory?: string;
}

// Prints the grades stored for one session: the last graders run and the last external verdict.
export async function sessionGradesCommand(
  sessionId: string,
  options: SessionGradesOptions,
  logger: LoggerLike = console,
): Promise<number> {
  return runSessionCommand(logger, async () => {
    const record = readGradeRecord(gradesDirOf(options.workingDirectory), sessionId);
    if (options.json) {
      logger.log(JSON.stringify(record, null, 2));
      return 0;
    }
    const lines: string[] = [];
    if (record.graders) {
      const { passed, results, gradedAt } = record.graders;
      lines.push(`graders: ${passed ? 'passed' : 'failed'} (${results.length} graders, graded ${gradedAt})`);
    }
    if (record.external) {
      const { grade, source, ref, reason, gradedAt } = record.external;
      const note = reason ? `, ${reason}` : '';
      lines.push(`verdict: ${grade} (source ${source}, ref ${ref}${note}, graded ${gradedAt})`);
    }
    logger.log(lines.length > 0 ? lines.join('\n') : `no grades for ${sessionId}`);
    return 0;
  });
}
