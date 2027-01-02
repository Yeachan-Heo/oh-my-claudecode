/**
 * `omc memory share <id>`, run through commander against a temporary project. The write gate is the real one: an off-record
 * session refuses the copy. Only Date is faked, so nothing depends on the real clock.
 */
import { spawnSync } from 'node:child_process';
import { Command } from 'commander';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { type EntryRef, createEntry, readEntry, replaceEntry } from '../../../features/memory/entries.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { registerMemoryShareCommand } from '../memory-share.js';

const SESSION = 'memory-share-cli-session';
const BODY = 'Reservations keep port 8080.';

const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_MEMORY_GUARD',
  'OMC_OFF_RECORD',
  'OMC_STATE_DIR',
  'OMC_WIKI_HISTORY',
  'USERPROFILE',
] as const;

// Links need a privilege on Windows, so the link case runs on the other systems only.
const itWithLinks = process.platform === 'win32' ? it.skip : it;

const saved: Record<string, string | undefined> = {};
let base = '';
let logs: string[] = [];
let errors: string[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-share-cli-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.OMC_MEMORY = '1';
  process.env.CLAUDE_CODE_SESSION_ID = SESSION;
  clearWorktreeCache();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = undefined;
  rmSync(base, { recursive: true, force: true });
});

function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function seed(dir: string): EntryRef {
  return createEntry(dir, { title: 'Port rule', body: BODY, decidedOn: '2027-01-10' });
}

/** The file names in the shared folder, in name order. */
function sharedFiles(dir: string): string[] {
  return readdirSync(join(dir, '.omc', 'wiki-shared')).sort();
}

function sharedPath(dir: string, file: string): string {
  return join(dir, '.omc', 'wiki-shared', file);
}

/** Runs the memory command with these arguments and returns its exit code. */
async function cli(args: string[]): Promise<number> {
  const program = new Command();
  registerMemoryShareCommand(program.command('memory'));
  await program.parseAsync(['memory', ...args], { from: 'user' });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return Number(code);
}

/** The one line a JSON command printed, parsed. */
function lastJson(): Record<string, unknown> {
  expect(logs).toHaveLength(1);
  return JSON.parse(logs[0] ?? '') as Record<string, unknown>;
}

describe('registerMemoryShareCommand', () => {
  it('registers share with its id argument and its --project and --json options', () => {
    const memory = new Command('memory');
    registerMemoryShareCommand(memory);

    const share = memory.commands.find(command => command.name() === 'share');
    expect(share?.registeredArguments.map(argument => argument.name())).toEqual(['id']);
    expect(share?.options.map(option => option.long)).toEqual(['--project', '--json']);
  });
});

