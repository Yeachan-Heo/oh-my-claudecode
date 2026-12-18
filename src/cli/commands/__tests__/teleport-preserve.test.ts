import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teleportRemoveCommand } from '../teleport.js';

// Real repositories and worktrees: the snapshot is only meaningful against git itself.
const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
}

// A main repository and a worktree of it, with one tracked and one untracked change in the worktree.
function dirtyWorktree(): { mainRepo: string; worktree: string } {
  const mainRepo = mkdtempSync(join(tmpdir(), 'omc-teleport-main-'));
  created.push(mainRepo);
  git(mainRepo, ['init', '-q']);
  writeFileSync(join(mainRepo, 'README.md'), 'one\n');
  git(mainRepo, ['add', 'README.md']);
  git(mainRepo, ['commit', '-q', '-m', 'init']);

  const root = join(homedir(), 'Workspace', 'omc-worktrees');
  mkdirSync(root, { recursive: true });
  const worktree = join(root, `preserve-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  created.push(worktree);
  git(mainRepo, ['worktree', 'add', '-q', '-b', `branch-${Date.now()}`, worktree]);
  writeFileSync(join(worktree, 'README.md'), 'two\n');
  writeFileSync(join(worktree, 'new.txt'), 'untracked\n');
  return { mainRepo, worktree };
}

describe('teleportRemoveCommand with OMC_PRESERVE_DIRTY', () => {
  let logged: string[];

  beforeEach(() => {
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.OMC_PRESERVE_DIRTY;
    delete process.env.OMC_PRESERVE_MAX_BYTES;
  });

  it('removes the worktree after preserving its tracked and untracked changes in the main repository', async () => {
    const { mainRepo, worktree } = dirtyWorktree();
    process.env.OMC_PRESERVE_DIRTY = '1';

    const result = await teleportRemoveCommand(worktree, { force: true, json: true });

    expect(result).toBe(0);
    expect(existsSync(worktree)).toBe(false);
    const output = JSON.parse(logged.at(-1) ?? '{}') as { success: boolean; preserved: string };
    expect(output.success).toBe(true);
    expect(output.preserved.startsWith(join(mainRepo, '.git', 'omc-preserve') + '/')).toBe(true);
    expect(readFileSync(join(output.preserved, 'untracked', 'new.txt'), 'utf8')).toBe('untracked\n');

    const manifest = JSON.parse(readFileSync(join(output.preserved, 'manifest.json'), 'utf8')) as { stashRef: string };
    git(mainRepo, ['stash', 'apply', '-q', manifest.stashRef]);
    expect(readFileSync(join(mainRepo, 'README.md'), 'utf8')).toBe('two\n');
  });

  it('refuses to remove the worktree when require is set and the snapshot is incomplete', async () => {
    const { worktree } = dirtyWorktree();
    process.env.OMC_PRESERVE_DIRTY = 'require';
    process.env.OMC_PRESERVE_MAX_BYTES = '4';

    const result = await teleportRemoveCommand(worktree, { force: true, json: true });

    expect(result).toBe(1);
    expect(existsSync(worktree)).toBe(true);
    expect(JSON.parse(logged.at(-1) ?? '{}')).toMatchObject({ success: false });
  });
});
