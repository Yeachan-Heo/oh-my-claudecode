import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeRecordReview } from '../cli/commands/finalize.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { recordAdvisorGo } from '../../scripts/lib/finalize-advisor.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { repoState } from '../../scripts/lib/finalize-receipts.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let TMP = '';
const ORIGINAL_FINALIZE = process.env.OMC_FINALIZE;

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-finalize-review-'));
});

afterAll(() => {
  if (ORIGINAL_FINALIZE === undefined) delete process.env.OMC_FINALIZE;
  else process.env.OMC_FINALIZE = ORIGINAL_FINALIZE;
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.OMC_FINALIZE;
});

function makeRepo(name: string, withCommit = true): string {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, env: { ...process.env, ...GIT_ENV } });
  git(['init', '-q', '-b', 'main']);
  if (withCommit) {
    writeFileSync(join(dir, 'README.md'), 'start\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'init']);
  }
  return dir;
}

// The review file of the repository, in its own state directory under the repository's .omc.
function reviewFile(repo: string): string {
  return join(repoState(repo, join(repo, '.omc')).dir, 'review.json');
}

function reviewOf(repo: string): Record<string, unknown> {
  return JSON.parse(readFileSync(reviewFile(repo), 'utf8'));
}

describe('omc finalize record-review', () => {
  it('records an APPROVE for HEAD as an approval from the owner', () => {
    const repo = makeRepo('approve');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(finalizeRecordReview({ cwd: repo, verdict: 'APPROVE', evidence: 'reviewed by hand', out: () => undefined })).toBe(0);
    expect(reviewOf(repo)).toMatchObject({ head, verdict: 'APPROVE', kind: 'approval', source: 'manual', evidence: 'reviewed by hand' });
  });

  it('keeps any other verdict as a review failure', () => {
    const repo = makeRepo('comment');
    expect(finalizeRecordReview({ cwd: repo, verdict: 'COMMENT', evidence: 'nits', out: () => undefined })).toBe(0);
    expect(reviewOf(repo)).toMatchObject({ verdict: 'COMMENT', kind: 'review-failure' });
  });

  it('rejects an unknown verdict, an empty evidence text and a repository without a commit', () => {
    const repo = makeRepo('rejects');
    const lines: string[] = [];
    expect(finalizeRecordReview({ cwd: repo, verdict: 'LGTM', evidence: 'x', out: (line: string) => lines.push(line) })).toBe(1);
    expect(finalizeRecordReview({ cwd: repo, verdict: 'APPROVE', evidence: '  ', out: () => undefined })).toBe(1);
    expect(existsSync(reviewFile(repo))).toBe(false);
    const empty = makeRepo('no-commit', false);
    expect(finalizeRecordReview({ cwd: empty, verdict: 'APPROVE', evidence: 'x', out: () => undefined })).toBe(1);
    expect(lines.join('\n')).toContain('APPROVE, REQUEST_CHANGES, COMMENT or OWNER_CONFIRMATION_REQUIRED');
  });
});

describe('omc finalize record-review from a subdirectory of the repository', () => {
  it('records the verdict in the repository state, where the Stop hook reads it, and writes no state under the subdirectory', () => {
    const repo = makeRepo('review-subdir');
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(finalizeRecordReview({ cwd: sub, verdict: 'APPROVE', evidence: 'reviewed from the subdirectory', out: () => undefined })).toBe(0);
    expect(reviewOf(repo)).toMatchObject({ head, verdict: 'APPROVE', kind: 'approval', source: 'manual' });
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });
});

describe('a review verdict is not overwritten by an automatic source', () => {
  it.each(['REQUEST_CHANGES', 'OWNER_CONFIRMATION_REQUIRED'])('an advisor GO keeps a %s recorded for the same HEAD', async (verdict) => {
    const repo = makeRepo(`keep-${verdict.toLowerCase()}`);
    commitChange(repo, 'change.ts');
    expect(finalizeRecordReview({ cwd: repo, verdict, evidence: 'needs a decision', out: () => undefined })).toBe(0);
    process.env.OMC_FINALIZE = '1';
    expect(await recordAdvisorGo(repo, 'HEAD~1')).toBe(false);
    expect(reviewOf(repo)).toMatchObject({ verdict, source: 'manual', evidence: 'needs a decision' });
  });
});

// A commit on top of the first one: the change the advisor reviews from the base HEAD~1.
function commitChange(repo: string, file: string): void {
  writeFileSync(join(repo, file), `${file}\n`);
  execFileSync('git', ['add', file], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', `add ${file}`], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
}

describe('advisor GO approves only a committed change on a clean tree', () => {
  beforeEach(() => {
    process.env.OMC_FINALIZE = '1';
  });

  it('a GO on a dirty working tree records no approval', async () => {
    const repo = makeRepo('advisor-dirty');
    commitChange(repo, 'change.ts');
    writeFileSync(join(repo, 'unreviewed.ts'), 'not in the commit\n');
    expect(await recordAdvisorGo(repo, 'HEAD~1')).toBe(false);
    expect(existsSync(reviewFile(repo))).toBe(false);
  });

  it('a GO with no committed change records no approval: base HEAD, no base, a base that is not a commit, or an empty diff', async () => {
    const repo = makeRepo('advisor-empty');
    expect(await recordAdvisorGo(repo, 'HEAD')).toBe(false);
    expect(await recordAdvisorGo(repo, undefined)).toBe(false);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'empty'], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
    expect(await recordAdvisorGo(repo, 'HEAD~1')).toBe(false);
    expect(await recordAdvisorGo(repo, 'no-such-ref')).toBe(false);
    expect(existsSync(reviewFile(repo))).toBe(false);
  });
  it('a base that is ahead of HEAD, with no commit between them, records no approval', async () => {
    const repo = makeRepo('advisor-base-ahead');
    commitChange(repo, 'change.ts');
    const ahead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['reset', '-q', '--hard', 'HEAD~1'], { cwd: repo });
    expect(await recordAdvisorGo(repo, ahead)).toBe(false);
    expect(existsSync(reviewFile(repo))).toBe(false);
  });
});

describe('advisor final gate GO', () => {
  it('records an approval for HEAD only when OMC_FINALIZE is on', async () => {
    const repo = makeRepo('advisor');
    commitChange(repo, 'change.ts');
    expect(await recordAdvisorGo(repo, 'HEAD~1')).toBe(false);
    expect(existsSync(reviewFile(repo))).toBe(false);
    process.env.OMC_FINALIZE = '1';
    expect(await recordAdvisorGo(repo, 'HEAD~1')).toBe(true);
    expect(reviewOf(repo)).toMatchObject({ verdict: 'APPROVE', kind: 'approval', source: 'advisor' });
  });
});