describe('memory share', () => {
  it('copies the entry and names the file to add, without committing', async () => {
    const dir = project('share');
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);

    const [file] = sharedFiles(dir);
    expect(file).toMatch(/^port-rule-[0-9a-f]{8}\.md$/);
    const path = sharedPath(dir, file);
    expect(readFileSync(path, 'utf-8')).toContain('origin: team');
    const output = logs.join('\n');
    expect(output).toContain(`Shared ${file} to ${path}.`);
    expect(output).toContain(`Nothing is committed. Add the file to the repository with: git -C "${dir}" add "${path}"`);
  });

  it('accepts the id without its .md suffix', async () => {
    const dir = project('bare-id');
    const ref = seed(dir);

    expect(await cli(['share', ref.id.slice(0, -'.md'.length), '--project', dir])).toBe(0);

    expect(sharedFiles(dir)).toHaveLength(1);
    expect(sharedFiles(dir)[0]).toMatch(/^port-rule-[0-9a-f]{8}\.md$/);
  });

  it('prints one JSON object with --json, with the removed and updated copies', async () => {
    const dir = project('json');
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(0);

    const [file] = sharedFiles(dir);
    expect(lastJson()).toEqual({ ok: true, id: file, path: sharedPath(dir, file), removed: [], updated: [] });
  });

  it('refuses an entry that is not there and writes nothing', async () => {
    const dir = project('missing');
    seed(dir);

    expect(await cli(['share', 'missing', '--project', dir])).toBe(1);

    expect(errors.join('\n')).toContain('no entry named missing.md');
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  it('refuses while the session is off-record and writes nothing', async () => {
    const dir = project('off-record');
    const ref = seed(dir);
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(1);

    expect(lastJson()).toMatchObject({ ok: false });
    expect(existsSync(join(dir, '.omc', 'wiki-shared'))).toBe(false);
  });

  itWithLinks('refuses a shared folder that links outside the project, and leaves the target alone', async () => {
    const dir = project('linked');
    const ref = seed(dir);
    const outside = join(base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(dir, '.omc', 'wiki-shared'), 'dir');

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(1);

    expect(lastJson()).toMatchObject({ ok: false });
    expect(String(lastJson().error)).toContain('is a link');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('names the earlier copy that a replacement marks as no longer in force, and the files to add', async () => {
    const dir = project('replaced');
    const first = seed(dir);
    expect(await cli(['share', first.id, '--project', dir])).toBe(0);
    const [oldFile] = sharedFiles(dir);
    const oldPath = sharedPath(dir, oldFile);
    const before = readEntry(dir, first.id);
    if (before === null) throw new Error('no entry');
    const replacement = replaceEntry(
      dir,
      first.id,
      { title: 'Port rule two', body: 'Reservations keep port 9090.', decidedOn: '2027-01-15' },
      { expectedRevision: before.revision, expectedSha256: before.sha256, requestId: 'replace-port-rule' },
    );
    logs = [];

    expect(await cli(['share', replacement.id, '--project', dir])).toBe(0);

    const newFile = sharedFiles(dir).find(file => file !== oldFile) ?? '';
    const newPath = sharedPath(dir, newFile);
    const output = logs.join('\n');
    expect(output).toContain(`Marked ${oldPath} as no longer in force.`);
    expect(output).toContain(`Nothing is committed. Add the file to the repository with: git -C "${dir}" add "${newPath}" "${oldPath}"`);

    logs = [];
    expect(await cli(['share', replacement.id, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ id: newFile, removed: [], updated: [] });
  });

  it('names the earlier copy that a title changed by hand removes', async () => {
    const dir = project('renamed');
    const ref = seed(dir);
    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);
    const [oldFile] = sharedFiles(dir);
    const oldPath = sharedPath(dir, oldFile);
    writeFileSync(ref.path, readFileSync(ref.path, 'utf-8').replace('title: "Port rule"', 'title: "Port gate"'));
    logs = [];

    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);

    expect(logs.join('\n')).toContain(`Removed the earlier copy ${oldPath}. Commit that removal, or the repository keeps the text.`);
    expect(sharedFiles(dir)).toHaveLength(1);
    expect(sharedFiles(dir)[0]).not.toBe(oldFile);
  });

  it('names a withdrawn entry first, and says its team copy now says so', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('withdrawn');
    const ref = seed(dir);
    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);
    const revision = readEntry(dir, ref.id)?.revision ?? 1;
    runWikiLifecycle(dir, { action: 'withdraw', page: ref.id, expectedRevision: revision, requestId: 'withdraw-port-rule', reason: 'test' });
    logs = [];

    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);

    expect(logs[0]).toBe(`${ref.id} is withdrawn: its team copy now says so.`);
  });

  it('names the active copy of a withdrawn entry once in the files to add', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('withdrawn-copy');
    const ref = seed(dir);
    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);
    const [file] = sharedFiles(dir);
    const path = sharedPath(dir, file);
    const revision = readEntry(dir, ref.id)?.revision ?? 1;
    runWikiLifecycle(dir, { action: 'withdraw', page: ref.id, expectedRevision: revision, requestId: 'withdraw-copy', reason: 'test' });
    logs = [];

    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);

    expect(logs).toContain(`Marked ${path} as no longer in force.`);
    expect(logs[logs.length - 1]).toBe(`Nothing is committed. Add the file to the repository with: git -C "${dir}" add "${path}"`);
  });

  it('refuses to mark a copy that holds a git conflict marker, and keeps its bytes', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = project('conflict-copy');
    const ref = seed(dir);
    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);
    const [file] = sharedFiles(dir);
    const path = sharedPath(dir, file);
    const conflict = `<<<<<<< HEAD\n${BODY}\n=======\nReservations keep port 9090.\n>>>>>>> topic`;
    const conflicted = readFileSync(path, 'utf-8').replace(BODY, conflict);
    expect(conflicted).toContain('<<<<<<< HEAD');
    writeFileSync(path, conflicted);
    const revision = readEntry(dir, ref.id)?.revision ?? 1;
    runWikiLifecycle(dir, { action: 'withdraw', page: ref.id, expectedRevision: revision, requestId: 'withdraw-conflict-copy', reason: 'test' });
    logs = [];

    expect(await cli(['share', ref.id, '--project', dir])).toBe(1);

    expect(errors.join('\n')).toContain(`team entries refused: ${path} is not marked withdrawn`);
    expect(readFileSync(path, 'utf-8')).toBe(conflicted);
  });

  it('refuses a title change while the earlier copy holds a git conflict marker, and changes nothing', async () => {
    const dir = project('conflict-renamed');
    const ref = seed(dir);
    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);
    const [oldFile] = sharedFiles(dir);
    const oldPath = sharedPath(dir, oldFile);
    const conflict = `<<<<<<< HEAD\n${BODY}\n=======\nReservations keep port 9090.\n>>>>>>> topic`;
    const conflicted = readFileSync(oldPath, 'utf-8').replace(BODY, conflict);
    expect(conflicted).toContain('<<<<<<< HEAD');
    writeFileSync(oldPath, conflicted);
    writeFileSync(ref.path, readFileSync(ref.path, 'utf-8').replace('title: "Port rule"', 'title: "Port gate"'));
    logs = [];

    expect(await cli(['share', ref.id, '--project', dir])).toBe(1);

    expect(errors.join('\n')).toContain(`team entries refused: ${oldPath} has a git conflict marker`);
    expect(sharedFiles(dir)).toEqual([oldFile]);
    expect(readFileSync(oldPath, 'utf-8')).toBe(conflicted);
    expect(logs.join('\n')).not.toContain('Removed the earlier copy');
  });
});

