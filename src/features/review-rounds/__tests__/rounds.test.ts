/**
 * Review rounds: the round state, the early severity floor, the approach signal, and the docs-nav profile.
 * The review artifacts are written by the test itself, in the shape that report_findings saves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { reviewCommand } from '../../../cli/commands/review.js';
import { z } from 'zod';
import { reportFindingsTool, reviewFilePath, type ReviewVerdict, type StoredFinding } from '../../../tools/review-findings-tools.js';
import { submitReview, type GhRunner } from '../../review-plan/submit.js';
import { approachNote } from '../approach.js';
import { classifyNavDiff, navGlobsSetting } from '../docs-nav.js';
import { roundVerdict } from '../floor.js';
import { readRoundsState, recordRound, roundsStatePath, type RecordResult } from '../index.js';

const SAVED = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
};
const ENV_KEYS = ['OMC_REVIEW_ROUNDS', 'OMC_REVIEW_APPROACH_ROUNDS', 'OMC_REVIEW_NAV_GLOBS', 'OMC_ENABLE_REVIEW_SUBMIT'] as const;
const ORIGINAL_CWD = process.cwd();

let base: string;
let artifact: string;
let artifactWrites = 0;

beforeEach(() => {
  // The project directory holds the OMC state of the test, so it lives under the home directory.
  base = mkdtempSync(join(homedir(), 'review-rounds-'));
  process.chdir(base);
  // The state lives under the omc root of this directory; HOME points there so no real state is touched.
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.CLAUDE_CODE_SESSION_ID = 'sess-1';
  for (const key of ENV_KEYS) delete process.env[key];
  artifact = join(base, 'review.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  process.chdir(ORIGINAL_CWD);
  rmSync(base, { recursive: true, force: true });
  for (const key of ENV_KEYS) delete process.env[key];
  if (SAVED.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = SAVED.HOME;
  if (SAVED.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = SAVED.USERPROFILE;
  if (SAVED.CLAUDE_CODE_SESSION_ID === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = SAVED.CLAUDE_CODE_SESSION_ID;
});

type Severity = StoredFinding['severity'];

function finding(id: string, severity: Severity, extra: Partial<StoredFinding> = {}): StoredFinding {
  return {
    id,
    severity,
    file: 'src/a.ts',
    summary: `Defect ${id}.`,
    shortSummary: `Defect ${id}.`,
    failureScenario: 'Wrong outcome.',
    ...extra,
  };
}

/** A round's findings: CRITICAL and HIGH at HIGH confidence, ids unique to the round. */
function batch(round: number, severities: Severity[]): StoredFinding[] {
  return severities.map((severity, index) =>
    finding(`R${round}-${index}`, severity, severity === 'CRITICAL' || severity === 'HIGH' ? { confidence: 'HIGH' } : {}),
  );
}

function writeArtifact(findings: StoredFinding[], verdict: ReviewVerdict = 'COMMENT'): void {
  const write = ++artifactWrites;
  writeFileSync(
    artifact,
    JSON.stringify({
      schemaVersion: 1,
      reviewId: 'sess-1',
      // Each write has its own time and its own head, so a review written again is a new round unless a test writes the same one.
      updatedAt: new Date(Date.parse('2026-12-18T00:00:00.000Z') + write * 1000).toISOString(),
      headSha: write.toString(16).padStart(40, '0'),
      verdict,
      openQuestions: [],
      findings,
    }),
  );
}

interface RecordCase {
  srcLines?: number;
  floor?: 'auto' | 'suggestion' | 'critical';
  verdict?: ReviewVerdict;
}

function record(pr: number, findings: StoredFinding[], options: RecordCase = {}): RecordResult {
  writeArtifact(findings, options.verdict);
  return recordRound({
    pr,
    artifactFile: artifact,
    srcLines: options.srcLines ?? 50,
    floor: options.floor ?? 'auto',
    cwd: base,
  });
}

/** Five rounds with no findings under an explicit floor, so the next auto round is round 6 with no signal. */
function seedRounds(pr: number, count: number): void {
  for (let round = 0; round < count; round++) record(pr, [], { floor: 'suggestion' });
}

const ids = (items: Array<{ id?: string }>): Array<string | undefined> => items.map((item) => item.id);

