/**
 * Git reads OMC makes in a repository whose core.fsmonitor names a program: the HUD status, the checkpoint snapshot and the
 * turn's dirty snapshot must not run that program.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckpoint } from '../features/checkpoint/index.js';
import { renderGitStatus, resetGitCache } from '../hud/elements/git.js';
// @ts-expect-error -- .mjs helper without a declaration file (repo pattern)
import * as autoCommit from '../../scripts/lib/auto-commit.mjs';

const tempDirs: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-fsmonitor-'));
  tempDirs.push(dir);
  return dir;
}

/** A repository with a changed file whose core.fsmonitor appends to a marker kept outside the repository. */
function makeRepo(): { dir: string; marker: string } {
  const dir = tempDir();
  const outside = tempDir();
  const marker = join(outside, 'fsmonitor-marker');
  const hook = join(outside, 'fsmonitor-hook.cjs');
  writeFileSync(hook, "require('node:fs').appendFileSync(process.argv[2], 'x'); process.stdout.write('');");
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'base.txt'), 'v1\n');
  git(dir, ['add', '.']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  git(dir, [
    'config',
    'core.fsmonitor',
    `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)} ${JSON.stringify(marker)}`,
  ]);
  writeFileSync(join(dir, 'base.txt'), 'v2\n');
  return { dir, marker };
}

// The two copies of the Stop hook run `git diff` on their own; they are checked against the exact argv they must pass.
describe('code simplifier copies ask git not to run core.fsmonitor', () => {
  it.each(['scripts/code-simplifier.mjs', 'templates/hooks/code-simplifier.mjs'])('%s', (file) => {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    expect(source).toContain("['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', 'diff', 'HEAD', '--name-only', '--diff-filter=d']");
  });
});

describe.skipIf(process.platform === 'win32')('git reads do not run core.fsmonitor', () => {
  afterEach(() => {
    resetGitCache();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('control: a plain git status on the same repository runs it', () => {
    // Without this, the three tests below could pass because the marker never fires in this environment.
    const { dir, marker } = makeRepo();
    execFileSync('git', ['status', '--porcelain'], { cwd: dir });
    expect(existsSync(marker)).toBe(true);
  });

  it('the HUD status read does not run it', () => {
    const { dir, marker } = makeRepo();
    expect(renderGitStatus(dir)).not.toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  it('the checkpoint snapshot does not run it', () => {
    const { dir, marker } = makeRepo();
    createCheckpoint(dir, 'fsmonitor probe');
    expect(existsSync(marker)).toBe(false);
  });

  it('the turn dirty snapshot does not run it', () => {
    const { dir, marker } = makeRepo();
    autoCommit.dirtySnapshot(dir);
    expect(existsSync(marker)).toBe(false);
  });
});
