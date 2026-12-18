import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareRound } from '../prepare.js';
import { ensureWatchState } from '../watch.js';
import { installFakeTools, makeOrigin, prependPath, prViewJson, setGhRules, type GitOrigin } from './fakes.js';

let root: string;
let binDir: string;
let origin: GitOrigin;
let restorePath: () => void;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-prepare-'));
  binDir = join(root, 'bin');
  installFakeTools(binDir, join(root, 'container-home'));
  origin = makeOrigin(root);
  restorePath = prependPath(binDir);
  setGhRules(binDir, [
    { match: 'pr view', stdout: prViewJson(origin) },
    { match: 'api user', stdout: 'alice\n' },
    { match: 'issues/7/comments', stdout: '11\n12\n' },
  ]);
});

afterEach(() => {
  restorePath();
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

  it('snapshots the comment ids before the round', () => {
    const result = prepareRound(options({ trustPrHead: true }));
    const snapshot = JSON.parse(readFileSync(join(result.roundDir, 'comments-before.json'), 'utf8'));
    expect(snapshot.ids).toEqual([11, 12]);
  });

  it('accepts an approval comment that carries the marker and a writer as its author', () => {
    const state = ensureWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7);
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
      { match: 'collaborators/bob/permission', stdout: '{"permission":"write"}\n' },
      {
        match: 'issues/comments/99',
        stdout: JSON.stringify({
          body: `Approved.\n<!-- omc-verify-approval mode=host head=${origin.headSha} round=1 nonce=${state.registrationNonce} -->`,
          user: { login: 'bob' },
        }),
      },
    ]);
    const result = prepareRound(options({ approval: 'https://github.com/octo/repo/pull/7#issuecomment-99' }));
    expect(result.context.executionApproval.approval).toBe('https://github.com/octo/repo/pull/7#issuecomment-99');
    expect(result.context.executionApproval.by).toBe('bob');
  });

  it('refuses an approval comment whose author has no write permission', () => {
    const state = ensureWatchState(join(root, 'omc', 'state', 'verify-pr-watch'), 7);
    setGhRules(binDir, [
      { match: 'pr view', stdout: prViewJson(origin) },
      { match: 'api user', stdout: 'alice\n' },
      { match: 'issues/7/comments', stdout: '11\n' },
      { match: 'collaborators/bob/permission', stdout: '{"permission":"read"}\n' },
      {
        match: 'issues/comments/99',
        stdout: JSON.stringify({
          body: `<!-- omc-verify-approval mode=host head=${origin.headSha} round=1 nonce=${state.registrationNonce} -->`,
          user: { login: 'bob' },
        }),
      },
    ]);
    expect(() => prepareRound(options({ approval: 'https://github.com/octo/repo/pull/7#issuecomment-99' }))).toThrow(/permission/);
  });
});
