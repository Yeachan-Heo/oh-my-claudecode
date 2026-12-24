import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { prepareRound } from '../prepare.js';
import { completeHead, ensureWatchState, loadWatchState, pollWatchGate, releaseWatch } from '../watch.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, setGhRules, type GhRule, type GitOrigin } from './fakes.js';

let root: string;
let binDir: string;
let origin: GitOrigin;
let restorePath: () => void;
let savedOmcHome: string | undefined;

const ISSUE_URL = 'https://api.github.com/repos/octo/repo/issues/7';
const APPROVAL = 'https://github.com/octo/repo/pull/7#issuecomment-99';

beforeEach(() => {
  root = mkdtempSync(join(homedir(), 'verify-prepare-'));
  // Consent lives in the global OMC state directory, so the test points it under its own root.
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
  binDir = join(root, 'bin');
  installFakeTools(binDir, join(root, 'container-home'));
  origin = makeOrigin(root);
  restorePath = prependPath(binDir);
  setGhRules(binDir, [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'api user', stdout: 'alice\n' },
    { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
    { match: 'issues/7/comments', stdout: '11\n12\n' },
  ]);
});

afterEach(() => {
  restorePath();
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

function options(overrides: Partial<Parameters<typeof prepareRound>[0]> = {}) {
  return {
    pr: 7,
    repo: 'octo/repo',
    execution: 'host' as const,
    contextOut: join(root, 'context.json'),
    cloneUrl: origin.url,
    omcRoot: join(root, 'omc'),
    cacheRoot: join(root, 'cache'),
    ...overrides,
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function objectFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? objectFiles(path) : [path];
  });
}

/** Adds a side commit and a merge of it on top of the fixture head, and points refs/pull/7/head at the merge. */
function mergeAboveHead(): { head: GitOrigin; sideSha: string } {
  git(origin.url, ['checkout', '-q', '-b', 'side', origin.baseSha]);
  writeFileSync(join(origin.url, 'side.txt'), 'side\n');
  git(origin.url, ['add', 'side.txt']);
  git(origin.url, ['commit', '-q', '-m', 'side']);
  const sideSha = git(origin.url, ['rev-parse', 'HEAD']);
  git(origin.url, ['checkout', '-q', 'feature']);
  git(origin.url, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
  const mergeSha = git(origin.url, ['rev-parse', 'HEAD']);
  git(origin.url, ['update-ref', 'refs/pull/7/head', mergeSha]);
  git(origin.url, ['checkout', '-q', 'main']);
  return { head: { ...origin, headSha: mergeSha }, sideSha };
}

/** The approval comment rules for PR 7: the marker body and the issue it is posted on. */
function approvalRules(body: string, issueUrl = ISSUE_URL): GhRule[] {
  return [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'api user', stdout: 'alice\n' },
    { match: 'issues/7/comments', stdout: '11\n' },
    { match: 'collaborators/bob/permission', stdout: '{"permission":"write"}\n' },
    { match: 'issues/comments/99', stdout: JSON.stringify({ body, user: { login: 'bob' }, issue_url: issueUrl }) },
  ];
}

describe('verify-pr prepare', () => {
  it('refuses a host round without an approval', () => {
    expect(() => prepareRound(options())).toThrow(/approval/);
    expect(existsSync(join(root, 'context.json'))).toBe(false);
  });

  it('refuses a vm round without an approval', () => {
    expect(() => prepareRound(options({ execution: 'vm' }))).toThrow(/approval/);
  });

  it('writes the context and a boundary.json equal to executionApproval with --trust-pr-head', () => {
    const result = prepareRound(options({ trustPrHead: true }));
    const context = JSON.parse(readFileSync(join(root, 'context.json'), 'utf8'));
    expect(context.executionApproval.mode).toBe('host');
    expect(context.executionApproval.head).toBe(origin.headSha);
    expect(context.executionApproval.round).toBe(1);
    expect(context.headSha).toBe(origin.headSha);
    expect(context.baseSha).toBe(origin.baseSha);
    const boundary = JSON.parse(readFileSync(join(result.roundDir, 'boundary.json'), 'utf8'));
    expect(boundary).toEqual(context.executionApproval);
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('records the non-merge commits of base..head in the context before any PR code runs', () => {
    prepareRound(options({ trustPrHead: true }));
    const context = JSON.parse(readFileSync(join(root, 'context.json'), 'utf8'));
    expect(context.productionCommits).toEqual([origin.headSha]);
  });

  it('records the list git makes of base..head, with the merge commit left out', () => {
    const merged = mergeAboveHead();
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(merged.head) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
    ]);
    prepareRound(options({ trustPrHead: true }));
    const context = JSON.parse(readFileSync(join(root, 'context.json'), 'utf8'));
    expect(context.productionCommits).toEqual([merged.sideSha, origin.headSha].sort());
  });

  it('refuses a round whose base commit cannot be fetched, instead of recording no commit list', () => {
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin, { baseRefOid: 'd'.repeat(40) }) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
    ]);
    expect(() => prepareRound(options({ trustPrHead: true }))).toThrow(/base commit d{40} of PR 7 could not be fetched/);
    expect(existsSync(join(root, 'context.json'))).toBe(false);
  });

  it('fetches the base again for a second round, so a base that moved after the cache was made is in the clone', () => {
    const first = prepareRound(options({ trustPrHead: true, now: new Date('2026-12-22T10:00:00Z') }));
    // main moves on after the cache exists; the PR head does not contain the new commit.
    writeFileSync(join(origin.url, 'next.txt'), 'next\n');
    git(origin.url, ['add', 'next.txt']);
    git(origin.url, ['commit', '-q', '-m', 'next']);
    const newBase = git(origin.url, ['rev-parse', 'HEAD']);
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin, { baseRefOid: newBase }) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
    ]);
    const second = prepareRound(options({ trustPrHead: true, now: new Date('2026-12-22T10:00:01Z') }));
    expect(second.roundDir).not.toBe(first.roundDir);
    expect(second.context.productionCommits).toEqual([origin.headSha]);
    execFileSync('git', ['-C', join(second.roundDir, 'clone'), 'cat-file', '-e', `${newBase}^{commit}`]);
  });

  it('writes a waived approval with its reason and a boundary.json equal to it', () => {
    const result = prepareRound(options({ execution: 'waived', reason: 'java recipe: PR code runs only in containers' }));
    expect(result.context.executionApproval.mode).toBe('waived');
    expect(result.context.executionApproval.reason).toBe('java recipe: PR code runs only in containers');
    const boundary = JSON.parse(readFileSync(join(result.roundDir, 'boundary.json'), 'utf8'));
    expect(boundary).toEqual(result.context.executionApproval);
  });

  it('refuses a waived round without a reason', () => {
    expect(() => prepareRound(options({ execution: 'waived' }))).toThrow(/reason/);
  });

  it('checks out the PR head in the round clone', () => {
    const result = prepareRound(options({ trustPrHead: true }));
    const clone = join(result.roundDir, 'clone');
    const head = readFileSync(join(clone, '.git', 'HEAD'), 'utf8');
    expect(head.trim()).toBe(origin.headSha);
  });

  it('copies the cache objects into the round clone, so no object file of the clone is shared with the cache', () => {
    const result = prepareRound(options({ trustPrHead: true }));
    const files = objectFiles(join(result.roundDir, 'clone', '.git', 'objects'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(statSync(file).nlink).toBe(1);
  });

  it('snapshots the comment ids before the round', () => {
    const result = prepareRound(options({ trustPrHead: true }));
    const snapshot = JSON.parse(readFileSync(join(result.roundDir, 'comments-before.json'), 'utf8'));
    expect(snapshot.ids).toEqual([11, 12]);
  });

  it('refuses --trust-pr-head when the operator has no write permission on the repository', () => {
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"read"}\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
    ]);
    expect(() => prepareRound(options({ trustPrHead: true }))).toThrow(/no write permission/);
    expect(existsSync(join(root, 'context.json'))).toBe(false);
  });

  it.each([
    ['an option for git', '--upload-pack=touch /tmp/omc-x'],
    ['an ext helper', 'ext::sh -c touch /tmp/omc-x'],
    ['a file URL', 'file:///etc'],
  ])('refuses a clone URL that is %s', (_label, cloneUrl) => {
    expect(() => prepareRound(options({ trustPrHead: true, cloneUrl }))).toThrow(/clone URL/);
    expect(existsSync(join(root, 'omc'))).toBe(false);
  });

  it('gives the head back to the gate when a watch round fails after the head was registered', () => {
    const stateDir = join(root, 'omc', 'state', 'verify-pr-watch');
    // The PR's base commit is one the origin does not have, so the base fetch fails after the head was registered.
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin, { baseRefOid: 'd'.repeat(40) }) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'collaborators/alice/permission', stdout: '{"permission":"admin"}\n' },
      { match: 'issues/7/comments', stdout: '11\n12\n' },
    ]);
    expect(() => prepareRound(options({ watch: true, trustPrHead: true }))).toThrow(/could not be fetched/);
    expect(loadWatchState(stateDir, 7)?.inFlightHeads).toEqual([]);
    expect(pollWatchGate(stateDir, 7, { state: 'OPEN', headRefOid: origin.headSha })).toBe(`resync ${origin.headSha}`);
  });

  it('does not consume a watch round when the approval is refused', () => {
    expect(() => prepareRound(options({ watch: true }))).toThrow(/needs an approval/);
    expect(loadWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7)?.seq).toBe(0);
  });

  it('numbers a watch round from the registration and stores that number in the context', () => {
    const result = prepareRound(options({ watch: true, trustPrHead: true }));
    expect(result.context.round).toBe(1);
    expect(loadWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7)?.seq).toBe(1);
  });

  it('marks the prepared head in flight: the gate is silent for it, and holds a new head until the round completes', () => {
    const stateDir = join(root, 'omc', 'state', 'verify-pr-watch');
    const next = 'b'.repeat(40);
    prepareRound(options({ watch: true, trustPrHead: true }));
    expect(loadWatchState(stateDir, 7)?.inFlightHeads).toEqual([origin.headSha]);
    expect(pollWatchGate(stateDir, 7, { state: 'OPEN', headRefOid: origin.headSha })).toBeUndefined();
    expect(pollWatchGate(stateDir, 7, { state: 'OPEN', headRefOid: next })).toBeUndefined();
    completeHead(stateDir, 7, origin.headSha);
    expect(pollWatchGate(stateDir, 7, { state: 'OPEN', headRefOid: next })).toBe(`resync ${next}`);
  });

  it('lets --release give back and --complete mark the head that prepare registered', () => {
    const stateDir = join(root, 'omc', 'state', 'verify-pr-watch');
    prepareRound(options({ watch: true, trustPrHead: true }));
    releaseWatch(stateDir, 7);
    expect(loadWatchState(stateDir, 7)?.inFlightHeads).toEqual([]);
    expect(pollWatchGate(stateDir, 7, { state: 'OPEN', headRefOid: origin.headSha })).toBe(`resync ${origin.headSha}`);
    completeHead(stateDir, 7, origin.headSha);
    expect(loadWatchState(stateDir, 7)).toMatchObject({ inFlightHeads: [], verifiedHeads: [origin.headSha] });
  });

  it('accepts an approval comment that carries the marker and a writer as its author', () => {
    const state = ensureWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7);
    setGhRules(binDir, approvalRules(`Approved.\n<!-- omc-verify-approval mode=host head=${origin.headSha} round=1 nonce=${state.registrationNonce} -->`));
    const result = prepareRound(options({ approval: APPROVAL }));
    expect(result.context.executionApproval.approval).toBe(APPROVAL);
    expect(result.context.executionApproval.by).toBe('bob');
  });

  it('refuses an approval comment whose author has no write permission', () => {
    const state = ensureWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7);
    setGhRules(binDir, [
      ...approvalRules(`<!-- omc-verify-approval mode=host head=${origin.headSha} round=1 nonce=${state.registrationNonce} -->`),
    ].map((rule) => (rule.match === 'collaborators/bob/permission' ? { ...rule, stdout: '{"permission":"read"}\n' } : rule)));
    expect(() => prepareRound(options({ approval: APPROVAL }))).toThrow(/permission/);
  });

  it.each(['head', 'round', 'nonce', 'mode'])('refuses an approval whose marker carries another %s', (field) => {
    const state = ensureWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7);
    const expected: Record<string, string | number> = { mode: 'host', head: origin.headSha, round: 1, nonce: state.registrationNonce };
    const other: Record<string, string | number> = { mode: 'vm', head: 'f'.repeat(40), round: 2, nonce: 'e'.repeat(64) };
    const marker = { ...expected, [field]: other[field] };
    setGhRules(binDir, approvalRules(`<!-- omc-verify-approval mode=${marker.mode} head=${marker.head} round=${marker.round} nonce=${marker.nonce} -->`));
    expect(() => prepareRound(options({ approval: APPROVAL }))).toThrow(
      new RegExp(`approval marker does not match: expected mode=host head=${origin.headSha} round=1 nonce=${state.registrationNonce}`),
    );
  });

  it('refuses an approval comment that carries no marker, and names the exact marker line it expects', () => {
    setGhRules(binDir, approvalRules('Looks good.'));
    expect(() => prepareRound(options({ approval: APPROVAL }))).toThrow(
      `approval comment has no omc-verify-approval marker; expected <!-- omc-verify-approval mode=host head=${origin.headSha} round=1 nonce=none -->`,
    );
  });

  it('refuses an approval comment that sits on another issue of the repository', () => {
    const state = ensureWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7);
    const body = `<!-- omc-verify-approval mode=host head=${origin.headSha} round=1 nonce=${state.registrationNonce} -->`;
    setGhRules(binDir, approvalRules(body, 'https://api.github.com/repos/octo/repo/issues/8'));
    expect(() => prepareRound(options({ approval: APPROVAL }))).toThrow(/is not on octo\/repo PR 7/);
  });
});