describe('review rounds: the round state and the severity floor', () => {
  it('critical floor defers fails-closed plus new-surface blocking findings and MEDIUM and LOW', () => {
    const f1 = finding('F1', 'CRITICAL', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface' });
    const f2 = finding('F2', 'CRITICAL', { confidence: 'HIGH', direction: 'certifies-falsely', baseline: 'new-surface' });
    const f3 = finding('F3', 'CRITICAL', { confidence: 'HIGH' });
    const f4 = finding('F4', 'CRITICAL', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'regression' });
    const f5 = finding('F5', 'HIGH', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface' });
    const f6 = finding('F6', 'MEDIUM');
    const f7 = finding('F7', 'LOW');

    seedRounds(77, 5);
    const result = record(77, [f1, f2, f3, f4, f5, f6, f7], { verdict: 'REQUEST CHANGES' });

    expect(result.round).toBe(6);
    expect(result.floor).toBe('critical');
    expect(result.floorKind).toBe('auto-round-6');
    expect(ids(result.publish)).toEqual(['F2', 'F3', 'F4']);
    expect(ids(result.deferred)).toEqual(['F1', 'F5', 'F6', 'F7']);
    expect(result.deferred[0].tags).toEqual(['fails-closed', 'new-surface']);
    expect(result.verdict).toBe('REQUEST CHANGES');
  });

  it('suggestion floor publishes everything and defers nothing', () => {
    const findings = [finding('F1', 'CRITICAL', { confidence: 'HIGH', direction: 'fails-closed', baseline: 'new-surface' }), finding('F7', 'LOW')];
    seedRounds(78, 5);
    const result = record(78, findings, { floor: 'suggestion' });

    expect(result.floorKind).toBe('explicit');
    expect(ids(result.publish)).toEqual(['F1', 'F7']);
    expect(result.deferred).toEqual([]);
  });

  it('an invalid direction is an error listing the allowed values, and no state file is written', () => {
    const bad = { ...finding('F1', 'HIGH', { confidence: 'HIGH' }), direction: 'fail-closed' } as unknown as StoredFinding;
    writeArtifact([bad]);

    expect(() => recordRound({ pr: 99, artifactFile: artifact, srcLines: 10, floor: 'auto', cwd: base })).toThrow(/certifies-falsely/);
    expect(existsSync(roundsStatePath(99, base))).toBe(false);
  });

  it('a round that defers anything is COMMENT when its publish is clean; only a published blocking finding is REQUEST CHANGES', () => {
    const openQuestion = finding('Q1', 'HIGH', { confidence: 'LOW' });
    expect(roundVerdict([openQuestion], [finding('L1', 'LOW')])).toBe('COMMENT');
    expect(roundVerdict([], [finding('L1', 'LOW')])).toBe('COMMENT');
    expect(roundVerdict([openQuestion], [])).toBe('APPROVE');
  });

  it('record refuses a review without headSha and numbers no round', () => {
    writeFileSync(
      artifact,
      JSON.stringify({ schemaVersion: 1, reviewId: 'sess-1', updatedAt: '2026-12-18T00:00:00.000Z', verdict: 'APPROVE', openQuestions: [], findings: [] }),
    );

    expect(() => recordRound({ pr: 88, artifactFile: artifact, srcLines: 10, floor: 'auto', cwd: base })).toThrow('has no headSha');
    expect(existsSync(roundsStatePath(88, base))).toBe(false);
  });

  it('auto floor engages critical after two flat rounds and latches, then stays critical', () => {
    const results = [
      record(77, batch(1, ['LOW', 'LOW', 'LOW', 'LOW'])),
      record(77, batch(2, ['LOW', 'LOW', 'LOW', 'LOW'])),
      record(77, batch(3, ['LOW', 'LOW', 'LOW', 'LOW', 'LOW'])),
      record(77, batch(4, ['CRITICAL', 'HIGH', 'MEDIUM', 'MEDIUM', 'LOW', 'LOW'])),
      record(77, []),
    ];

    expect(results[0].floor).toBe('suggestion');
    expect(results[0].floorKind).toBe('auto');
    expect(results[1].flatRounds).toBe(0);
    expect(results[2].flatRounds).toBe(1);
    expect(results[2].floor).toBe('suggestion');
    expect(results[3].flatRounds).toBe(2);
    expect(results[3].floor).toBe('critical');
    expect(results[3].floorKind).toBe('auto-signaled');
    expect(ids(results[3].publish)).toEqual(['R4-0', 'R4-1']);
    expect(ids(results[3].deferred)).toEqual(['R4-2', 'R4-3', 'R4-4', 'R4-5']);
    expect(results[4].flatRounds).toBe(2);
    expect(results[4].floor).toBe('critical');
    expect(results[4].floorKind).toBe('auto-signaled');
  });

  it('a volume drop resets the streak, so the auto floor stays at suggestion', () => {
    record(78, batch(1, ['LOW', 'LOW', 'LOW', 'LOW']));
    record(78, batch(2, ['LOW', 'LOW', 'LOW', 'LOW']));
    const third = record(78, batch(3, ['LOW', 'LOW', 'LOW']));
    const fourth = record(78, batch(4, ['LOW', 'LOW', 'LOW', 'LOW', 'LOW', 'LOW']));

    expect(third.flatRounds).toBe(0);
    expect(fourth.flatRounds).toBe(1);
    expect(fourth.floor).toBe('suggestion');
  });

  it('an explicit suggestion floor turns the early floor off', () => {
    record(79, batch(1, ['LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });
    record(79, batch(2, ['LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });
    record(79, batch(3, ['LOW', 'LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });
    const fourth = record(79, batch(4, ['CRITICAL', 'MEDIUM', 'LOW', 'LOW', 'LOW', 'LOW']), { floor: 'suggestion' });

    expect(fourth.floor).toBe('suggestion');
    expect(fourth.flatRounds).toBe(0);
    expect(fourth.deferred).toEqual([]);
  });

  it('a state file that claims more flat rounds than rounds is clipped to the round number on read', () => {
    mkdirSync(dirname(roundsStatePath(80, base)), { recursive: true });
    writeFileSync(
      roundsStatePath(80, base),
      JSON.stringify({
        schemaVersion: 1,
        pr: 80,
        round: 1,
        seenKeys: [],
        rounds: [{ round: 1, fresh: 4, floor: 'suggestion', fingerprint: 'x', verdict: 'APPROVE', publish: [], deferred: [] }],
        flatRounds: 9999,
        latched: false,
      }),
    );

    expect(readRoundsState(80, base).flatRounds).toBe(1);
  });

  it('round numbering and status stay in the state file: status reports the last recorded round', async () => {
    process.env.OMC_REVIEW_ROUNDS = '1';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeArtifact(batch(1, ['LOW']));
    await reviewCommand(['rounds', 'record', '--pr', '81', '--artifact', artifact, '--src-lines', '10'], base);
    log.mockClear();
    await reviewCommand(['rounds', 'status', '--pr', '81', '--json'], base);

    const status = JSON.parse(String(log.mock.calls[0][0])) as { round: number; flatRounds: number };
    expect(status.round).toBe(1);
    expect(status.flatRounds).toBe(0);
  });

  it('keeps the rounds at the root of the repository when they are recorded and read from a subdirectory', () => {
    const repo = join(base, 'repo');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    writeArtifact(batch(1, ['LOW']));

    recordRound({ pr: 82, artifactFile: artifact, srcLines: 10, floor: 'auto', cwd: sub });

    const file = join(repo, '.omc', 'state', 'review-rounds', 'pr-82.json');
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    expect(roundsStatePath(82, sub)).toBe(file);
    expect(readRoundsState(82, repo).round).toBe(1);
  });

  it('without OMC_REVIEW_ROUNDS the rounds commands print disabled, exit 0 and write no state', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeArtifact([finding('F1', 'LOW')]);
    await reviewCommand(['rounds', 'record', '--pr', '77', '--artifact', artifact, '--src-lines', '10'], base);

    expect(log).toHaveBeenCalledWith('disabled');
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(roundsStatePath(77, base))).toBe(false);
  });
});

describe('review rounds: the round state and the severity floor, regressions', () => {
  it('clean rounds in a row are not flat, so two of them do not engage the critical floor', () => {
    record(85, batch(1, ['LOW', 'LOW']));
    record(85, batch(2, ['LOW', 'LOW']));
    const results = [record(85, []), record(85, []), record(85, [])];

    expect(results.map((result) => result.flatRounds)).toEqual([0, 0, 0]);
    expect(results[2].floor).toBe('suggestion');
    expect(results[2].floorKind).toBe('auto');
  });

  it('a reused id is not the same finding: a different defect under it is fresh, the same defect again is not', () => {
    const first = record(86, [finding('F1', 'LOW', { summary: 'Defect one.' })]);
    const reused = record(86, [finding('F1', 'LOW', { summary: 'Defect two.' })]);
    const repeated = record(86, [finding('F1', 'LOW', { summary: 'Defect two.' })]);

    expect([first.fresh, reused.fresh, repeated.fresh]).toEqual([1, 1, 0]);
  });

  it('the same saved review is refused when it is recorded again, and the round count does not move', () => {
    writeArtifact(batch(1, ['LOW']));
    recordRound({ pr: 87, artifactFile: artifact, srcLines: 50, floor: 'auto', cwd: base });

    expect(() => recordRound({ pr: 87, artifactFile: artifact, srcLines: 50, floor: 'auto', cwd: base })).toThrow('already recorded as round 1');
    expect(readRoundsState(87, base).round).toBe(1);
  });

  it('without OMC_REVIEW_ROUNDS every rounds subcommand prints disabled, even with arguments that would fail', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await reviewCommand(['rounds', 'record', '--pr', '77', '--artifact', artifact, '--src-lines', '10', '--severity-floor', 'high'], base);
    await reviewCommand(['rounds', 'status'], base);
    await reviewCommand(['rounds', 'classify'], base);
    await reviewCommand(['rounds'], base);

    expect(log.mock.calls).toEqual([['disabled'], ['disabled'], ['disabled'], ['disabled']]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(existsSync(roundsStatePath(77, base))).toBe(false);
  });
});

describe('review rounds: report_findings, record, save-artifact and submit', () => {
  const PR = 5977;
  const HEAD_A = 'a'.repeat(40);
  const HEAD_B = 'b'.repeat(40);
  const RECORD = ['rounds', 'record', '--pr', String(PR), '--artifact', 'sess-1', '--src-lines', '10'];
  const HIGH = { id: 'F1', severity: 'HIGH', confidence: 'HIGH', file: 'src/a.ts', line: 3, summary: 'Crash on empty input.', failureScenario: 'The parser throws.' };
  const last = (log: { mock: { calls: unknown[][] } }): string => String(log.mock.calls.at(-1)?.[0]);

  beforeEach(() => {
    process.env.OMC_REVIEW_ROUNDS = '1';
    process.env.OMC_ENABLE_REVIEW_SUBMIT = '1';
  });

  /** report_findings as the agent calls it; the reply text names the verdict. */
  async function report(args: Record<string, unknown>): Promise<string> {
    const reply = await reportFindingsTool.handler(args);
    expect(reply.isError).toBeUndefined();
    return reply.content[0].text;
  }

  function writeReportFile(): void {
    writeFileSync(join(base, 'report.md'), '# Review\n');
  }

  /** A fake gh for submitReview: the pull request is at HEAD_A with no changed file and no earlier review. Every call is recorded. */
  function fakeGh(calls: Array<{ args: string[]; input?: string }>): GhRunner {
    return (args, input) => {
      calls.push({ args, input });
      const key = args.join(' ');
      const body =
        key.includes('--method POST') ? { id: 9 }
          : key === 'api user' ? { login: 'omc-bot' }
            : key.includes('/reviews?') || key.includes('/files?') ? []
              : { head: { sha: HEAD_A } };
      return { status: 0, stdout: JSON.stringify(body), stderr: '' };
    };
  }

  function submitSavedReview(calls: Array<{ args: string[]; input?: string }>) {
    writeFileSync(join(base, 'plan.json'), JSON.stringify({ head: HEAD_A, units: [], excluded: [], uncovered: [] }));
    return submitReview({
      repo: 'o/r',
      pr: PR,
      artifactFile: reviewFilePath('sess-1', base),
      planFile: join(base, 'plan.json'),
      cwd: base,
      round: 1,
      dryRun: false,
      gh: fakeGh(calls),
      warn: () => undefined,
    });
  }

  it('a review saved again keeps its round, and a review of a new head starts one', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeReportFile();

    await report({ headSha: HEAD_A, findings: [HIGH] });
    await reviewCommand(RECORD, base);
    expect((JSON.parse(last(log)) as { round: number }).round).toBe(1);

    await report({ headSha: HEAD_A, findings: [{ ...HIGH, outcome: 'fixed' }] });
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect(error).toHaveBeenLastCalledWith('this review is already recorded as round 1');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    log.mockClear();
    await reviewCommand(['rounds', 'status', '--pr', String(PR), '--json'], base);
    expect((JSON.parse(last(log)) as { round: number }).round).toBe(1);

    await report({ headSha: HEAD_B, findings: [HIGH] });
    await reviewCommand(RECORD, base);
    expect((JSON.parse(last(log)) as { round: number }).round).toBe(2);
  });

  it('a clean docs-nav review is COMMENT through record and submit, never APPROVE', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeReportFile();

    expect(await report({ headSha: HEAD_A, profile: 'docs-nav', findings: [] })).toContain('verdict COMMENT');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect((JSON.parse(last(log)) as { verdict: string }).verdict).toBe('COMMENT');

    const calls: Array<{ args: string[]; input?: string }> = [];
    expect(submitSavedReview(calls).event).toBe('COMMENT');
    const post = calls.find((call) => call.args.includes('POST'));
    expect(JSON.parse(post?.input ?? '{}')).toMatchObject({ event: 'COMMENT', commit_id: HEAD_A });
  });

  it('a fails-closed new-surface finding deferred at the critical floor: the round and submit are COMMENT, not REQUEST CHANGES', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeReportFile();
    const deferred = {
      id: 'D1',
      severity: 'CRITICAL',
      confidence: 'HIGH',
      direction: 'fails-closed',
      baseline: 'new-surface',
      file: 'src/b.ts',
      summary: 'Refuses valid input.',
      failureScenario: 'Valid input is rejected.',
    };

    expect(await report({ headSha: HEAD_A, findings: [deferred] })).toContain('verdict REQUEST CHANGES');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand([...RECORD, '--severity-floor', 'critical'], base);
    const round = JSON.parse(last(log)) as { publish: unknown[]; deferred: Array<{ id: string; tags: string[] }>; verdict: string };
    expect(round.publish).toEqual([]);
    expect(round.deferred.map((item) => item.id)).toEqual(['D1']);
    expect(round.deferred[0].tags).toEqual(['fails-closed', 'new-surface']);
    expect(round.verdict).toBe('COMMENT');

    log.mockClear();
    await reviewCommand(['rounds', 'status', '--pr', String(PR), '--json'], base);
    const status = JSON.parse(last(log)) as { rounds: Array<{ verdict: string; publish: unknown[]; deferred: Array<{ id: string }> }> };
    expect(status.rounds[0]).toMatchObject({ verdict: 'COMMENT', publish: [] });
    expect(status.rounds[0].deferred[0].id).toBe('D1');

    const calls: Array<{ args: string[]; input?: string }> = [];
    // The saved review counts the deferred finding in its own verdict; with the round recorded, submit posts the round's COMMENT.
    expect(submitSavedReview(calls).event).toBe('COMMENT');
    expect(JSON.parse(calls.find((call) => call.args.includes('POST'))?.input ?? '{}')).toMatchObject({ event: 'COMMENT' });
  });

  it('a profile added after a recorded review updates the round, and submit posts its COMMENT', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeReportFile();

    expect(await report({ headSha: HEAD_A, findings: [] })).toContain('verdict APPROVE');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect((JSON.parse(last(log)) as { verdict: string }).verdict).toBe('APPROVE');

    expect(await report({ headSha: HEAD_A, profile: 'docs-nav', findings: [] })).toContain('verdict COMMENT');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect(JSON.parse(last(log))).toMatchObject({ round: 1, updated: true, verdict: 'COMMENT' });

    log.mockClear();
    await reviewCommand(['rounds', 'status', '--pr', String(PR), '--json'], base);
    expect(JSON.parse(last(log))).toMatchObject({ rounds: [{ round: 1, profile: 'docs-nav', verdict: 'COMMENT' }] });

    const calls: Array<{ args: string[]; input?: string }> = [];
    expect(submitSavedReview(calls).event).toBe('COMMENT');
    expect(JSON.parse(calls.find((call) => call.args.includes('POST'))?.input ?? '{}')).toMatchObject({ event: 'COMMENT' });
  });

  it('a docs-nav round is not updated to full: the review is refused, and the round and submit stay COMMENT', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeReportFile();

    expect(await report({ headSha: HEAD_A, profile: 'docs-nav', findings: [] })).toContain('verdict COMMENT');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect((JSON.parse(last(log)) as { verdict: string }).verdict).toBe('COMMENT');

    expect(await report({ headSha: HEAD_A, profile: 'full', findings: [] })).toContain('verdict APPROVE');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect(error).toHaveBeenLastCalledWith('this review is already recorded as round 1');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    log.mockClear();
    await reviewCommand(['rounds', 'status', '--pr', String(PR), '--json'], base);
    expect(JSON.parse(last(log))).toMatchObject({ rounds: [{ round: 1, profile: 'docs-nav', verdict: 'COMMENT' }] });

    const calls: Array<{ args: string[]; input?: string }> = [];
    expect(submitSavedReview(calls).event).toBe('COMMENT');
  });

  it('a saved profile stays for the same head, so the outcomes call without a profile is still COMMENT and submit keeps REQUEST CHANGES', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeReportFile();

    expect(await report({ headSha: HEAD_A, profile: 'docs-nav', findings: [HIGH] })).toContain('verdict REQUEST CHANGES');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);
    await reviewCommand(RECORD, base);
    expect((JSON.parse(last(log)) as { verdict: string }).verdict).toBe('REQUEST CHANGES');

    const outcomes = [{ ...HIGH, outcome: 'fixed' }];
    const refused = await reportFindingsTool.handler({ findings: outcomes });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('headSha is required');

    expect(await report({ headSha: HEAD_A, findings: outcomes })).toContain('verdict COMMENT');
    await reviewCommand(['save-artifact', 'sess-1', join(base, 'report.md')], base);

    const calls: Array<{ args: string[]; input?: string }> = [];
    expect(submitSavedReview(calls).event).toBe('REQUEST_CHANGES');
    expect(JSON.parse(calls.find((call) => call.args.includes('POST'))?.input ?? '{}')).toMatchObject({ event: 'REQUEST_CHANGES' });
  });

  it('the direction and baseline fields say what their values mean', () => {
    // The findings element is a union of two shapes (with and without the axes): read the fields through a record type.
    const item: Record<string, z.ZodTypeAny> = reportFindingsTool.schema.findings.element.shape;

    expect(item.direction?.description).toContain('certifies-falsely: the code reports a success that is not true');
    expect(item.direction?.description).toContain('fails-closed: the code refuses or stops where it should go on');
    expect(item.baseline?.description).toContain('regression: behavior that worked before now breaks');
    expect(item.baseline?.description).toContain('new-surface: behavior with no prior version is added');
  });
});

describe('review rounds: the approach signal', () => {
  /** Rounds 1 to lastRound on one PR: round 1 has src0 lines, the last round has lastSrc lines and lastFindings (LOW by default). */
  function reachRound(pr: number, src0: number, lastRound: number, lastSrc: number, lastFindings?: StoredFinding[]): RecordResult {
    let result: RecordResult | undefined;
    for (let round = 1; round <= lastRound; round++) {
      const last = round === lastRound;
      result = record(pr, last && lastFindings ? lastFindings : batch(round, ['LOW']), { srcLines: round === 1 ? src0 : last ? lastSrc : src0 });
    }
    if (result === undefined) throw new Error('no rounds recorded');
    return result;
  }

  it('adds an advisory note at round 5 when the verdict is not APPROVE and the source diff reaches three times the base', () => {
    // Round 5 runs at the critical floor, so its LOW finding is deferred: nothing is published and the round is COMMENT.
    const result = reachRound(90, 120, 5, 360);
    expect(result.round).toBe(5);
    expect(result.approachNote).toBeTypeOf('string');
    expect(result.verdict).toBe('COMMENT');
    expect(result.publish).toEqual([]);
  });

  it('gives no note one line below the threshold, at APPROVE, or before round 5', () => {
    expect(reachRound(91, 120, 5, 359).approachNote).toBeUndefined();
    // An open question (HIGH at LOW confidence) is published and does not gate: the round is APPROVE.
    const atApprove = reachRound(92, 120, 5, 360, [finding('Q1', 'HIGH', { confidence: 'LOW' })]);
    expect(atApprove.verdict).toBe('APPROVE');
    expect(atApprove.approachNote).toBeUndefined();
    expect(reachRound(93, 120, 4, 360).approachNote).toBeUndefined();
  });

  it('gives no note when the diff is 100 lines or fewer, even at three times the base', () => {
    expect(reachRound(94, 20, 5, 90).approachNote).toBeUndefined();
  });

  it('the round threshold is OMC_REVIEW_APPROACH_ROUNDS, default 5', () => {
    process.env.OMC_REVIEW_APPROACH_ROUNDS = '4';
    expect(reachRound(95, 120, 4, 360).approachNote).toBeTypeOf('string');
  });

  it('gives no note for a round without findings, whatever the verdict', () => {
    const input = { verdict: 'COMMENT' as const, round: 5, approachRounds: 5, src0: 120, srcLines: 360 };
    expect(approachNote({ ...input, findings: 0 })).toBeUndefined();
    expect(approachNote({ ...input, findings: 1 })).toBeTypeOf('string');
  });

  it('a damaged state file counts as round 1 with no signal', () => {
    mkdirSync(dirname(roundsStatePath(96, base)), { recursive: true });
    writeFileSync(roundsStatePath(96, base), '{not json');

    const result = record(96, [], { srcLines: 360, verdict: 'REQUEST CHANGES' });
    expect(result.round).toBe(1);
    expect(result.approachNote).toBeUndefined();
  });
});

describe('review rounds: the docs-nav profile', () => {
  /** A git-style single-file diff of the lines between old and new, with up to three lines of context on each side. */
  function diffOf(path: string, oldText: string, newText: string): string {
    const a = oldText.split('\n');
    const b = newText.split('\n');
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let s = 0;
    while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    const start = p - Math.min(p, 3);
    const tail = Math.min(s, 3);
    const body = [
      ...a.slice(start, p).map((line) => ` ${line}`),
      ...a.slice(p, a.length - s).map((line) => `-${line}`),
      ...b.slice(p, b.length - s).map((line) => `+${line}`),
      ...a.slice(a.length - s, a.length - s + tail).map((line) => ` ${line}`),
    ];
    const oldCount = a.length - s + tail - start;
    const newCount = b.length - s + tail - start;
    return [
      `diff --git a/${path} b/${path}`,
      'index 1111111..2222222 100644',
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${start + 1},${oldCount} +${start + 1},${newCount} @@`,
      ...body,
      '',
    ].join('\n');
  }

  function writeRepoFile(rel: string, text: string): void {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), text);
  }

  const OLD = `export default {
  intro: 'Intro',
  api: {
    title: 'API',
    display: 'normal',
  },
}
`;
  const LABELS_ONLY = OLD.replace("'Intro'", "'Getting started'").replace("'normal'", "'hidden'");
  const REL = 'docs/guide/_meta.ts';

  function classifyChange(oldText: string, newText: string, rel = REL): string {
    writeRepoFile(rel, newText);
    return classifyNavDiff(diffOf(rel, oldText, newText), { cwd: base, globs: ['docs/**/_meta.ts'] });
  }

  it('classifies a label and display change on a plain _meta.ts as docs-nav', () => {
    expect(classifyChange(OLD, LABELS_ONLY)).toBe('docs-nav');
  });

  it('classifies a nested title change as docs-nav', () => {
    expect(classifyChange(OLD, OLD.replace("'API'", "'Application'"))).toBe('docs-nav');
  });

  it('classifies an added import as full', () => {
    expect(classifyChange(OLD, `import x from './x';\n${LABELS_ONLY}`)).toBe('full');
  });

  it('classifies swapped keys as full', () => {
    const swapped = `export default {
  api: {
    title: 'API',
    display: 'normal',
  },
  intro: 'Intro',
}
`;
    expect(classifyChange(OLD, swapped)).toBe('full');
  });

  it('classifies a new key as full', () => {
    expect(classifyChange(OLD, OLD.replace("  intro: 'Intro',", "  intro: 'Intro',\n  guide: 'Guide',"))).toBe('full');
  });

  it('classifies a call in a title as full', () => {
    expect(classifyChange(OLD, OLD.replace("title: 'API'", "title: label('API')"))).toBe('full');
  });

  it('classifies a display value other than hidden or normal as full', () => {
    expect(classifyChange(OLD, OLD.replace("'normal'", "'draft'"))).toBe('full');
  });

  it('classifies 24 changed lines as docs-nav and 26 as full', () => {
    const labelled = (count: number, label: string) =>
      ['export default {', ...Array.from({ length: 13 }, (_, i) => (i < count ? `  e${i}: '${label} ${i}',` : `  e${i}: 'Same ${i}',`)), '}', ''].join('\n');
    expect(classifyChange(labelled(12, 'Old'), labelled(12, 'New'), 'docs/a/_meta.ts')).toBe('docs-nav');
    expect(classifyChange(labelled(13, 'Old'), labelled(13, 'New'), 'docs/b/_meta.ts')).toBe('full');
  });

  it('classifies two files as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    writeRepoFile('docs/other/_meta.ts', LABELS_ONLY);
    const diff = diffOf(REL, OLD, LABELS_ONLY) + diffOf('docs/other/_meta.ts', OLD, LABELS_ONLY);
    expect(classifyNavDiff(diff, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a file outside the navigation globs as full', () => {
    expect(classifyChange(OLD, LABELS_ONLY, 'src/guide/_meta.ts')).toBe('full');
  });

  it('classifies a file that matches no glob from OMC_REVIEW_NAV_GLOBS as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    process.env.OMC_REVIEW_NAV_GLOBS = 'other/**/*.ts';
    expect(classifyNavDiff(diffOf(REL, OLD, LABELS_ONLY), { cwd: base, globs: navGlobsSetting() })).toBe('full');
  });

  it('reads OMC_REVIEW_NAV_GLOBS as trimmed comma-separated globs, and an unset or empty value means the default', () => {
    expect(navGlobsSetting()).toEqual(['docs/**/_meta.ts']);
    process.env.OMC_REVIEW_NAV_GLOBS = '';
    expect(navGlobsSetting()).toEqual(['docs/**/_meta.ts']);
    process.env.OMC_REVIEW_NAV_GLOBS = ' , ';
    expect(navGlobsSetting()).toEqual(['docs/**/_meta.ts']);
    process.env.OMC_REVIEW_NAV_GLOBS = ' a/**/_meta.ts , b/*.ts ';
    expect(navGlobsSetting()).toEqual(['a/**/_meta.ts', 'b/*.ts']);
  });

  it('classifies 25 changed lines as full, one above the 24 that qualify', () => {
    const labelled = (label: string) =>
      ['export default {', ...Array.from({ length: 13 }, (_, i) => (i < 12 ? `  e${i}: '${label} ${i}',` : `  e${i}: 'Same ${i}',`)), '}', ''].join('\n');
    expect(classifyChange(labelled('Old'), labelled('New'), 'docs/c/_meta.ts')).toBe('docs-nav');
    expect(classifyChange(labelled('Old'), labelled('New').replace('export default {\n', 'export default {\n\n'), 'docs/d/_meta.ts')).toBe('full');
  });

  it('classifies a two-hunk edit with labels at the top and at the bottom as docs-nav', () => {
    const tall = ['export default {', ...Array.from({ length: 20 }, (_, i) => `  e${i}: 'Label ${i}',`), '}', ''].join('\n');
    writeRepoFile(REL, tall.replace("'Label 0'", "'Top'").replace("'Label 19'", "'Bottom'"));
    const top = diffOf(REL, tall, tall.replace("'Label 0'", "'Top'"));
    const bottom = diffOf(REL, tall, tall.replace("'Label 19'", "'Bottom'"));
    const diff = `${top.slice(0, top.indexOf('@@'))}${top.slice(top.indexOf('@@'), -1)}\n${bottom.slice(bottom.indexOf('@@'))}`;
    expect(classifyNavDiff(diff, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('docs-nav');
  });

  it('classifies an edit made after the diff was taken as full', () => {
    writeRepoFile(REL, LABELS_ONLY.replace("'API'", "'Edited later'"));
    expect(classifyNavDiff(diffOf(REL, OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a diff with the missing final newline marker as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    expect(classifyNavDiff(diffOf(REL, OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('docs-nav');
    const marked = diffOf(REL, OLD, LABELS_ONLY).replace(/\n$/, '\n\\ No newline at end of file\n');
    expect(classifyNavDiff(marked, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a navigation file reached through a symlink as full', () => {
    expect(classifyChange(OLD, LABELS_ONLY, 'docs/real/_meta.ts')).toBe('docs-nav');
    mkdirSync(join(base, 'docs/link'), { recursive: true });
    symlinkSync(join(base, 'docs/real/_meta.ts'), join(base, 'docs/link/_meta.ts'));
    expect(classifyNavDiff(diffOf('docs/link/_meta.ts', OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('rounds classify prints the profile with the switch on, and disabled with it off', async () => {
    writeRepoFile(REL, LABELS_ONLY);
    writeFileSync(join(base, 'change.diff'), diffOf(REL, OLD, LABELS_ONLY));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    process.env.OMC_REVIEW_ROUNDS = '1';
    await reviewCommand(['rounds', 'classify', '--diff', 'change.diff'], base);
    expect(log).toHaveBeenLastCalledWith('docs-nav');

    delete process.env.OMC_REVIEW_ROUNDS;
    await reviewCommand(['rounds', 'classify', '--diff', 'change.diff'], base);
    expect(log).toHaveBeenLastCalledWith('disabled');
  });

  it('classifies a mode change as full', () => {
    writeRepoFile(REL, LABELS_ONLY);
    const diff = diffOf(REL, OLD, LABELS_ONLY).replace('index 1111111..2222222 100644', 'old mode 100644\nnew mode 100755');
    expect(classifyNavDiff(diff, { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });

  it('classifies a diff whose file is not on disk as full', () => {
    expect(classifyNavDiff(diffOf('docs/missing/_meta.ts', OLD, LABELS_ONLY), { cwd: base, globs: ['docs/**/_meta.ts'] })).toBe('full');
  });
});
