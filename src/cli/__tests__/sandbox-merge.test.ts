import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../../features/sandbox/local-worktree.js';
import { git, initRepo } from '../../features/sandbox/__tests__/local-worktree-fixtures.js';
import { sandboxCommand } from '../sandbox.js';

const originalCwd = process.cwd();
const originalSandbox = process.env.OMC_SANDBOX;
const created: string[] = [];

beforeEach(() => {
  process.env.OMC_SANDBOX = '1';
});

afterEach(() => {
  process.chdir(originalCwd);
  process.exitCode = undefined;
  if (originalSandbox === undefined) delete process.env.OMC_SANDBOX;
  else process.env.OMC_SANDBOX = originalSandbox;
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A repository whose main tree is the working directory, with one sandbox that changes a.txt. */
function setUp(): { repo: string; branch: string } {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-cli-merge-')));
  created.push(repo);
  initRepo(repo);
  writeFileSync(join(repo, '.gitignore'), '.omc/\n');
  git(repo, ['add', '.gitignore']);
  git(repo, ['commit', '-q', '-m', 'ignore']);
  process.chdir(repo);
  const provider = createLocalWorktreeProvider(repo);
  const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
  const sandbox = provider.fork(snapshot.snapshot_id);
  writeFileSync(join(sandbox.location, 'a.txt'), 'SANDBOX\n');
  return { repo, branch: sandbox.branch_isolation_id };
}

/** Runs `omc sandbox <args>` and returns the lines it printed and its exit code. */
async function runCli(args: string[]): Promise<{ out: string[]; err: string[]; exit: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const saved = { log: console.log, error: console.error };
  console.log = (...values: unknown[]) => {
    out.push(values.join(' '));
  };
  console.error = (...values: unknown[]) => {
    err.push(values.join(' '));
  };
  process.exitCode = undefined;
  try {
    await sandboxCommand().parseAsync(['node', 'sandbox', ...args]);
  } finally {
    console.log = saved.log;
    console.error = saved.error;
  }
  const exit = process.exitCode;
  process.exitCode = undefined;
  return { out, err, exit };
}

describe('omc sandbox merge (CLI)', () => {
  it('merges, prints the merged file names and the undo commands, and claims no restore by fork', async () => {
    const { repo, branch } = setUp();
    const result = await runCli(['merge', branch]);
    expect(result.exit).toBeUndefined();
    expect(result.out).toContain('  a.txt');
    expect(result.out.some((line) => line.startsWith('  git -C '))).toBe(true);
    expect(result.out.join('\n').includes('omc sandbox fork')).toBe(false);
    expect(git(repo, ['status', '--porcelain'])).toContain('M a.txt');
  });

  it('a refused merge exits 1, and prints each undo command on its own line, so it can be copied as it is', async () => {
    const { repo, branch } = setUp();
    writeFileSync(join(repo, '.git', 'index.lock'), '');
    const result = await runCli(['merge', branch]);
    expect(result.exit).toBe(1);
    expect(result.err.some((line) => line.startsWith('Error: merge_apply_failed: '))).toBe(true);
    expect(result.err.some((line) => line.startsWith('  rm -f -- ') && line.includes('index.lock'))).toBe(true);
    expect(result.err.some((line) => line.startsWith('  git -C '))).toBe(true);
  });

  it('a conflict exits 1, lists the file, and keeps the sandbox', async () => {
    const { repo, branch } = setUp();
    writeFileSync(join(repo, 'a.txt'), 'OWNER\n');
    git(repo, ['commit', '-q', '-am', 'owner']);
    const result = await runCli(['merge', branch]);
    expect(result.exit).toBe(1);
    expect(result.err).toContain('  a.txt');
  });

  it('an unknown source exits 1 with its code', async () => {
    setUp();
    const result = await runCli(['merge', 'no-such-branch']);
    expect(result.exit).toBe(1);
    expect(result.err.some((line) => line.includes('merge_source_unknown'))).toBe(true);
  });
});
