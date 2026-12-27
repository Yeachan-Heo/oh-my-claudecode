/* global process */
// Reproduces D024-N3. With OMC_FINALIZE=1 a final GO of the advisor is recorded as an approval of HEAD even when a changed
// file was not in the advisor input: here b.go holds a suspected secret, so the input leaves it out ("FILES OMITTED FROM THE
// DIFF") and the advisor still answers GO. Correct behaviour: a GO that did not see every changed file is not recorded
// (fail-closed, as the scope note of the review says; the docs line was not checked). The fake claude comes from provider/_advisor-helpers.mjs; no network, no
// real key; the secret is a fixture value.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdvisorClaude, runAdvisor } from '../provider/_advisor-helpers.mjs';
import { makeTmp } from '../provider/_helpers.mjs';
import { repoState } from '../../../scripts/lib/finalize-receipts.mjs';

// Each case starts several node processes; on a loaded machine that takes longer than the default limit.
vi.setConfig({ testTimeout: 180000 });

const QUESTION = [
  'DECISION: whether the fix is good; if so, I finish, if not, I correct it',
  'TRIED: closing the loop',
  'TEST TAIL: FAIL a_test.go:12',
  'HYPOTHESIS: the loop',
  'EVIDENCE: rg loop a.go:3',
  'FILES: a.go',
].join('\n');
const GO = [
  'TOKEN: @TOKEN@',
  'VERDICT: GO',
  'One problem: the loop is not closed.',
  'SOURCE: a.go:3',
  'SUMMARY: after closing the loop a pass.',
].join('\n');
const SECRET_LINE = 'const key = "sk-ant-api03-S5969N2FIXTUREVALUE0123456789";';

describe.skipIf(process.platform === 'win32')('D024-N3 a final GO is recorded only when it saw every changed file', () => {
  let tmp;
  let fake;
  let template;
  let n = 0;
  beforeAll(() => {
    tmp = makeTmp('repro-s5969-n2-advisor-');
    fake = fakeAdvisorClaude(tmp.dir);
    template = join(tmp.dir, 'template-go.txt');
    writeFileSync(template, GO);
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // A repository whose last commit changes a.go and b.go; b.go holds a secret when `secret` is set. Returns the worktree and
  // the base commit the change is diffed against.
  const commitChange = (name, secret) => {
    const wt = join(tmp.dir, name);
    mkdirSync(wt, { recursive: true });
    const git = (args) => spawnSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    git(['init', '-q', '-b', 'main']);
    writeFileSync(join(wt, 'a.go'), 'line1\nline2\nline3\nline4\nline5\n');
    writeFileSync(join(wt, 'b.go'), 'const x = 1;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'start']);
    const base = git(['rev-parse', 'HEAD']).stdout.trim();
    writeFileSync(join(wt, 'a.go'), 'line1\nline2\nline3 changed\nline4\nline5\n');
    writeFileSync(join(wt, 'b.go'), secret ? `${SECRET_LINE}\n` : 'const x = 2;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'change']);
    return { wt, base };
  };

  const advise = ({ wt, base }) =>
    runAdvisor({
      env: {
        PATH: process.env.PATH,
        HOME: tmp.dir,
        OMC_PROVIDER_ADVISOR_CLAUDE_BIN: fake,
        OMC_PROVIDER_ADVISOR_LOG_FILE: join(tmp.dir, `journal-${++n}.jsonl`),
        OMC_PROVIDER_ADVISOR_INPUT: '1',
        OMC_PROVIDER_ADVISOR_PROTOCOL: 'final',
        OMC_TEAM_WORKTREE_PATH: wt,
        OMC_PROVIDER_ADVISOR_DIFF_BASE: base,
        OMC_FINALIZE: '1',
        FAKE_TEMPLATE: template,
      },
      argv: [QUESTION],
      fakeOut: join(tmp.dir, `fake-${n}`),
      cwd: wt,
    });

  const receiptOf = (wt) => join(repoState(wt, join(wt, '.omc')).dir, 'review.json');

  it('control: a final GO that saw every changed file is recorded as the approval of HEAD', () => {
    const repo = commitChange('clean', false);
    const r = advise(repo);
    expect(r.called, 'the advisor was not consulted').toBe(true);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(receiptOf(repo.wt)), 'the GO that saw all files was not recorded').toBe(true);
  });

  it('[D024-N3] a final GO with a changed file left out of the input (suspected secret) is not recorded as an approval', () => {
    const repo = commitChange('secret', true);
    const r = advise(repo);
    expect(r.called, 'the advisor was not consulted').toBe(true);
    expect(r.stdout, 'the advisor did not answer GO').toContain('VERDICT: GO');
    expect(existsSync(receiptOf(repo.wt)), 'the GO was recorded although b.go was left out of the input').toBe(false);
  });
});
