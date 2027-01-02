import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getWikiDir, withWikiLock } from '../../../hooks/wiki/storage.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import {
  addTeamKeys,
  ensureTeamKeysUnsafe,
  readTeamKeys,
  TEAM_KEYS_FILE,
  TeamKeysError,
  teamKeysIn,
  teamTagIn,
  teamTagLine,
  teamTagOf,
  teamTagsOf,
} from '../team-link.js';

// Fixed, public test keys: each is 64 lowercase hex characters, the form a stored key takes.
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);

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

const saved: Record<string, string | undefined> = {};
let base = '';

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-link-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.OMC_MEMORY = '1';
  clearWorktreeCache();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

function project(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function keysPathOf(dir: string): string {
  return join(getWikiDir(dir), TEAM_KEYS_FILE);
}

function writeKeysFile(dir: string, text: string): void {
  mkdirSync(getWikiDir(dir), { recursive: true });
  writeFileSync(keysPathOf(dir), text);
}

function thrownBy(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('the call did not throw');
}

describe('team link tags', () => {
  it('gives the same 24-character hex tag for the same key and id', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');

    expect(tag).toMatch(/^[0-9a-f]{24}$/);
    expect(teamTagOf(KEY_A, 'port-rule.md')).toBe(tag);
  });

  it('is the first 24 hex characters of HMAC-SHA256 keyed with the 32 key bytes', () => {
    const expected = createHmac('sha256', Buffer.from(KEY_A, 'hex')).update('port-rule.md', 'utf-8').digest('hex').slice(0, 24);

    expect(teamTagOf(KEY_A, 'port-rule.md')).toBe(expected);
  });

  it('gives another tag for another key or another id', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');

    expect(teamTagOf(KEY_B, 'port-rule.md')).not.toBe(tag);
    expect(teamTagOf(KEY_A, 'cache-rule.md')).not.toBe(tag);
  });

  it('reads an id in NFC and in NFD as the same text', () => {
    const nfc = '\u00e9-rule.md';
    const nfd = 'e\u0301-rule.md';

    expect(nfc).not.toBe(nfd);
    expect(teamTagOf(KEY_A, nfd)).toBe(teamTagOf(KEY_A, nfc));
  });

  it('refuses a key that is not 64 lowercase hex characters, and does not name it', () => {
    const upper = 'A'.repeat(64);

    const error = thrownBy(() => teamTagOf(upper, 'port-rule.md'));

    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe('team key must be 64 lowercase hex characters');
  });

  it('collects the tags of every key for every id, once each', () => {
    const tags = teamTagsOf([KEY_A, KEY_B], new Set(['port-rule.md', 'cache-rule.md']));

    expect(tags).toEqual(
      new Set([
        teamTagOf(KEY_A, 'port-rule.md'),
        teamTagOf(KEY_B, 'port-rule.md'),
        teamTagOf(KEY_A, 'cache-rule.md'),
        teamTagOf(KEY_B, 'cache-rule.md'),
      ]),
    );
    expect(tags.size).toBe(4);
    expect(teamTagsOf([], ['port-rule.md']).size).toBe(0);
  });

  it('reads the tag line back from a header in LF and in CRLF', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');
    const page = (eol: string): string => ['---', 'title: "Port rule"', teamTagLine(tag), '---', '', '# Port rule', ''].join(eol);

    expect(teamTagIn(page('\n'))).toBe(tag);
    expect(teamTagIn(page('\r\n'))).toBe(tag);
  });

  it('reads the tag from a header with git conflict markers, the first tag wins', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');
    const other = teamTagOf(KEY_B, 'port-rule.md');
    const conflict = [
      '---',
      'title: "Port rule"',
      '<<<<<<< HEAD',
      teamTagLine(tag),
      '=======',
      teamTagLine(other),
      '>>>>>>> branch',
      '---',
      '',
      '# Port rule',
      '',
    ].join('\n');

    expect(teamTagIn(conflict)).toBe(tag);
  });

  it('does not read a tag line that is only in the body', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');
    const body = ['---', 'title: "Port rule"', '---', '', teamTagLine(tag), ''].join('\n');

    expect(teamTagIn(body)).toBeNull();
  });

  it('does not read a tag that is not exactly 24 hex characters', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');
    const longer = ['---', `${teamTagLine(tag)}f`, '---', ''].join('\n');

    expect(teamTagIn(longer)).toBeNull();
  });

  it('does not read a tag from a header without a closing line', () => {
    const tag = teamTagOf(KEY_A, 'port-rule.md');

    expect(teamTagIn(`---\n${teamTagLine(tag)}\n`)).toBeNull();
  });
});