/** Runs git in the folder and returns its result. No identity is needed: the tests never commit. */
function git(dir: string, args: string[]) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8', windowsHide: true });
}

/** Records an empty commit, so a linked worktree can be added. The identity comes from the environment, not from git config. */
function commitEmpty(dir: string): void {
  const identity = {
    GIT_AUTHOR_NAME: 'OMC Test',
    GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
    GIT_COMMITTER_NAME: 'OMC Test',
    GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
  };
  const result = spawnSync('git', ['-C', dir, 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'init'], {
    encoding: 'utf-8',
    env: { ...process.env, ...identity },
    windowsHide: true,
  });
  expect(result.status).toBe(0);
}

/** The OMC block as an older version wrote it: no rule for the shared folder. */
const OLD_BLOCK = ['# BEGIN OMC local artifacts', '!/.omc/', '.omc/*', '!.omc/skills/', '!.omc/skills/**', '# END OMC local artifacts', ''].join('\n');

describe('memory share in a git repository', () => {
  it('completes an older OMC block, so git takes the shared file and keeps the user line', async () => {
    const dir = project('old-block');
    expect(git(dir, ['init', '-q']).status).toBe(0);
    const exclude = join(dir, '.git', 'info', 'exclude');
    mkdirSync(join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(exclude, `my-private/\n${OLD_BLOCK}`);
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(0);

    const [file] = sharedFiles(dir);
    const path = sharedPath(dir, file);
    expect(lastJson()).toEqual({ ok: true, id: file, path, removed: [], updated: [] });
    const text = readFileSync(exclude, 'utf-8');
    expect(text).toContain('my-private/\n');
    expect(text).toContain('!.omc/wiki-shared/**');
    expect(text.split('# END OMC local artifacts').length - 1).toBe(1);
    expect(git(dir, ['add', '--', path]).status).toBe(0);
    expect(git(dir, ['status', '--porcelain']).stdout).toContain(`A  .omc/wiki-shared/${file}`);
  });

  it('names the user rule that ignores the file, and leaves that rule as it is', async () => {
    const dir = project('user-rule');
    expect(git(dir, ['init', '-q']).status).toBe(0);
    const ignore = join(dir, '.gitignore');
    writeFileSync(ignore, '.omc/\n');
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(0);

    const [file] = sharedFiles(dir);
    expect(String(lastJson().ignoredBy)).toContain('.gitignore:1:.omc/');
    expect(readFileSync(ignore, 'utf-8')).toBe('.omc/\n');
    expect(git(dir, ['add', '--', sharedPath(dir, file)]).status).not.toBe(0);
  });

  it('prints the ignoring rule in the text output instead of the add command', async () => {
    const dir = project('user-rule-text');
    expect(git(dir, ['init', '-q']).status).toBe(0);
    writeFileSync(join(dir, '.gitignore'), '.omc/\n');
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir])).toBe(0);

    const output = logs.join('\n');
    expect(output).toContain('.gitignore:1:.omc/');
    expect(output).not.toContain('Add the file to the repository');
  });

  it('names the main worktree in the add command when the entry is shared from a linked worktree', async () => {
    const dir = project('main-tree');
    expect(git(dir, ['init', '-q']).status).toBe(0);
    commitEmpty(dir);
    const linked = join(base, 'linked-tree');
    expect(git(dir, ['worktree', 'add', '-q', '--detach', linked]).status).toBe(0);
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', linked])).toBe(0);

    const [file] = sharedFiles(dir);
    const path = sharedPath(dir, file);
    expect(logs[logs.length - 1]).toBe(`Nothing is committed. Add the file to the repository with: git -C "${dir}" add "${path}"`);
  });
});
