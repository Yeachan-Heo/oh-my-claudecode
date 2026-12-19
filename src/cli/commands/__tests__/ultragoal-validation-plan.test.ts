import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ultragoalCommand } from '../ultragoal.js';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  });
}

describe('ultragoal validation-plan', () => {
  let cwd: string;
  let original: string;
  let out: string[];
  let err: string[];

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-validation-plan-cli-'));
    original = process.cwd();
    process.chdir(cwd);
    git(cwd, ['init', '-q']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    await mkdir(join(cwd, 'docs'), { recursive: true });
    await writeFile(join(cwd, 'docs', 'guide.md'), '# guide\n');
    git(cwd, ['add', 'docs/guide.md']);
    git(cwd, ['commit', '-q', '-m', 'initial']);
    await writeFile(join(cwd, 'docs', 'notes.md'), '# notes\n');
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(original);
    vi.restoreAllMocks();
    process.exitCode = undefined;
    await rm(cwd, { recursive: true, force: true });
  });

  it('prints the level, lanes and changed paths as JSON', async () => {
    await ultragoalCommand(['validation-plan', '--json']);
    const payload = JSON.parse(out.join('')) as { ok: boolean; level: string; lanes: string[]; paths: string[] };
    expect(payload.ok).toBe(true);
    expect(payload.level).toBe('low');
    expect(payload.lanes).toEqual(['qa']);
    expect(payload.paths).toEqual(['docs/guide.md', 'docs/notes.md']);
  });

  it('rejects an unknown --risk value', async () => {
    await ultragoalCommand(['validation-plan', '--risk', 'severe']);
    expect(err.join('\n')).toMatch(/Unknown --risk "severe"/);
    expect(process.exitCode).toBe(1);
  });

  it('a --base followed by another flag is an error, and the flag is not taken as the base', async () => {
    await ultragoalCommand(['validation-plan', '--base', '--json']);
    expect(err.join('\n')).toMatch(/Missing value for --base/);
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('a base that is not a commit prints a message and exits 1, without a stack trace', async () => {
    await expect(ultragoalCommand(['validation-plan', '--base', 'mian'])).resolves.toBeUndefined();
    expect(err.join('\n')).toMatch(/\[ultragoal\] Base "mian" is not a commit/);
    expect(process.exitCode).toBe(1);
  });

  it('outside a git repository it prints a message and exits 1', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'omc-validation-plan-plain-'));
    process.chdir(plain);
    try {
      await expect(ultragoalCommand(['validation-plan'])).resolves.toBeUndefined();
      expect(err.join('\n')).toMatch(/^\[ultragoal\] /);
      expect(process.exitCode).toBe(1);
    } finally {
      process.chdir(cwd);
      await rm(plain, { recursive: true, force: true });
    }
  });
});
