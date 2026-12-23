import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalWorktreeProvider } from '../../features/sandbox/local-worktree.js';
import type { SandboxProvider } from '../../features/sandbox/spi.js';
import { SandboxError } from '../../features/sandbox/spi.js';
import { sandboxCommand } from '../sandbox.js';

// The provider is the real one unless a test queues a stub for the next call.
vi.mock('../../features/sandbox/local-worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/sandbox/local-worktree.js')>();
  return { ...actual, createLocalWorktreeProvider: vi.fn(actual.createLocalWorktreeProvider) };
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('omc sandbox', () => {
  let repo: string;
  let previousCwd: string;
  let logs: string[];
  let errors: string[];

  async function run(...args: string[]): Promise<void> {
    logs = [];
    errors = [];
    const command = sandboxCommand();
    await command.parseAsync(['node', 'sandbox', ...args]);
  }

  beforeEach(() => {
    previousCwd = process.cwd();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-cli-')));
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.email', 'owner@example.invalid']);
    git(repo, ['config', 'user.name', 'owner']);
    writeFileSync(join(repo, 'a.txt'), 'original\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(repo, 'b.txt'), 'untracked\n');
    process.chdir(repo);
    process.env.OMC_SANDBOX = '1';
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.OMC_SANDBOX;
    process.exitCode = undefined;
    process.chdir(previousCwd);
    rmSync(repo, { recursive: true, force: true });
  });

  it('snapshots, forks, lists and destroys a branch that keeps the snapshot files', async () => {
    await run('snapshot');
    const snapshotId = /Snapshot ([0-9a-f]{12}) created/.exec(logs.join('\n'))?.[1];
    expect(snapshotId).toBeDefined();

    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    await run('fork', snapshotId as string);
    const forkLine = /Branch ([0-9a-f]{12}) at (.+)$/m.exec(logs.join('\n'));
    expect(forkLine).not.toBeNull();
    const [, branchId, location] = forkLine as RegExpExecArray;

    expect(readFileSync(join(location, 'a.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(join(location, 'b.txt'), 'utf8')).toBe('untracked\n');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('changed\n');

    await run('list');
    expect(logs.join('\n')).toContain(branchId);

    await run('destroy', branchId);
    expect(existsSync(location)).toBe(false);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(location);
    expect(process.exitCode).toBeUndefined();

    await run('destroy', branchId);
    expect(process.exitCode).toBeUndefined();

    await run('release', snapshotId as string);
    expect(process.exitCode).toBeUndefined();
    await run('list');
    expect(logs.at(-1)).toBe('No sandbox snapshots or branches.');
  });

  it('fails with snapshot_not_found and exit code 1 for an unknown snapshot', async () => {
    await run('fork', 'ffffffffffff');
    expect(errors.join('\n')).toContain('snapshot_not_found');
    expect(process.exitCode).toBe(1);
  });

  it('does nothing without OMC_SANDBOX=1', async () => {
    delete process.env.OMC_SANDBOX;
    await run('snapshot');
    expect(logs).toEqual([]);
    expect(errors.join('\n')).toContain('OMC_SANDBOX=1');
    expect(process.exitCode).toBe(1);
  });

  it('says when a destroy or release removed nothing, and does not claim it did', async () => {
    await run('destroy', '000000000000');
    expect(logs.join('\n')).toContain('Branch 000000000000 not found: nothing destroyed.');
    expect(logs.join('\n')).not.toMatch(/^Branch \S+ destroyed\.$/m);
    expect(process.exitCode).toBeUndefined();

    await run('release', 'ffffffffffff');
    expect(logs.join('\n')).toContain('nothing released.');
    expect(logs.join('\n')).not.toMatch(/^Snapshot \S+ released\.$/m);
    expect(process.exitCode).toBeUndefined();
  });

  it('keeps .omc/ out of a snapshot taken after a fork, when .omc is not ignored', async () => {
    await run('snapshot');
    const first = /Snapshot ([0-9a-f]{12}) created/.exec(logs.join('\n'))?.[1] as string;
    await run('fork', first);

    await run('snapshot');
    const second = /Snapshot ([0-9a-f]{12}) created/.exec(logs.join('\n'))?.[1] as string;
    await run('fork', second);
    const location = /Branch [0-9a-f]{12} at (.+)$/m.exec(logs.join('\n'))?.[1] as string;

    expect(existsSync(join(location, '.omc'))).toBe(false);
    expect(git(location, ['ls-files']).split('\n').sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('shows and releases only the snapshots of the repository it runs in', async () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-ws-cli-')));
    try {
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      const repoA = join(workspace, 'a');
      const repoB = join(workspace, 'b');
      for (const dir of [repoA, repoB]) {
        mkdirSync(dir);
        git(dir, ['init', '-q']);
        git(dir, ['config', 'user.email', 'owner@example.invalid']);
        git(dir, ['config', 'user.name', 'owner']);
        writeFileSync(join(dir, 'a.txt'), 'original\n');
        git(dir, ['add', 'a.txt']);
        git(dir, ['commit', '-q', '-m', 'init']);
      }

      process.chdir(repoA);
      await run('snapshot');
      const snapshotId = /Snapshot ([0-9a-f]{12}) created/.exec(logs.join('\n'))?.[1] as string;

      process.chdir(repoB);
      await run('list');
      expect(logs.join('\n')).toBe('No sandbox snapshots or branches.');
      await run('release', snapshotId);
      expect(logs.join('\n')).toContain('nothing released.');

      process.chdir(repoA);
      await run('list');
      expect(logs.join('\n')).toContain(snapshotId);
    } finally {
      process.chdir(previousCwd);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('prints control characters from an error message and from a listed location as escapes, not raw', async () => {
    const hostile = '\x1b]0;owned\x07';
    vi.mocked(createLocalWorktreeProvider).mockReturnValueOnce({
      fork: () => {
        throw new SandboxError('snapshot_not_found', `unknown snapshot "${hostile}"`);
      },
    } as unknown as SandboxProvider);
    await run('fork', 'ffffffffffff');
    expect(errors.join('\n')).toContain('\\x1b]0;owned\\x07');
    expect(errors.join('\n')).not.toContain('\x1b]0;');
    expect(process.exitCode).toBe(1);

    vi.mocked(createLocalWorktreeProvider).mockReturnValueOnce({
      list: () => ({
        snapshots: [],
        branches: [{ branch_isolation_id: 'aaaaaaaaaaaa', snapshot_id: 'bbbbbbbbbbbb', provider_id: 'local_worktree', location: `/repo/${hostile}` }],
      }),
    } as unknown as SandboxProvider);
    await run('list');
    expect(logs.join('\n')).toContain('\\x1b]0;owned\\x07');
    expect(logs.join('\n')).not.toContain('\x1b]0;');
  });

  it.skipIf(Boolean(process.versions.bun))('is registered in the omc program and runs through it', async () => {
    // Importing the root CLI parses argv unless OMC_CLI_SKIP_PARSE is set, as in lookout-cli.test.ts.
    const previousSkipParse = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    try {
      vi.resetModules();
      const { buildProgram } = await import('../index.js');
      const program = buildProgram();
      expect(program.commands.some((command) => command.name() === 'sandbox')).toBe(true);

      logs = [];
      await program.parseAsync(['node', 'omc', 'sandbox', 'list']);
      expect(logs.at(-1)).toBe('No sandbox snapshots or branches.');
    } finally {
      if (previousSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = previousSkipParse;
    }
  });
});
