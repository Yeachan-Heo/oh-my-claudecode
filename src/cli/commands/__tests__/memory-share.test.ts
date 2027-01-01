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
import { type EntryRef, createEntry } from '../../../features/memory/entries.js';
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

    const path = join(dir, '.omc', 'wiki-shared', ref.id);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf-8')).toContain('origin: team');
    const output = logs.join('\n');
    expect(output).toContain(`Shared ${ref.id} to ${path}.`);
    expect(output).toContain(`Nothing is committed. Add the file to the repository with: git -C "${dir}" add "${path}"`);
  });

  it('accepts the id without its .md suffix', async () => {
    const dir = project('bare-id');
    const ref = seed(dir);

    expect(await cli(['share', ref.id.slice(0, -'.md'.length), '--project', dir])).toBe(0);

    expect(existsSync(join(dir, '.omc', 'wiki-shared', ref.id))).toBe(true);
  });

  it('prints one JSON object with --json', async () => {
    const dir = project('json');
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toEqual({ ok: true, id: ref.id, path: join(dir, '.omc', 'wiki-shared', ref.id) });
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
});

/** Runs git in the folder and returns its result. No identity is needed: the tests never commit. */
function git(dir: string, args: string[]) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf-8', windowsHide: true });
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

    const path = join(dir, '.omc', 'wiki-shared', ref.id);
    expect(lastJson()).toEqual({ ok: true, id: ref.id, path });
    const text = readFileSync(exclude, 'utf-8');
    expect(text).toContain('my-private/\n');
    expect(text).toContain('!.omc/wiki-shared/**');
    expect(text.split('# END OMC local artifacts').length - 1).toBe(1);
    expect(git(dir, ['add', '--', path]).status).toBe(0);
    expect(git(dir, ['status', '--porcelain']).stdout).toContain(`A  .omc/wiki-shared/${ref.id}`);
  });

  it('names the user rule that ignores the file, and leaves that rule as it is', async () => {
    const dir = project('user-rule');
    expect(git(dir, ['init', '-q']).status).toBe(0);
    const ignore = join(dir, '.gitignore');
    writeFileSync(ignore, '.omc/\n');
    const ref = seed(dir);

    expect(await cli(['share', ref.id, '--project', dir, '--json'])).toBe(0);

    expect(String(lastJson().ignoredBy)).toContain('.gitignore:1:.omc/');
    expect(readFileSync(ignore, 'utf-8')).toBe('.omc/\n');
    expect(git(dir, ['add', '--', join(dir, '.omc', 'wiki-shared', ref.id)]).status).not.toBe(0);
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
});
