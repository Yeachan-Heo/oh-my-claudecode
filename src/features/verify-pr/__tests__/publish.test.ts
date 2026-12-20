import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLedger } from '../../verification-ledger/ledger.js';
import { publishRound } from '../publish.js';
import { prepareRound } from '../prepare.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, readGhCalls, setGhRules, type GitOrigin } from './fakes.js';
import { sha256Hex } from '../check.js';

let root: string;
let binDir: string;
let origin: GitOrigin;
let restorePath: () => void;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-publish-'));
  binDir = join(root, 'bin');
  installFakeTools(binDir, join(root, 'home'));
  origin = makeOrigin(root);
  restorePath = prependPath(binDir);
  setGhRules(binDir, [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'api user', stdout: 'alice\n' },
    { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
    { match: 'issues/7/comments', stdout: '11\n12\n' },
    { match: 'pr comment', stdout: '' },
  ]);
});

afterEach(() => {
  restorePath();
  rmSync(root, { recursive: true, force: true });
});

/** A host round prepared with --trust-pr-head and a merge-ready verdict, ready to publish. */
function preparedRound() {
  const contextOut = join(root, 'context.json');
  const prepared = prepareRound({
    pr: 7,
    repo: 'octo/repo',
    execution: 'host',
    trustPrHead: true,
    contextOut,
    cloneUrl: origin.url,
    omcRoot: join(root, 'omc'),
    cacheRoot: join(root, 'cache'),
  });
  writeFileSync(join(prepared.roundDir, 'verdict.txt'), 'merge-ready\n');
  writeFileSync(join(prepared.roundDir, 'report.md'), `PR 7 round 1 verification — **Verdict: merge-ready** — 1/1 scripted assertions passed, 0 failed.\n`);
  writeFileSync(join(prepared.roundDir, 'assertions.json'), JSON.stringify({ pass: 1, fail: 0, total: 1 }));
  return { ...prepared, contextOut, ledgerPath: join(root, 'ledger.tsv') };
}

function publishOptions(round: ReturnType<typeof preparedRound>) {
  return {
    roundDir: round.roundDir,
    pr: 7,
    repo: 'octo/repo',
    contextPath: round.contextOut,
    digest: round.digest,
    ledgerPath: round.ledgerPath,
    omcVersion: 'test-version',
    skillDigest: sha256Hex('skill'),
    now: new Date('2026-12-18T00:00:00Z'),
  };
}

describe('verify-pr publish', () => {
  it('refuses when a comment appeared after the round snapshot', async () => {
    const round = preparedRound();
    setGhRules(binDir, [
      { match: 'issues/7/comments', stdout: '11\n12\n99\n' },
      { match: 'pr comment', stdout: '' },
    ]);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/appeared after the round snapshot: 99/);
    expect(readGhCalls(binDir).some((call) => call.args.includes('comment'))).toBe(false);
  });

  it('posts the report with its footer and records a verify-pr ledger row', async () => {
    const round = preparedRound();
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(0);
    const comment = readFileSync(join(round.roundDir, 'comment.md'), 'utf8');
    expect(comment).toContain('Verified with OMC test-version');
    expect(comment).toContain('**Verdict: merge-ready**');
    expect(readFileSync(join(round.roundDir, 'report.md'), 'utf8')).not.toContain('Verified with OMC');
    expect(readGhCalls(binDir).some((call) => call.args.includes('--body-file'))).toBe(true);
    const entries = await readLedger(round.ledgerPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'verify-pr', ref: '7', sha: origin.headSha, verdict: 'unit-test-verified' });
  });

  it('refuses a round whose context digest does not match, posts nothing and records nothing', async () => {
    const round = preparedRound();
    const result = await publishRound({ ...publishOptions(round), digest: 'f'.repeat(64) });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/context digest does not match/);
    expect(readGhCalls(binDir).some((call) => call.args.includes('comment'))).toBe(false);
    expect(await readLedger(round.ledgerPath)).toEqual([]);
  });

  it('refuses a round whose checked artifacts no longer pass, and posts nothing', async () => {
    const round = preparedRound();
    writeFileSync(join(round.roundDir, 'assertions.json'), JSON.stringify({ pass: 0, fail: 1, total: 1, failures: [{ id: 'x', attribution: 'pr' }] }));
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines[result.lines.length - 1]).toBe('publish: refused');
    expect(readGhCalls(binDir).some((call) => call.args.includes('comment'))).toBe(false);
  });

  it('refuses when the PR head moved after the round, and posts nothing', async () => {
    const round = preparedRound();
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin, { headRefOid: 'd'.repeat(40) }) },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
      { match: 'pr comment', stdout: '' },
    ]);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/head moved since the round/);
    expect(readGhCalls(binDir).some((call) => call.args.includes('comment'))).toBe(false);
  });

  it('refuses when the PR is no longer open', async () => {
    const round = preparedRound();
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin, { state: 'MERGED' }) },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
      { match: 'pr comment', stdout: '' },
    ]);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/is MERGED, not OPEN/);
    expect(readGhCalls(binDir).some((call) => call.args.includes('comment'))).toBe(false);
  });
});
