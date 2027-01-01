/**
 * `omc memory share <id>`, run through commander against a temporary project. The write gate is the real one: an off-record
 * session refuses the copy. Only Date is faked, so nothing depends on the real clock.
 */
import { Command } from 'commander';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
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
  return code;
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
    expect(output).toContain(`Nothing is committed. Add the file to the repository with: git add "${path}"`);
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
