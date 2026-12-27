/**
 * `omc stack status` with a stubbed gh (a script on PATH that reads per-ref JSON files) and a real git repo in a
 * temp directory. Covers the gate, the stale and retarget states, the sync prompt text and the parent lookup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { stackCommand } from '../commands/stack.js';

const FAKE_GH = `#!/bin/sh
# gh pr view REF --json FIELDS: prints the JSON file of REF (a slash in REF is a underscore in the file name),
# or fails like gh does for an unknown branch.
file="$FAKE_GH_DATA/$(printf '%s' "$3" | tr '/' '_').json"
if [ -f "$file" ]; then cat "$file"; else echo "no pull requests found" >&2; exit 1; fi
`;

let root: string;
let repo: string;
let bin: string;
let data: string;
let savedPath: string | undefined;
let savedCwd: string;
let savedSwitch: string | undefined;

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function commit(name: string, message: string): string {
  writeFileSync(join(repo, name), `${message}\n`);
  git(['add', name]);
  git(['commit', '-q', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

function fakePr(ref: string, view: Record<string, unknown>): void {
  writeFileSync(join(data, `${ref.replace(/\//g, '_')}.json`), JSON.stringify(view));
}

function output(lines: string[]): string {
  return lines.join('\n');
}

async function runStatus(args: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
    lines.push(items.map(String).join(' '));
  });
  try {
    await stackCommand(['status', ...args]);
  } finally {
    spy.mockRestore();
  }
  return output(lines);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-stack-cli-'));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  data = join(root, 'gh-data');
  for (const dir of [repo, bin, data]) mkdirSync(dir);
  git(['init', '-q']);
  git(['config', 'user.email', 'test@test.com']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(join(bin, 'gh'), FAKE_GH);
  chmodSync(join(bin, 'gh'), 0o755);
  savedPath = process.env.PATH;
  savedCwd = process.cwd();
  savedSwitch = process.env.OMC_TEAM_STACK_BASE;
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
  process.env.FAKE_GH_DATA = data;
  process.env.OMC_TEAM_STACK_BASE = '1';
  process.chdir(repo);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.chdir(savedCwd);
  process.env.PATH = savedPath;
  if (savedSwitch === undefined) delete process.env.OMC_TEAM_STACK_BASE;
  else process.env.OMC_TEAM_STACK_BASE = savedSwitch;
  delete process.env.FAKE_GH_DATA;
  process.exitCode = 0;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc stack status', () => {
  it('refuses to run while OMC_TEAM_STACK_BASE is off', async () => {
    delete process.env.OMC_TEAM_STACK_BASE;
    await stackCommand(['status', '--branch', 'feat/two']);
    expect(process.exitCode).toBe(1);
  });

  it('prints the stale state, the sync prompt with a sanitized title, and no push authority', async () => {
    const base = commit('a.txt', 'one');
    git(['branch', 'feat/one']);
    git(['checkout', '-q', '-b', 'feat/two']);
    const childHead = commit('b.txt', 'two');
    git(['checkout', '-q', 'feat/one']);
    const parentHead = commit('c.txt', 'parent moved');
    expect(parentHead).not.toBe(base);
    fakePr('feat/two', {
      title: 'Second\u0007 layer',
      state: 'OPEN',
      baseRefName: 'feat/one',
      headRefName: 'feat/two',
      headRefOid: childHead,
      statusCheckRollup: [],
      reviewDecision: '',
      mergeable: 'MERGEABLE',
    });
    fakePr('feat/one', { title: 'First', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: parentHead });

    const text = await runStatus(['--branch', 'feat/two', '--prompt']);
    expect(text).toContain('state: upstream-updated-stale');
    expect(text).toContain('actionable: true');
    expect(text).toContain('Sync layer feat/two (state: upstream-updated-stale) onto feat/one.');
    expect(text).toContain('Layer title: Second layer');
    expect(text).not.toContain('\u0007');
    expect(text).toContain('Do not force-push without explicit approval.');
  });

  it('counts a failing legacy status context as a checks blocker', async () => {
    const head = commit('a.txt', 'one');
    fakePr('feat/one', {
      title: 'One', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: head,
      statusCheckRollup: [{ __typename: 'StatusContext', context: 'legacy', state: 'FAILURE' }],
      reviewDecision: '', mergeable: 'MERGEABLE',
    });
    const text = await runStatus(['--branch', 'feat/one']);
    expect(text).toContain('blockers: checks:FAILURE');
  });

  it('does not count a cancelled run that a later run of the same check replaced', async () => {
    const head = commit('a.txt', 'one');
    fakePr('feat/one', {
      title: 'One', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: head,
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'CANCELLED', startedAt: '2026-12-20T10:00:00Z' },
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'SUCCESS', startedAt: '2026-12-20T11:00:00Z' },
      ],
      reviewDecision: '', mergeable: 'MERGEABLE',
    });
    const text = await runStatus(['--branch', 'feat/one']);
    expect(text).not.toContain('checks:FAILURE');
  });

  it('keeps an older failure that a later success of the same check does not replace', async () => {
    const head = commit('a.txt', 'one');
    fakePr('feat/one', {
      title: 'One', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: head,
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'FAILURE', startedAt: '2026-12-20T10:00:00Z' },
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'SUCCESS', startedAt: '2026-12-20T11:00:00Z' },
      ],
      reviewDecision: '', mergeable: 'MERGEABLE',
    });
    const text = await runStatus(['--branch', 'feat/one']);
    expect(text).toContain('blockers: checks:FAILURE');
  });

  it('keeps an older timed-out run that a later success of the same check does not replace', async () => {
    const head = commit('a.txt', 'one');
    fakePr('feat/one', {
      title: 'One', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: head,
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'TIMED_OUT', startedAt: '2026-12-20T10:00:00Z' },
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'SUCCESS', startedAt: '2026-12-20T11:00:00Z' },
      ],
      reviewDecision: '', mergeable: 'MERGEABLE',
    });
    const text = await runStatus(['--branch', 'feat/one']);
    expect(text).toContain('blockers: checks:FAILURE');
  });

  it('counts a cancelled run that is newer than a passing run of the same check', async () => {
    const head = commit('a.txt', 'one');
    fakePr('feat/one', {
      title: 'One', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: head,
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'SUCCESS', startedAt: '2026-12-20T10:00:00Z' },
        { __typename: 'CheckRun', name: 'build', workflowName: 'CI', conclusion: 'CANCELLED', startedAt: '2026-12-20T11:00:00Z' },
      ],
      reviewDecision: '', mergeable: 'MERGEABLE',
    });
    const text = await runStatus(['--branch', 'feat/one']);
    expect(text).toContain('blockers: checks:FAILURE');
  });

  it('counts a cancelled check run as a checks blocker', async () => {
    const head = commit('a.txt', 'one');
    fakePr('feat/one', {
      title: 'One', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/one', headRefOid: head,
      statusCheckRollup: [{ __typename: 'CheckRun', conclusion: 'CANCELLED' }],
      reviewDecision: '', mergeable: 'MERGEABLE',
    });
    const text = await runStatus(['--branch', 'feat/one']);
    expect(text).toContain('blockers: checks:FAILURE');
  });

  it('reports the retarget state when the parent merged and the child still targets its branch', async () => {
    const base = commit('a.txt', 'one');
    git(['branch', 'feat/one']);
    git(['checkout', '-q', '-b', 'feat/two']);
    const childHead = commit('b.txt', 'two');
    fakePr('feat/two', {
      title: 'Second', state: 'OPEN', baseRefName: 'feat/one', headRefName: 'feat/two', headRefOid: childHead,
    });
    fakePr('feat/one', { title: 'First', state: 'MERGED', baseRefName: 'main', headRefName: 'feat/one', headRefOid: base });

    const text = await runStatus(['--branch', 'feat/two']);
    expect(text).toContain('state: upstream-merged-retarget');
    expect(text).toContain('actionable: true');
  });

  it('prints a retarget prompt that rebases onto the parent base branch and retargets to it', async () => {
    const base = commit('a.txt', 'one');
    git(['branch', 'feat/one']);
    git(['checkout', '-q', '-b', 'feat/two']);
    const childHead = commit('b.txt', 'two');
    fakePr('feat/two', {
      title: 'Second', state: 'OPEN', baseRefName: 'feat/one', headRefName: 'feat/two', headRefOid: childHead,
    });
    fakePr('feat/one', { title: 'First', state: 'MERGED', baseRefName: 'main', headRefName: 'feat/one', headRefOid: base });

    const text = await runStatus(['--branch', 'feat/two', '--prompt']);
    expect(text).toContain('Rebase feat/two onto origin/main and retarget its PR from feat/one to main.');
    expect(text).not.toContain('to feat/one.');
  });

  it('answers unknown when the parent branch was deleted and the child was retargeted to main', async () => {
    commit('a.txt', 'one');
    git(['checkout', '-q', '-b', 'feat/two']);
    const childHead = commit('b.txt', 'two');
    fakePr('feat/two', {
      title: 'Second', state: 'OPEN', baseRefName: 'main', headRefName: 'feat/two', headRefOid: childHead,
    });
    // No PR is found under the child's base name (main), so the layer cannot be classified.

    const text = await runStatus(['--branch', 'feat/two']);
    expect(text).toContain('state: unknown');
    expect(text).toContain('actionable: false');
  });
});
