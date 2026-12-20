import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

describe('a review verdict is not overwritten by an automatic source', () => {
  it.each(['REQUEST_CHANGES', 'OWNER_CONFIRMATION_REQUIRED'])('an advisor GO keeps a %s recorded for the same HEAD', async (verdict) => {
    const repo = makeRepo(`keep-${verdict.toLowerCase()}`);
    expect(finalizeRecordReview({ cwd: repo, verdict, evidence: 'needs a decision', out: () => undefined })).toBe(0);
    process.env.OMC_FINALIZE = '1';
    await recordAdvisorGo(repo);
    expect(reviewOf(repo)).toMatchObject({ verdict, source: 'manual', evidence: 'needs a decision' });
  });
});

describe('advisor final gate wiring', () => {
  it('records the GO for the reviewed worktree (the diff base), not for the advisor process directory', () => {
    const advisor = fileURLToPath(new URL('../../scripts/provider/provider-advisor.cjs', import.meta.url));
    const code = readFileSync(advisor, 'utf8');
    expect(code).toContain('recordAdvisorGo(diffBaseDir || process.cwd())');
    expect(code).not.toContain('recordAdvisorGo(process.cwd())');
  });
});

describe('advisor final gate GO', () => {
  it('records an approval for HEAD only when OMC_FINALIZE is on', async () => {
    const repo = makeRepo('advisor');
    expect(await recordAdvisorGo(repo)).toBe(false);
    expect(existsSync(reviewFile(repo))).toBe(false);
    process.env.OMC_FINALIZE = '1';
    expect(await recordAdvisorGo(repo)).toBe(true);
    expect(reviewOf(repo)).toMatchObject({ verdict: 'APPROVE', kind: 'approval', source: 'advisor' });
  });
});
