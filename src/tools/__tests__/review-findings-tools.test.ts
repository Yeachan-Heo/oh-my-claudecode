/**
 * The report_findings MCP tool: the typed review findings of a session, saved to .omc/reviews/<session>.json, with the
 * checks of the contract, the sort order, and the opt-in registration (OMC_ENABLE_TOOLS=review).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOptInTools } from '../opt-in-tools.js';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { reportFindingsTool, reviewFilePath } from '../review-findings-tools.js';

const SAVED_SESSION = process.env.CLAUDE_CODE_SESSION_ID;
const SAVED_HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const call = (args: Record<string, unknown>) => reportFindingsTool.handler(args) as Promise<ToolReply>;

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

describe('report_findings', () => {
  let base: string;
  let reviewsDir: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'review-findings-tool-'));
    // A directory outside git resolves its state under the home directory, so the home is the project here.
    process.env.HOME = base;
    process.env.USERPROFILE = base;
    reviewsDir = join(base, '.omc', 'reviews');
    vi.spyOn(process, 'cwd').mockReturnValue(base);
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-1';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
    if (SAVED_SESSION === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = SAVED_SESSION;
    if (SAVED_HOME.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = SAVED_HOME.HOME;
    if (SAVED_HOME.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = SAVED_HOME.USERPROFILE;
  });

  const saved = () => JSON.parse(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')) as {
    schemaVersion: number;
    reviewId: string;
    verdict: string;
    openQuestions: Array<{ file: string; line?: number }>;
    findings: Array<{ id?: string; severity: string; shortSummary: string; summary: string }>;
  };

  describe('the direction and baseline axes follow OMC_REVIEW_ROUNDS', () => {
    const savedSwitch = process.env.OMC_REVIEW_ROUNDS;
    const axisFinding = {
      id: 'R4',
      severity: 'HIGH',
      confidence: 'HIGH',
      file: 'c.ts',
      line: 3,
      summary: 'The build reports success after a failed step.',
      failureScenario: 'CI goes green on a broken build.',
      direction: 'certifies-falsely',
      baseline: 'regression',
    };
    const fieldsOfFinding = () => Object.keys(reportFindingsTool.schema.findings.element.shape);
    const HEAD = 'a'.repeat(40);

    afterEach(() => {
      if (savedSwitch === undefined) delete process.env.OMC_REVIEW_ROUNDS;
      else process.env.OMC_REVIEW_ROUNDS = savedSwitch;
    });

    it('without OMC_REVIEW_ROUNDS the finding schema has the base fields only', () => {
      delete process.env.OMC_REVIEW_ROUNDS;

      expect(fieldsOfFinding()).toEqual([
        'id',
        'severity',
        'confidence',
        'source',
        'file',
        'line',
        'summary',
        'failureScenario',
        'category',
        'outcome',
        'outcomeNote',
      ]);
    });

    it('with OMC_REVIEW_ROUNDS=1 the finding schema adds direction and baseline after confidence', () => {
      process.env.OMC_REVIEW_ROUNDS = '1';

      expect(fieldsOfFinding()).toEqual([
        'id',
        'severity',
        'confidence',
        'direction',
        'baseline',
        'source',
        'file',
        'line',
        'summary',
        'failureScenario',
        'category',
        'outcome',
        'outcomeNote',
      ]);
    });

    it('without OMC_REVIEW_ROUNDS a sent direction and baseline are not saved', async () => {
      delete process.env.OMC_REVIEW_ROUNDS;

      const reply = await call({ findings: [axisFinding] });

      expect(reply.isError).toBeUndefined();
      expect(saved().findings[0]).not.toHaveProperty('direction');
      expect(saved().findings[0]).not.toHaveProperty('baseline');
    });

    it('with OMC_REVIEW_ROUNDS=1 a direction and a baseline are saved', async () => {
      process.env.OMC_REVIEW_ROUNDS = '1';

      const reply = await call({ headSha: HEAD, findings: [axisFinding] });

      expect(reply.isError).toBeUndefined();
      expect(saved().findings[0]).toMatchObject({ direction: 'certifies-falsely', baseline: 'regression' });
    });

    it('with OMC_REVIEW_ROUNDS=1 a call without headSha is an error that names the head to pass', async () => {
      process.env.OMC_REVIEW_ROUNDS = '1';

      const reply = await call({ findings: [axisFinding] });

      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toContain('headSha is required while OMC_REVIEW_ROUNDS=1');
      expect(reply.content[0].text).toContain('pulls/<n>');
      expect(reply.content[0].text).toContain('git rev-parse HEAD');
    });
  });

  it('reads and writes the review at the root of the repository from a subdirectory', async () => {
    const repo = join(base, 'repo');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    const file = join(repo, '.omc', 'reviews', 'sess-1.json');
    vi.spyOn(process, 'cwd').mockReturnValue(sub);

    const reply = await call({ findings: [lib] });

    expect(reply.isError).toBeUndefined();
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    expect(reviewFilePath('sess-1', sub)).toBe(file);
    expect(reviewFilePath('sess-1', repo)).toBe(file);
  });

  it('masks a stored secret in every text field before the save while the secrets group is on', async () => {
    const savedEnv = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
    const secret = 'pa|ss-SECRET-4471';
    process.env.OMC_HOME = join(base, 'omc');
    process.env.OMC_ENABLE_TOOLS = 'review,secrets';
    try {
      store.setSecret(store.secretsDir(), { name: 'DEPLOY_KEY', kind: 'env', value: secret });
      const reply = await call({
        findings: [
          {
            ...lib,
            id: secret,
            file: `lib/${secret}.ts`,
            summary: `Token ${secret} in the log.`,
            failureScenario: `Reader sees ${secret}.`,
            category: secret,
            outcomeNote: `Note ${secret}.`,
          },
        ],
      });

      expect(reply.isError).toBeUndefined();
      expect(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')).not.toContain('SECRET-4471');
      expect(saved().findings[0].summary).toBe('Token [REDACTED] in the log.');

      process.env.OMC_ENABLE_TOOLS = 'review';
      await call({ findings: [{ ...lib, summary: `Token ${secret} in the log.` }] });
      expect(saved().findings[0].summary).toBe(`Token ${secret} in the log.`);
    } finally {
      if (savedEnv.OMC_HOME === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = savedEnv.OMC_HOME;
      if (savedEnv.OMC_ENABLE_TOOLS === undefined) delete process.env.OMC_ENABLE_TOOLS;
      else process.env.OMC_ENABLE_TOOLS = savedEnv.OMC_ENABLE_TOOLS;
    }
  });

  it('saves the findings sorted by severity, then confidence, under the session id', async () => {
    const reply = await call({ findings: [lib, high, critical] });

    expect(reply.isError).toBeUndefined();
    const review = saved();
    expect(review.schemaVersion).toBe(1);
    expect(review.reviewId).toBe('sess-1');
    expect(review.findings.map((f) => f.severity)).toEqual(['CRITICAL', 'HIGH', 'LOW']);
    expect(review.findings.map((f) => f.id)).toEqual(['R2', 'R3', 'R1']);
  });

  it('replaces the list with a later call in the same session', async () => {
    await call({ findings: [lib, high] });
    await call({ findings: [critical] });

    expect(saved().findings.map((f) => f.id)).toEqual(['R2']);
  });

  it('derives shortSummary of at most 60 characters and keeps the full summary', async () => {
    const long = 'word '.repeat(40).trim();
    await call({ findings: [{ ...lib, summary: long }] });

    const [finding] = saved().findings;
    expect(finding.summary).toBe(long);
    expect(finding.shortSummary.length).toBeLessThanOrEqual(60);
    expect(finding.shortSummary.endsWith('…')).toBe(true);
  });

  it('refuses two findings with the same id and writes no file', async () => {
    const reply = await call({ findings: [lib, { ...high, id: 'R1' }] });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('duplicate id "R1"');
    expect(existsSync(join(reviewsDir, 'sess-1.json'))).toBe(false);
  });

  it('refuses a partial outcome set and keeps the saved list', async () => {
    await call({ findings: [lib] });
    const reply = await call({ findings: [{ ...lib, outcome: 'fixed' }, { ...high, id: 'R3' }] });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('carry an "outcome"');
    expect(saved().findings.map((f) => f.id)).toEqual(['R1']);
  });

  it('refuses skipped without a note', async () => {
    const reply = await call({ findings: [{ ...lib, outcome: 'skipped' }] });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('outcomeNote');
  });

  it('refuses a control character in summary', async () => {
    const reply = await call({ findings: [{ ...lib, summary: 'bell\u0007here' }] });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('summary');
    expect(existsSync(join(reviewsDir, 'sess-1.json'))).toBe(false);
  });

  it('refuses a C1 control character in summary and writes no file', async () => {
    const reply = await call({ findings: [{ ...lib, summary: 'x\u009b2J' }] });

    expect(reply.isError).toBe(true);
    expect(existsSync(join(reviewsDir, 'sess-1.json'))).toBe(false);
  });

  it('keeps the report path that save-artifact attached when the findings are saved again', async () => {
    await call({ findings: [lib] });
    const file = join(reviewsDir, 'sess-1.json');
    writeFileSync(file, JSON.stringify({ ...saved(), reportPath: '/repo/report.md' }));

    const reply = await call({ findings: [high] });

    expect(reply.isError).toBeUndefined();
    expect(JSON.parse(readFileSync(file, 'utf8')).reportPath).toBe('/repo/report.md');
  });

  it('drops the report path of an earlier head when the findings are saved for a different headSha', async () => {
    await call({ findings: [lib], headSha: 'a'.repeat(40) });
    const file = join(reviewsDir, 'sess-1.json');
    writeFileSync(file, JSON.stringify({ ...saved(), reportPath: '/repo/report.md' }));

    const reply = await call({ findings: [high], headSha: 'b'.repeat(40) });

    expect(reply.isError).toBeUndefined();
    const review = JSON.parse(readFileSync(file, 'utf8'));
    expect(review.headSha).toBe('b'.repeat(40));
    expect(review).not.toHaveProperty('reportPath');
  });

  it('keeps the report path when the findings are saved again for the same headSha', async () => {
    await call({ findings: [lib], headSha: 'a'.repeat(40) });
    const file = join(reviewsDir, 'sess-1.json');
    writeFileSync(file, JSON.stringify({ ...saved(), reportPath: '/repo/report.md' }));

    const reply = await call({ findings: [high], headSha: 'A'.repeat(40) });

    expect(reply.isError).toBeUndefined();
    const review = JSON.parse(readFileSync(file, 'utf8'));
    expect(review.headSha).toBe('a'.repeat(40));
    expect(review.reportPath).toBe('/repo/report.md');
  });

  it('refuses to save over a damaged review file and leaves it unchanged', async () => {
    mkdirSync(reviewsDir, { recursive: true });
    writeFileSync(join(reviewsDir, 'sess-1.json'), '{"broken"');

    const reply = await call({ findings: [lib] });

    expect(reply.isError).toBe(true);
    expect(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')).toBe('{"broken"');
  });

  it('refuses a CRITICAL or HIGH finding without confidence', async () => {
    const reply = await call({ findings: [{ ...critical, confidence: undefined }] });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain('confidence');
  });

  it('refuses a call without a session id', async () => {
    delete process.env.CLAUDE_CODE_SESSION_ID;
    const reply = await call({ findings: [lib] });

    expect(reply.isError).toBe(true);
    expect(existsSync(reviewsDir)).toBe(false);
  });

  it('gives REQUEST CHANGES for a CRITICAL at HIGH confidence and lists a LOW-confidence HIGH as an open question', async () => {
    await call({ findings: [lib, high, critical] });

    const review = saved();
    expect(review.verdict).toBe('REQUEST CHANGES');
    expect(review.openQuestions.map((f) => `${f.file}:${f.line}`)).toEqual(['b.ts:2']);
  });

  it('gives COMMENT when the findings are only MEDIUM and LOW', async () => {
    await call({ findings: [lib, { ...lib, id: 'R4', severity: 'MEDIUM' }] });

    expect(saved().verdict).toBe('COMMENT');
  });

  it('gives APPROVE for an empty list', async () => {
    await call({ findings: [] });

    expect(saved().verdict).toBe('APPROVE');
  });

  it('does not gate CRITICAL or HIGH findings whose outcome is fixed', async () => {
    await call({
      findings: [
        { ...critical, outcome: 'fixed' },
        { ...high, confidence: 'HIGH', outcome: 'fixed' },
      ],
    });

    expect(saved().verdict).toBe('APPROVE');
  });

  it('gates a HIGH finding at HIGH confidence whose outcome is skipped', async () => {
    await call({
      findings: [{ ...high, confidence: 'HIGH', outcome: 'skipped', outcomeNote: 'Out of scope for this change.' }],
    });

    expect(saved().verdict).toBe('REQUEST CHANGES');
  });

  it('keeps the default approval criteria in the reviewer prompt, which an install without the review group sees', () => {
    const prompt = readFileSync(new URL('../../../agents/code-reviewer.md', import.meta.url), 'utf8');

    expect(prompt).toContain('- **APPROVE**: No CRITICAL or HIGH issues at HIGH confidence; minor improvements only');
    expect(prompt).toContain('- **COMMENT**: Only LOW/MEDIUM issues, no blocking concerns');
    expect(prompt).not.toContain('outcome: fixed');
  });

  it('tells the review skill to report the findings with the tool', () => {
    const sentence =
      'If the `report_findings` tool is available, call it with the final findings (and again with outcomes after fixes; that call repeats the same `headSha` and `profile`); a failed call is reported and never changes the review. Pass `headSha` with the full SHA (40 or 64 hexadecimal characters) of the commit reviewed (for a pull request, its head, as `git rev-parse HEAD` of that checkout gives it): `omc review submit` refuses a review that names another head, so after a new push repeat the review. While OMC_REVIEW_ROUNDS=1, `headSha` is required, also for a review without a pull request. After a /clear, pass the `session` argument when the current session id is known: without it the call saves under the id the server started in, and the reply names that id.';
    expect(readFileSync(new URL('../../../skills/review/SKILL.md', import.meta.url), 'utf8')).toContain(sentence);
  });

  it('saves under the session named in the session argument, and refuses a name that is not a file name', async () => {
    await call({ findings: [lib], session: 'sess-2' });
    expect(JSON.parse(readFileSync(join(reviewsDir, 'sess-2.json'), 'utf8')).reviewId).toBe('sess-2');
    expect(existsSync(join(reviewsDir, 'sess-1.json'))).toBe(false);
    const refused = await call({ findings: [lib], session: '../evil' });
    expect(refused.isError).toBe(true);
  });

  it('stores the head SHA that the review names in lower case, and refuses a value that is not a full SHA', async () => {
    const ok = await call({ findings: [lib], headSha: 'A'.repeat(40) });
    expect(ok.isError).toBeUndefined();
    expect((JSON.parse(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')) as { headSha?: string }).headSha).toBe('a'.repeat(40));

    const refused = await call({ findings: [lib], headSha: 'abc123' });
    expect(refused.isError).toBe(true);
    expect((JSON.parse(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')) as { headSha?: string }).headSha).toBe('a'.repeat(40));
  });

  it('stores a 64-character head SHA (SHA-256) in lower case, and refuses a length between 40 and 64', async () => {
    const ok = await call({ findings: [lib], headSha: 'B'.repeat(64) });
    expect(ok.isError).toBeUndefined();
    expect((JSON.parse(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')) as { headSha?: string }).headSha).toBe('b'.repeat(64));

    const between = await call({ findings: [lib], headSha: 'c'.repeat(50) });
    expect(between.isError).toBe(true);
  });

  it('stores no head SHA when the call names none', async () => {
    await call({ findings: [lib] });
    expect((JSON.parse(readFileSync(join(reviewsDir, 'sess-1.json'), 'utf8')) as { headSha?: string }).headSha).toBeUndefined();
  });

  it('says in the reply when it saved under the server start id, so a reviewer after /clear can pass session', async () => {
    const withoutSession = await call({ findings: [lib] });
    expect(withoutSession.content[0].text).toContain('sess-1');
    expect(withoutSession.content[0].text).toContain('pass session');
    const withSession = await call({ findings: [lib], session: 'sess-2' });
    expect(withSession.content[0].text).not.toContain('pass session');
  });

  it('is registered only when OMC_ENABLE_TOOLS names the review group', () => {
    expect(buildOptInTools({})).toEqual([]);
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'review' });
    expect(tools.map((t) => t.name)).toEqual(['report_findings']);
    expect(tools[0].category).toBe('review');
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'review', OMC_DISABLE_TOOLS: 'review' })).toEqual([]);
  });
});
