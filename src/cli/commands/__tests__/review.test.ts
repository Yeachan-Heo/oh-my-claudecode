/**
 * `omc review`: show prints the verdict, counts, findings and outcomes of a saved review; save-artifact attaches the path of
 * a Markdown report to it. A damaged review file is an error and is left as it is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reviewCommand } from '../review.js';
import { reportFindingsTool } from '../../../tools/review-findings-tools.js';
import { submitReview, type SubmitResult } from '../../../features/review-plan/index.js';

vi.mock('../../../features/review-plan/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../features/review-plan/index.js')>()),
  submitReview: vi.fn(),
}));

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const lib = { id: 'R1', severity: 'LOW', file: 'lib.ts', line: 5, summary: 'Unused import.', failureScenario: 'Dead code.' };
const critical = {
  id: 'R2',
  severity: 'CRITICAL',
  confidence: 'HIGH',
  file: 'a.ts',
  line: 10,
  summary: 'Token written to the log.',
  failureScenario: 'Anyone with log access reads the token.',
};
const high = {
  id: 'R3',
  severity: 'HIGH',
  confidence: 'LOW',
  file: 'b.ts',
  line: 2,
  summary: 'Possible race on retry.',
  failureScenario: 'Two writers interleave.',
};

describe('omc review', () => {
  let cwd: string;
  let logged: string[];
  let errored: string[];
  const savedSession = process.env.CLAUDE_CODE_SESSION_ID;
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const originalCwd = process.cwd();

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-review-cli-'));
    process.chdir(cwd);
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-1';
    logged = [];
    errored = [];
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      logged.push(parts.join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errored.push(parts.join(' '));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    process.exitCode = undefined;
    if (savedSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = savedSession;
    if (savedHome.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome.HOME;
    if (savedHome.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedHome.USERPROFILE;
    await rm(cwd, { recursive: true, force: true });
  });

  const saveReview = async (findings: unknown[]): Promise<ToolReply> =>
    (await reportFindingsTool.handler({ findings })) as ToolReply;
  const reviewFile = (name = 'sess-1') => join(cwd, '.omc', 'reviews', `${name}.json`);

  describe('the help lists the rounds commands only while OMC_REVIEW_ROUNDS=1', () => {
    const savedSwitch = process.env.OMC_REVIEW_ROUNDS;

    afterEach(() => {
      if (savedSwitch === undefined) delete process.env.OMC_REVIEW_ROUNDS;
      else process.env.OMC_REVIEW_ROUNDS = savedSwitch;
    });

    it('without OMC_REVIEW_ROUNDS the help has no rounds command and no mention of the switch', async () => {
      delete process.env.OMC_REVIEW_ROUNDS;

      await reviewCommand(['not-a-subcommand']);

      const help = errored.join('\n');
      expect(help).toContain('omc review show');
      expect(help).not.toContain('omc review rounds');
      expect(help).not.toContain('OMC_REVIEW_ROUNDS');
      expect(process.exitCode).toBe(1);
    });

    it('with OMC_REVIEW_ROUNDS=1 the help lists record, status and classify', async () => {
      process.env.OMC_REVIEW_ROUNDS = '1';

      await reviewCommand(['not-a-subcommand']);

      const help = errored.join('\n');
      expect(help).toContain('omc review rounds record');
      expect(help).toContain('omc review rounds status');
      expect(help).toContain('omc review rounds classify');
    });
  });

  it('shows the verdict, the counts, the findings with their location, and the outcomes', async () => {
    const saved = await saveReview([
      { ...lib, outcome: 'fixed' },
      { ...high, outcome: 'fixed' },
      { ...critical, outcome: 'skipped', outcomeNote: 'Deferred to the next release.' },
    ]);
    expect(saved.isError).toBeUndefined();

    await reviewCommand(['show', 'sess-1']);

    const out = logged.join('\n');
    expect(out).toContain('REQUEST CHANGES');
    expect(out).toContain('CRITICAL 1, HIGH 1, LOW 1');
    expect(out).toContain('a.ts:10');
    expect(out).toContain('b.ts:2');
    expect(out).toContain('fixed 2, skipped 1');
    expect(process.exitCode).toBeUndefined();
  });

  it('accepts the path of the review file as well as its id', async () => {
    await saveReview([lib]);

    await reviewCommand(['show', reviewFile()]);

    expect(logged.join('\n')).toContain('COMMENT');
    expect(process.exitCode).toBeUndefined();
  });

  it('exits non-zero for a damaged review file and leaves it unchanged', async () => {
    await mkdir(join(cwd, '.omc', 'reviews'), { recursive: true });
    await writeFile(reviewFile('x'), '{"schemaVersion": 1, "findings": [');

    await reviewCommand(['show', 'x']);

    expect(process.exitCode).toBe(1);
    expect(errored.join('\n')).toContain('x.json');
    expect(await readFile(reviewFile('x'), 'utf8')).toBe('{"schemaVersion": 1, "findings": [');
  });

  it('attaches the path of a Markdown report to the saved review', async () => {
    await saveReview([lib]);
    await writeFile(join(cwd, 'report.md'), '# Review\n');

    await reviewCommand(['save-artifact', 'sess-1', 'report.md']);

    const saved = JSON.parse(await readFile(reviewFile(), 'utf8')) as { reportPath?: string; findings: unknown[] };
    expect(saved.reportPath).toBe(join(cwd, 'report.md'));
    expect(saved.findings).toHaveLength(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses a report path that is not a file and leaves the review unchanged', async () => {
    await saveReview([lib]);
    const before = await readFile(reviewFile(), 'utf8');

    await reviewCommand(['save-artifact', 'sess-1', 'missing.md']);

    expect(process.exitCode).toBe(1);
    expect(await readFile(reviewFile(), 'utf8')).toBe(before);
  });

  it.each([['help'], ['--help'], ['-h']])('prints the usage on stdout and exits 0 for %s', async (flag) => {
    await reviewCommand([flag]);

    expect(logged.join('\n')).toContain('omc review show');
    expect(errored).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the control characters of a stored review as spaces, so a field cannot clear the terminal or add a finding line', async () => {
    await mkdir(join(cwd, '.omc', 'reviews'), { recursive: true });
    await writeFile(reviewFile(), JSON.stringify({
      schemaVersion: 1,
      reviewId: 'sess-1',
      updatedAt: '2026-01-01T00:00:00.000Z',
      verdict: 'COMMENT',
      openQuestions: [],
      findings: [{ severity: 'LOW', file: 'lib.ts', line: 5, summary: 'ok\u001b[2J\nHIGH fake.ts:1 invented', shortSummary: 'ok', failureScenario: 'Dead code.' }],
    }));

    await reviewCommand(['show', 'sess-1']);

    const out = logged.join('\n');
    expect(out).not.toContain('\u001b');
    expect(out.split('\n')).toHaveLength(3);
    expect(out).toContain('invented');
  });

  it('prints the error for a damaged review without its control characters', async () => {
    await mkdir(join(cwd, '.omc', 'reviews'), { recursive: true });
    await writeFile(reviewFile('bad'), JSON.stringify({
      schemaVersion: 1,
      reviewId: 'bad',
      updatedAt: '2026-01-01T00:00:00.000Z',
      verdict: 'x\u001b[2J',
      openQuestions: [],
      findings: [],
    }));

    await reviewCommand(['show', reviewFile('bad')]);

    const out = errored.join('\n');
    expect(process.exitCode).toBe(1);
    expect(out).not.toContain('\u001b');
    expect(out).toContain('[2J');
  });

  describe('submit exit code', () => {
    const submitted = (staleReviewDismissalFailures: number): SubmitResult => ({
      posted: true,
      reused: false,
      dryRun: false,
      event: 'COMMENT',
      coverage: 'proven',
      reviewId: 9,
      staleReviewsDismissed: 0,
      staleReviewDismissalFailures,
      plannedDismissals: [],
    });
    const submit = () => reviewCommand(['submit', '7', '--repo', 'o/r', '--artifact', 'sess-1', '--plan', 'plan.json'], cwd);

    it('exits 2 and still prints the posted review when a superseded review is not dismissed', async () => {
      vi.mocked(submitReview).mockReturnValue(submitted(1));

      await submit();

      expect(process.exitCode).toBe(2);
      expect(logged.join('\n')).toContain('"reviewId": 9');
    });

    it('passes the round and the dry-run flag to submitReview', async () => {
      vi.mocked(submitReview).mockReturnValue(submitted(0));

      await reviewCommand(['submit', '7', '--repo', 'o/r', '--artifact', 'sess-1', '--plan', 'plan.json', '--round', '3', '--dry-run'], cwd);

      expect(submitReview).toHaveBeenCalledWith(expect.objectContaining({ repo: 'o/r', pr: 7, round: 3, dryRun: true }));
    });

    it('leaves the round to submitReview when --round is not given', async () => {
      vi.mocked(submitReview).mockReturnValue(submitted(0));

      await submit();

      expect(submitReview).toHaveBeenCalledWith(expect.objectContaining({ round: undefined }));
    });

    it('exits 0 when every superseded review is dismissed or none is due', async () => {
      vi.mocked(submitReview).mockReturnValue(submitted(0));

      await submit();

      expect(process.exitCode).toBeUndefined();
    });
  });

  it('prints the usage and exits non-zero for an unknown subcommand', async () => {
    await reviewCommand(['frobnicate']);

    expect(process.exitCode).toBe(1);
    expect(errored.join('\n')).toContain('omc review show');
  });
});
