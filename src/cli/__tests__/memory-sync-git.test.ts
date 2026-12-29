import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { note, tempDir, writeProjectMemory, writeText } from '../../features/memory-bundle/__tests__/test-helpers.js';
import { deviceIdOf } from '../../features/memory-bundle/sync.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import { memorySyncCommand, memorySyncStatusCommand, registerMemoryBundleCommands } from '../commands/memory-bundle.js';

const REF = 'refs/omc/memory';
const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();
}

describe('omc memory sync through a git remote (CLI)', () => {
  let dirs: string[];
  let lines: string[];

  beforeEach(() => {
    dirs = [];
    lines = [];
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  /** A project with its own memory set and one commit, so its index and branches exist. */
  function project(): string {
    const dir = tempDir('omc-sync-git-project-');
    dirs.push(dir);
    writeText(join(dir, 'README.md'), 'readme\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'init');
    return dir;
  }

  /** A bare repository standing for the remote. */
  function remote(): string {
    const bare = join(scratch('omc-sync-git-remote-'), 'remote.git');
    execFileSync('git', ['init', '--bare', '--quiet', bare], { stdio: 'ignore' });
    return bare;
  }

  /** A `gh` that prints `body` on the PATH, so no GitHub call leaves the machine. */
  function fakeGh(body: string): void {
    const bin = scratch('omc-sync-git-gh-');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  }

  /** The sync through a local bare remote; a path is not GitHub, so the non-private consent is given. */
  function syncGit(projectRoot: string, bare: string, extra: { yes?: boolean } = {}): Promise<number> {
    return memorySyncCommand({ project: projectRoot, git: bare, allowNonPrivate: true, ...extra });
  }

  async function notesOf(projectRoot: string): Promise<string[]> {
    return ((await loadProjectMemory(projectRoot))?.customNotes ?? []).map((entry) => entry.content);
  }

  it('exits 1 when neither --dir nor --git is given', async () => {
    const local = project();

    expect(await memorySyncCommand({ project: local })).toBe(1);
    expect(lines.join('\n')).toMatch(/exactly one of --dir <folder> or --git <remote>/);
  });

  it('exits 1 when both --dir and --git are given, and changes nothing', async () => {
    const bare = remote();
    const local = project();
    const shared = scratch('omc-sync-git-shared-');

    expect(await memorySyncCommand({ project: local, dir: shared, git: bare, allowNonPrivate: true })).toBe(1);
    expect(lines.join('\n')).toMatch(/exactly one of --dir <folder> or --git <remote>/);
    expect(git(bare, 'for-each-ref', REF)).toBe('');
  });

  it('exits 1 when --push or --pull is given with --git', async () => {
    const bare = remote();
    const local = project();

    expect(await memorySyncCommand({ project: local, git: bare, allowNonPrivate: true, push: true })).toBe(1);
    expect(await memorySyncCommand({ project: local, git: bare, allowNonPrivate: true, pull: true })).toBe(1);
    expect(lines.join('\n')).toMatch(/--push and --pull work only with --dir/);
    expect(git(bare, 'for-each-ref', REF)).toBe('');
  });

  it('holds a new device, a new skill and a changed skill with exit 3, and imports them with --yes', async () => {
    const bare = remote();
    const a = project();
    const b = project();
    const idA = deviceIdOf(a).id;
    await writeProjectMemory(a, [note('from A')]);
    writeText(join(a, '.omc', 'skills', 'review.md'), 'review v1\n');

    lines = [];
    expect(await syncGit(a, bare, { yes: true })).toBe(0);
    expect(lines.join('\n')).toContain('deletions do not travel, and git history keeps what was sent');

    await writeProjectMemory(b, [note('from B')]);
    lines = [];
    expect(await syncGit(b, bare)).toBe(3);
    expect(lines).toContain(`held: ${idA}: new device`);
    expect(lines.join('\n')).toContain('to approve, run the same command with --yes');
    expect(await notesOf(b)).not.toContain('from A');

    expect(await syncGit(b, bare, { yes: true })).toBe(0);
    expect(await notesOf(b)).toContain('from A');
    expect(existsSync(join(b, '.omc', 'skills', 'review.md'))).toBe(true);

    writeText(join(a, '.omc', 'skills', 'review.md'), 'review v2\n');
    expect(await syncGit(a, bare, { yes: true })).toBe(0);
    lines = [];
    expect(await syncGit(b, bare)).toBe(3);
    expect(lines).toContain(`held: ${idA}: skill:.omc/skills/review.md changed`);
  });

  it('does not print a token in the address', async () => {
    fakeGh('exit 1');
    const local = project();
    const token = `ghp_${'a'.repeat(36)}`;
    const address = `https://${token}@github.com/example-owner/example-repo.git`;

    const code = await memorySyncCommand({ project: local, git: address, yes: true });

    expect(code).toBe(3);
    const output = lines.join('\n');
    expect(output).not.toContain(token);
    expect(output).toContain('https://***@github.com/example-owner/example-repo.git');
  });

  it('reports the sync state before the first sync, and after it', async () => {
    const bare = remote();
    const local = project();

    expect(memorySyncStatusCommand({ project: local, json: true })).toBe(0);
    const before = JSON.parse(lines.join('\n')) as Record<string, unknown>;
    expect(before).toMatchObject({ initialised: false, head: null, lastExchange: null, devices: [], held: [], conflicts: 0, unsentChanges: false });

    await writeProjectMemory(local, [note('local')]);
    expect(await syncGit(local, bare)).toBe(3);
    lines = [];
    expect(memorySyncStatusCommand({ project: local, json: true })).toBe(0);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ initialised: true, head: null, unsentChanges: true });

    expect(await syncGit(local, bare, { yes: true })).toBe(0);
    lines = [];
    expect(memorySyncStatusCommand({ project: local })).toBe(0);
    const after = lines.join('\n');
    expect(after).toContain('unsent changes: no');
    expect(after).not.toContain('last exchange: none');
  });

  it('parses --git, --yes and sync-status through the registered commands', async () => {
    const bare = remote();
    const local = project();
    // Each parse gets its own program, so the options of one command do not carry into the next.
    const parse = async (...args: string[]) => {
      const program = new Command();
      registerMemoryBundleCommands(program.command('memory'));
      await program.parseAsync(['memory', ...args], { from: 'user' });
    };

    await parse('sync', '--git', bare, '--allow-non-private', '--yes', '--project', local);
    expect(process.exitCode).toBe(0);
    expect(git(bare, 'for-each-ref', REF)).not.toBe('');

    lines = [];
    await parse('sync-status', '--json', '--project', local);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ initialised: true });
  });
});