describe('team keys', () => {
  it('reads no keys and makes no wiki folder when there is no key file', () => {
    const dir = project('no-keys');

    expect(readTeamKeys(dir)).toEqual([]);
    expect(existsSync(getWikiDir(dir))).toBe(false);
  });

  it('reads the keys in file order', () => {
    const dir = project('file-order');
    writeKeysFile(dir, JSON.stringify({ keys: [KEY_B, KEY_A] }));

    expect(readTeamKeys(dir)).toEqual([KEY_B, KEY_A]);
  });

  it('reads the valid keys of an index file, and none from a value of another type', () => {
    expect(teamKeysIn({ team_keys: [KEY_A, 'NOT-A-KEY', KEY_B] })).toEqual([KEY_A, KEY_B]);
    expect(teamKeysIn({ team_keys: KEY_A })).toEqual([]);
    expect(teamKeysIn({})).toEqual([]);
    expect(teamKeysIn(null)).toEqual([]);
  });

  it('makes one key when called twice under the lock, and returns the same key both times', () => {
    const dir = project('ensure-once');

    const { first, second } = withWikiLock(dir, () => ({
      first: ensureTeamKeysUnsafe(dir),
      second: ensureTeamKeysUnsafe(dir),
    }));

    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toEqual(first);
    expect(readTeamKeys(dir)).toEqual(first);
  });

  it.skipIf(process.platform === 'win32')('writes the key file with mode 0600', () => {
    const dir = project('ensure-mode');

    withWikiLock(dir, () => ensureTeamKeysUnsafe(dir));

    expect(statSync(keysPathOf(dir)).mode & 0o777).toBe(0o600);
  });

  it('makes a new key when the file holds an empty list', () => {
    const dir = project('ensure-empty-list');
    writeKeysFile(dir, JSON.stringify({ keys: [] }));

    const keys = withWikiLock(dir, () => ensureTeamKeysUnsafe(dir));

    expect(keys).toHaveLength(1);
    expect(readTeamKeys(dir)).toEqual(keys);
  });

  it('appends missing keys at the end, skips duplicates and invalid values, and keeps the first key', () => {
    const dir = project('add-keys');
    writeKeysFile(dir, JSON.stringify({ keys: [KEY_A] }));

    addTeamKeys(dir, [KEY_B, KEY_A, 'NOT-A-KEY', KEY_B, KEY_C]);

    expect(readTeamKeys(dir)).toEqual([KEY_A, KEY_B, KEY_C]);
  });

  it('creates the key file when there is none and a key is to be added', () => {
    const dir = project('add-first');

    addTeamKeys(dir, [KEY_B]);

    expect(readTeamKeys(dir)).toEqual([KEY_B]);
  });

  it('writes nothing and makes no wiki folder when no valid key is new', () => {
    const dir = project('add-nothing-new');

    addTeamKeys(dir, ['NOT-A-KEY', 'also not a key']);

    expect(existsSync(getWikiDir(dir))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('leaves the key file untouched when every key is already there', () => {
    const dir = project('add-nothing-old');
    writeKeysFile(dir, JSON.stringify({ keys: [KEY_A] }));
    const path = keysPathOf(dir);
    const before = readFileSync(path, 'utf-8');
    const inode = statSync(path).ino;

    addTeamKeys(dir, [KEY_A, 'NOT-A-KEY']);

    expect(readFileSync(path, 'utf-8')).toBe(before);
    expect(statSync(path).ino).toBe(inode);
  });

  it('refuses a key file that is not valid JSON, has the wrong shape or holds a bad key, and changes nothing', () => {
    const broken = [
      '{"keys":',
      JSON.stringify({ keys: KEY_A }),
      JSON.stringify({ keys: ['NOT-A-KEY'] }),
      JSON.stringify({ keys: [KEY_A.toUpperCase()] }),
    ];
    broken.forEach((text, index) => {
      const dir = project(`broken-${index}`);
      writeKeysFile(dir, text);
      const path = keysPathOf(dir);
      const before = readFileSync(path, 'utf-8');

      expect(thrownBy(() => readTeamKeys(dir))).toBeInstanceOf(TeamKeysError);
      expect(thrownBy(() => withWikiLock(dir, () => ensureTeamKeysUnsafe(dir)))).toBeInstanceOf(TeamKeysError);
      expect(thrownBy(() => addTeamKeys(dir, [KEY_B]))).toBeInstanceOf(TeamKeysError);
      expect(readFileSync(path, 'utf-8')).toBe(before);
    });
  });

  it('names the key file in the error, and never a key value', () => {
    const dir = project('broken-message');
    writeKeysFile(dir, JSON.stringify({ keys: ['NOT-A-KEY'] }));

    const error = thrownBy(() => readTeamKeys(dir));

    expect(error).toBeInstanceOf(TeamKeysError);
    expect((error as Error).message).toBe(`team keys cannot be read: ${keysPathOf(dir)}`);
    expect((error as Error).message).not.toContain('NOT-A-KEY');
  });
});
