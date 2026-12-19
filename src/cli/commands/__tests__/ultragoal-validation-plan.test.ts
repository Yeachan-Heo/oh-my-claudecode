import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ultragoalCommand } from '../ultragoal.js';

// An inherited GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE would point git at another repository. The git calls below and
// buildValidationPlan read the same environment, so every GIT_ variable is stubbed away before the first git call.
function scrubGitEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  }
}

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
    scrubGitEnv();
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
    vi.unstubAllEnvs();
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

  it('a declared --risk high raises the docs-only change to the high level with all five lanes', async () => {
    await ultragoalCommand(['validation-plan', '--risk', 'high', '--json']);
    const payload = JSON.parse(out.join('')) as { level: string; lanes: string[] };
    expect(payload.level).toBe('high');
    expect(payload.lanes).toEqual(['unit', 'types-lint', 'qa', 'code-review', 'architect-review']);
  });

  it('accepts the --risk=high form', async () => {
    await ultragoalCommand(['validation-plan', '--risk=high', '--json']);
    expect((JSON.parse(out.join('')) as { level: string }).level).toBe('high');
  });

  it('with --base naming the commit before HEAD, counts that commit and the uncommitted file', async () => {
    await mkdir(join(cwd, 'hooks'), { recursive: true });
    await writeFile(join(cwd, 'hooks', 'hooks.json'), '{}\n');
    git(cwd, ['add', 'hooks/hooks.json']);
    git(cwd, ['commit', '-q', '-m', 'hook']);
    await ultragoalCommand(['validation-plan', '--base', 'HEAD~1', '--json']);
    const payload = JSON.parse(out.join('')) as { level: string; paths: string[]; note?: string };
    expect(payload.paths).toEqual(['docs/notes.md', 'hooks/hooks.json']);
    expect(payload.level).toBe('high');
    expect(payload.note).toBeUndefined();
  });

  it('prints the level, lanes, base and each path in text mode', async () => {
    await ultragoalCommand(['validation-plan']);
    const text = out.join('\n');
    expect(text).toMatch(/^validation level: low$/m);
    expect(text).toMatch(/^lanes: qa$/m);
    expect(text).toMatch(/^base: [0-9a-f]{40}$/m);
    expect(text).toMatch(/^path: docs\/guide\.md$/m);
    expect(text).toMatch(/^path: docs\/notes\.md$/m);
    expect(text).not.toMatch(/^note:/m);
  });

  it('text mode prints the note when HEAD is at the merge-base with the default branch', async () => {
    git(cwd, ['branch', 'main']);
    await ultragoalCommand(['validation-plan']);
    const text = out.join('\n');
    expect(text).toMatch(/^note: no commit is counted: HEAD is at the merge-base/m);
    expect(text).toMatch(/^path: docs\/notes\.md$/m);
    expect(text).not.toMatch(/^path: docs\/guide\.md$/m);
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
