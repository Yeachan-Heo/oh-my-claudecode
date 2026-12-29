import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { readLedger } from '../../verification-ledger/ledger.js';
import { publishRound } from '../publish.js';
import { prepareRound } from '../prepare.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, readGhCalls, setGhRules, type GitOrigin } from './fakes.js';
import { sha256Hex } from '../check.js';

interface Counts {
  pass: number;
  fail: number;
  total: number;
  failures: Array<{ id: string; attribution: string }>;
}

const MERGE_READY: Counts = { pass: 1, fail: 0, total: 1, failures: [] };
const ASSET_ENV = ['OMC_VERIFY_ASSETS_REPO', 'OMC_VERIFY_ASSETS_BRANCH'] as const;

let root: string;
let binDir: string;
let origin: GitOrigin;
let restorePath: () => void;
let savedXdg: string | undefined;
let savedAssets: Array<string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'verify-publish-test-'));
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
  // The user config and the assets variables must not leak in from the machine running the tests.
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
  savedAssets = ASSET_ENV.map((name) => process.env[name]);
  for (const name of ASSET_ENV) delete process.env[name];
});

afterEach(() => {
  restorePath();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  ASSET_ENV.forEach((name, index) => {
    if (savedAssets[index] === undefined) delete process.env[name];
    else process.env[name] = savedAssets[index];
  });
  rmSync(root, { recursive: true, force: true });
});

/** Writes the three artifacts a round carries; the report's first line states the counts and the verified head, as the checker requires. */
function writeRound(roundDir: string, verdict: string, counts: Counts): void {
  writeFileSync(join(roundDir, 'verdict.txt'), `${verdict}\n`);
  writeFileSync(
    join(roundDir, 'report.md'),
    `PR 7 round 1 verification — **Verdict: ${verdict}** — ${counts.pass}/${counts.total} scripted assertions passed, ${counts.fail} failed. Verified head: \`${origin.headSha}\`\n`,
  );
  writeFileSync(join(roundDir, 'assertions.json'), JSON.stringify(counts));
}

/** A host round prepared with --trust-pr-head and a merge-ready verdict, ready to publish. */
function preparedRound(now = new Date('2026-12-18T00:00:00Z'), contextName = 'context.json') {
  const contextOut = join(root, contextName);
  const prepared = prepareRound({
    pr: 7,
    repo: 'octo/repo',
    execution: 'host',
    trustPrHead: true,
    contextOut,
    cloneUrl: origin.url,
    omcRoot: join(root, 'omc'),
    cacheRoot: join(root, 'cache'),
    now,
  });
  writeRound(prepared.roundDir, 'merge-ready', MERGE_READY);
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

/** The `gh pr comment` calls, as their argv. */
function commentCalls(): string[][] {
  return readGhCalls(binDir).map((call) => call.args).filter((args) => args[0] === 'pr' && args[1] === 'comment');
}

/** The Contents API calls that upload a file. */
function uploadCalls() {
  return readGhCalls(binDir).filter((call) => call.args.includes('PUT'));
}

function addPng(roundDir: string): void {
  mkdirSync(join(roundDir, 'evidence'), { recursive: true });
  writeFileSync(join(roundDir, 'evidence', '01-ab.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

function setAssetsRepo(): void {
  process.env.OMC_VERIFY_ASSETS_REPO = 'dobry/repo';
  process.env.OMC_VERIFY_ASSETS_BRANCH = 'assets';
  setGhRules(binDir, [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'issues/7/comments', stdout: '11\n12\n' },
    { match: 'pr comment', stdout: '' },
    { match: 'contents/', stdout: '{}' },
  ]);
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
    expect(commentCalls()).toEqual([]);
  });

  it('posts the report with its footer and records a verify-pr ledger row', async () => {
    const round = preparedRound();
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(0);
    const comment = readFileSync(join(round.roundDir, 'comment.md'), 'utf8');
    expect(comment).toContain('Verified with OMC test-version');
    expect(comment).toContain(`head ${origin.headSha}`);
    expect(comment).toContain('**Verdict: merge-ready**');
    expect(readFileSync(join(round.roundDir, 'report.md'), 'utf8')).not.toContain('Verified with OMC');
    const entries = await readLedger(round.ledgerPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'verify-pr', ref: '7', sha: origin.headSha, verdict: 'unit-test-verified' });
  });

  it('posts exactly the comment file to the named PR on the named repository', async () => {
    const round = preparedRound();
    await publishRound(publishOptions(round));
    expect(commentCalls()).toEqual([
      ['pr', 'comment', '7', '--repo', 'octo/repo', '--body-file', join(round.roundDir, 'comment.md')],
    ]);
  });

  it.each([
    ['findings', { pass: 1, fail: 1, total: 2, failures: [{ id: 'a1', attribution: 'pr' }] }, 'verifier-failed'],
    ['blocked', { pass: 1, fail: 1, total: 2, failures: [{ id: 'a1', attribution: 'pr' }] }, 'verifier-blocked'],
    ['inconclusive', { pass: 1, fail: 1, total: 2, failures: [{ id: 'a1', attribution: 'harness' }] }, 'verifier-blocked'],
  ])('records a %s round in the ledger as %s', async (verdict, counts, ledgerVerdict) => {
    const round = preparedRound();
    writeRound(round.roundDir, verdict, counts);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(0);
    expect(await readLedger(round.ledgerPath)).toMatchObject([{ verdict: ledgerVerdict, sha: origin.headSha }]);
  });

  it('refuses a round whose context digest does not match, posts nothing and records nothing', async () => {
    const round = preparedRound();
    const result = await publishRound({ ...publishOptions(round), digest: 'f'.repeat(64) });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/context digest does not match/);
    expect(commentCalls()).toEqual([]);
    expect(await readLedger(round.ledgerPath)).toEqual([]);
  });

  it('refuses a round whose checked artifacts no longer pass, and posts nothing', async () => {
    const round = preparedRound();
    writeFileSync(join(round.roundDir, 'assertions.json'), JSON.stringify({ pass: 0, fail: 1, total: 1, failures: [{ id: 'x', attribution: 'pr' }] }));
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines[result.lines.length - 1]).toBe('publish: refused');
    expect(commentCalls()).toEqual([]);
  });

  it('refuses a round whose artifacts hold a secret, and posts nothing', async () => {
    const round = preparedRound();
    setAssetsRepo();
    const report = readFileSync(join(round.roundDir, 'report.md'), 'utf8');
    writeFileSync(join(round.roundDir, 'report.md'), `${report}token sk-ant-abcdef1234567890XYZ leaked\n`);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines).toEqual(['secret-like text in report.md', 'publish: refused']);
    expect(commentCalls()).toEqual([]);
    expect(uploadCalls()).toEqual([]);
    expect(await readLedger(round.ledgerPath)).toEqual([]);
  });

  it('refuses a report that the public boundary rules refuse when OMC_PUBLIC_BOUNDARY is 1, and posts nothing', async () => {
    const saved = process.env.OMC_PUBLIC_BOUNDARY;
    process.env.OMC_PUBLIC_BOUNDARY = '1';
    try {
      const round = preparedRound();
      setAssetsRepo();
      const report = readFileSync(join(round.roundDir, 'report.md'), 'utf8');
      writeFileSync(join(round.roundDir, 'report.md'), `${report}read from /home/alice/work/notes.txt\n`);
      const result = await publishRound(publishOptions(round));
      expect(result.code).toBe(1);
      expect(result.lines[0]).toContain('public boundary: ');
      expect(result.lines[result.lines.length - 1]).toBe('publish: refused');
      expect(commentCalls()).toEqual([]);
      expect(uploadCalls()).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.OMC_PUBLIC_BOUNDARY;
      else process.env.OMC_PUBLIC_BOUNDARY = saved;
    }
  });

  it('does not apply the public boundary rules when OMC_PUBLIC_BOUNDARY is unset, and posts the same report', async () => {
    const saved = process.env.OMC_PUBLIC_BOUNDARY;
    delete process.env.OMC_PUBLIC_BOUNDARY;
    try {
      const round = preparedRound();
      setAssetsRepo();
      const report = readFileSync(join(round.roundDir, 'report.md'), 'utf8');
      writeFileSync(join(round.roundDir, 'report.md'), `${report}read from /home/alice/work/notes.txt\n`);
      const result = await publishRound(publishOptions(round));
      expect(result.lines.some((line) => line.startsWith('public boundary:'))).toBe(false);
      expect(result.code).toBe(0);
      expect(commentCalls()).toHaveLength(1);
    } finally {
      if (saved !== undefined) process.env.OMC_PUBLIC_BOUNDARY = saved;
    }
  });

  it('warns about secret-like text in a log, posts the round anyway, and keeps the log out of the comment', async () => {
    const round = preparedRound();
    mkdirSync(join(round.roundDir, 'logs'), { recursive: true });
    writeFileSync(join(round.roundDir, 'logs', 'exec-1.log'), 'token sk-ant-abcdef1234567890XYZ leaked\n');
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(0);
    expect(result.lines[0]).toBe(`warning: secret-like text in ${join('logs', 'exec-1.log')}; logs are not posted`);
    expect(commentCalls()).toHaveLength(1);
    expect(readFileSync(join(round.roundDir, 'comment.md'), 'utf8')).not.toContain('sk-ant-');
    expect(await readLedger(round.ledgerPath)).toHaveLength(1);
  });

  it('refuses a round directory that is not the round the context names, and posts nothing', async () => {
    const first = preparedRound(new Date('2026-12-18T00:00:00Z'), 'context-first.json');
    const second = preparedRound(new Date('2026-12-18T00:01:00Z'), 'context-second.json');
    setAssetsRepo();
    addPng(first.roundDir);
    const result = await publishRound({ ...publishOptions(first), contextPath: second.contextOut, digest: second.digest });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/context\.roundDir is not this round directory/);
    expect(commentCalls()).toEqual([]);
    expect(uploadCalls()).toEqual([]);
    expect(await readLedger(first.ledgerPath)).toEqual([]);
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
    expect(commentCalls()).toEqual([]);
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
    expect(commentCalls()).toEqual([]);
  });

  it('refuses a PNG that carries a token as plain bytes, and uploads and posts nothing', async () => {
    const round = preparedRound();
    addPng(round.roundDir);
    const png = join(round.roundDir, 'evidence', '01-ab.png');
    writeFileSync(png, Buffer.concat([readFileSync(png), Buffer.from('tEXtComment\0token sk-ant-abcdef1234567890XYZ\n', 'latin1')]));
    setAssetsRepo();
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines).toContain(`secret-like text in ${join('evidence', '01-ab.png')}`);
    expect(uploadCalls()).toEqual([]);
    expect(commentCalls()).toEqual([]);
  });

  it('uploads the PNG to the assets branch and links it in the comment', async () => {
    const round = preparedRound();
    addPng(round.roundDir);
    setAssetsRepo();
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(0);
    const name = basename(round.roundDir);
    const upload = uploadCalls();
    expect(upload).toHaveLength(1);
    expect(upload[0].args).toContain(`repos/dobry/repo/contents/verify-pr/pr7/${name}/evidence/01-ab.png`);
    expect(JSON.parse(upload[0].input).branch).toBe('assets');
    const comment = readFileSync(join(round.roundDir, 'comment.md'), 'utf8');
    expect(comment).toContain(`![01-ab.png](https://raw.githubusercontent.com/dobry/repo/assets/verify-pr/pr7/${name}/evidence/01-ab.png)`);
    expect(await readLedger(round.ledgerPath)).toHaveLength(1);
  });

  it('refuses and records nothing when the upload is answered 404', async () => {
    const round = preparedRound();
    addPng(round.roundDir);
    setAssetsRepo();
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
      { match: 'pr comment', stdout: '' },
      { match: 'contents/', code: 1, stderr: 'gh: Not Found (HTTP 404)\n' },
    ]);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/evidence upload failed: .*HTTP 404/);
    expect(result.lines[result.lines.length - 1]).toBe('publish: refused');
    expect(commentCalls()).toEqual([]);
    expect(await readLedger(round.ledgerPath)).toEqual([]);
  });

  it('refuses and records nothing when the upload is answered 422 for another reason than an existing file', async () => {
    const round = preparedRound();
    addPng(round.roundDir);
    setAssetsRepo();
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
      { match: 'pr comment', stdout: '' },
      { match: 'contents/', code: 1, stderr: 'gh: Validation Failed (HTTP 422)\n' },
    ]);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toMatch(/evidence upload failed: .*HTTP 422/);
    expect(commentCalls()).toEqual([]);
    expect(await readLedger(round.ledgerPath)).toEqual([]);
  });

  it('lists the PNG names and uploads nothing when no assets repository is set', async () => {
    const round = preparedRound();
    addPng(round.roundDir);
    const result = await publishRound(publishOptions(round));
    expect(result.code).toBe(0);
    expect(uploadCalls()).toEqual([]);
    const comment = readFileSync(join(round.roundDir, 'comment.md'), 'utf8');
    expect(comment).toContain('Evidence files (not uploaded, no assets repository): 01-ab.png');
    expect(comment).not.toContain('![');
  });
});
